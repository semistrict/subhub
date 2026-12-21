import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { mockGitHub, mockGitHubReply, TestRepo } from "./helpers.ts";

describe("ETag fallback proxy", () => {
	let repo: TestRepo;
	beforeEach(async () => {
		repo = await TestRepo.create();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const cacheKeys = async (keys: string[]): Promise<string[]> => {
		const entries = await Promise.all(keys.map((key) => repo.repoStub.getHttpCache(key)));
		return keys.filter((_, i) => entries[i] !== null);
	};

	it("caches the first response and revalidates it with If-None-Match", async () => {
		const calls = mockGitHub(({ headers }) =>
			headers.get("if-none-match") === '"v1"'
				? new Response(null, { status: 304, headers: { "x-ratelimit-remaining": "4000" } })
				: Response.json({ title: "M1" }, { headers: { etag: '"v1"' } }),
		);

		const miss = await repo.get("/milestones/1?a=b");
		expect(miss.status).toBe(200);
		expect(miss.headers.get("x-subhub-cache")).toBe("MISS");
		expect(await miss.json()).toEqual({ title: "M1" });

		const hit = await repo.get("/milestones/1?a=b");
		expect(hit.status).toBe(200);
		expect(hit.headers.get("x-subhub-cache")).toBe("REVALIDATED");
		expect(hit.headers.get("etag")).toBe('"v1"');
		expect(hit.headers.get("content-type")).toContain("application/json");
		expect(await hit.json()).toEqual({ title: "M1" });

		expect(calls.map((c) => c.path)).toEqual([
			"/repos/acme/widgets/milestones/1?a=b",
			"/repos/acme/widgets/milestones/1?a=b",
		]);
		expect(calls.map((c) => c.headers.get("if-none-match"))).toEqual([null, '"v1"']);
		expect(await repo.repoStub.getStatus()).toMatchObject({
			rateLimitRemaining: 4000,
			counts: { httpCacheEntries: 1 },
		});
	});

	it("replaces the cached body when upstream content changed", async () => {
		let version = 1;
		mockGitHub(() => Response.json({ version }, { headers: { etag: `"v${version}"` } }));
		await repo.get("/milestones");
		version = 2;
		const changed = await repo.get("/milestones");
		expect(changed.headers.get("x-subhub-cache")).toBe("MISS");
		expect(await repo.repoStub.getHttpCache("/milestones")).toMatchObject({
			etag: '"v2"',
			body: '{"version":2}',
		});
	});

	it("passes upstream errors through without caching them", async () => {
		mockGitHubReply({ message: "Not Found" }, 404);
		const res = await repo.get("/milestones/9");
		expect(res.status).toBe(404);
		expect(res.headers.get("x-subhub-cache")).toBe("PROXY");
		expect(await cacheKeys(["/milestones/9"])).toEqual([]);
	});

	it("serves bodyless 204 answers, such as collaborator checks", async () => {
		mockGitHubReply();
		const res = await repo.get("/collaborators/alice");
		expect(res.status).toBe(204);
		expect(await res.text()).toBe("");
	});

	it("keeps clients on Subhub when following upstream pagination", async () => {
		const upstream = "https://api.github.com/repositories/1/milestones?per_page=1&page";
		mockGitHub(({ headers }) =>
			headers.has("if-none-match")
				? new Response(null, { status: 304 })
				: Response.json([], {
						headers: {
							etag: '"p"',
							link: `<${upstream}=2>; rel="next", <${upstream}=9>; rel="last"`,
						},
					}),
		);
		const base = "https://subhub.test/repos/acme/widgets/milestones?per_page=1&page";
		const expected = `<${base}=2>; rel="next", <${base}=9>; rel="last"`;
		expect((await repo.get("/milestones?per_page=1")).headers.get("link")).toBe(expected);
		expect((await repo.get("/milestones?per_page=1")).headers.get("link")).toBe(expected);
	});

	it("bypasses local SQLite for modeled endpoints in live mode", async () => {
		mockGitHubReply([{ number: 1 }]);
		const res = await repo.get("/issues", { "x-subhub-mode": "live" });
		expect(res.headers.get("x-subhub-cache")).toBe("MISS");
		expect(await res.json()).toEqual([{ number: 1 }]);
	});

	it("drops cached git content, and only that, on push", async () => {
		mockGitHub(() => Response.json({}, { headers: { etag: '"x"' } }));
		const gitKeys = [
			"/contents/README.md?ref=main",
			"/commits?sha=main",
			"/commits/main",
			"/compare/a...b",
		];
		for (const key of [...gitKeys, "/milestones"]) {
			await repo.get(key);
		}
		expect(await cacheKeys([...gitKeys, "/milestones"])).toHaveLength(5);

		await repo.webhook("push", { ref: "refs/heads/main", after: "c".repeat(40) });
		expect(await cacheKeys([...gitKeys, "/milestones"])).toEqual(["/milestones"]);

		const refetched = await repo.get(gitKeys[0]);
		expect(refetched.headers.get("x-subhub-cache")).toBe("MISS");
	});
});
