import { beforeEach, describe, expect, it } from "vite-plus/test";
import { adminFetch, mintKey, ORIGIN, TestRepo } from "./helpers.ts";

let repo: TestRepo;
beforeEach(async () => {
	repo = await TestRepo.create();
});

describe("API key revocation", () => {
	it("rejects the revoked key and leaves the others working", async () => {
		const { id, token } = await mintKey(repo.installationId, { name: "doomed" });
		const use = (): Promise<Response> =>
			repo.fetch("/repos/acme/widgets", {
				headers: { authorization: `Bearer ${token}`, "cache-control": "no-cache" },
			});
		expect((await use()).status).toBe(200);

		const path = `/installations/${repo.installationId}/keys`;
		const revoked = await adminFetch(`${path}/${id}`, { method: "DELETE" });
		expect(revoked.status).toBe(200);
		expect(await revoked.json()).toEqual({ ok: true, keyId: id, revoked: true });

		expect((await use()).status).toBe(401);
		expect((await repo.get("", { "cache-control": "no-cache" })).status).toBe(200);

		const listed = await (await adminFetch(path)).text();
		expect(listed).not.toContain(token);
		const { keys } = JSON.parse(listed) as { keys: { id: string; revokedAt: number | null }[] };
		expect(keys.filter((k) => k.revokedAt !== null).map((k) => k.id)).toEqual([id]);
	});

	it("answers 404 for a key the installation does not have", async () => {
		const other = await TestRepo.create();
		const { id } = await mintKey(other.installationId);
		const res = await adminFetch(`/installations/${repo.installationId}/keys/${id}`, {
			method: "DELETE",
		});
		expect(res.status).toBe(404);
	});
});

describe("pagination", () => {
	/** `Link` header as { rel: "path?query" }. */
	const links = (res: Response): Record<string, string> =>
		Object.fromEntries(
			[...(res.headers.get("link") ?? "").matchAll(/<([^>]+)>; rel="(\w+)"/g)].map((m) => [
				m[2],
				m[1].replace(ORIGIN, ""),
			]),
		);

	it("links first, previous, next and last pages, keeping filters", async () => {
		for (let number = 1; number <= 5; number++) {
			const at = `2026-12-20T10:0${number}:00Z`;
			await repo.webhook("issues", {
				action: "opened",
				issue: { id: number, number, state: "closed", title: "x", created_at: at, updated_at: at },
			});
		}
		const page = async (
			n: number,
		): Promise<{ numbers: number[]; links: Record<string, string> }> => {
			const res = await repo.get(`/issues?state=closed&per_page=2&page=${n}`);
			const items = (await res.json()) as { number: number }[];
			return { numbers: items.map((i) => i.number), links: links(res) };
		};
		const url = (n: number): string =>
			`/repos/acme/widgets/issues?state=closed&per_page=2&page=${n}`;

		expect(await page(1)).toEqual({ numbers: [5, 4], links: { next: url(2), last: url(3) } });
		expect(await page(2)).toEqual({
			numbers: [3, 2],
			links: { prev: url(1), first: url(1), next: url(3), last: url(3) },
		});
		expect(await page(3)).toEqual({ numbers: [1], links: { prev: url(2), first: url(1) } });
	});

	it("omits Link for a single page and pages CI and org lists alike", async () => {
		const organization = { login: "acme" };
		for (const id of [1, 2]) {
			await repo.webhook("workflow_job", { workflow_job: { id, run_id: 7, name: `job-${id}` } });
			await repo.webhook("team", { action: "created", organization, team: { id, slug: `t${id}` } });
		}
		expect((await repo.get("/actions/runs/7/jobs")).headers.get("link")).toBeNull();
		expect(links(await repo.get("/actions/runs/7/jobs?per_page=1"))).toHaveProperty("next");
		const teams = await repo.fetch("/orgs/acme/teams?per_page=1&page=2");
		expect(await teams.json()).toEqual([{ id: 2, slug: "t2" }]);
		expect(Object.keys(links(teams))).toEqual(["prev", "first"]);
	});
});
