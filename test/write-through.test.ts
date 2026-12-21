import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { type Json, mockGitHub, mockGitHubReply, ORIGIN, TestRepo } from "./helpers.ts";

const T0 = "2026-12-20T10:00:00Z";
const T1 = "2026-12-20T11:00:00Z";
const T2 = "2026-12-20T12:00:00Z";

const issue = (fields: Json = {}): Json => ({
	id: 5001,
	number: 12,
	state: "open",
	title: "Fix race",
	user: { login: "alice" },
	labels: [],
	assignees: [],
	created_at: T0,
	updated_at: T0,
	...fields,
});

const pull = (fields: Json = {}): Json => ({
	id: 6001,
	number: 15,
	state: "open",
	draft: false,
	merged: false,
	merged_at: null,
	title: "Add cache",
	user: { login: "bob" },
	labels: [],
	head: { ref: "feat/cache", sha: "a".repeat(40), label: "acme:feat/cache" },
	base: { ref: "main", sha: "b".repeat(40) },
	created_at: T0,
	updated_at: T0,
	...fields,
});

const comment = (fields: Json = {}): Json => ({
	id: 7001,
	body: "First",
	user: { login: "alice" },
	issue_url: "https://api.github.com/repos/acme/widgets/issues/12",
	created_at: T0,
	updated_at: T0,
	...fields,
});

const reviewComment = (fields: Json = {}): Json => ({
	id: 7101,
	body: "Nit",
	path: "src/a.ts",
	pull_request_review_id: 8001,
	pull_request_url: "https://api.github.com/repos/acme/widgets/pulls/15",
	created_at: T0,
	updated_at: T0,
	...fields,
});

describe("write-through mutations", () => {
	let repo: TestRepo;
	beforeEach(async () => {
		repo = await TestRepo.create();
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("proxies the request upstream and passes the response back", async () => {
		const calls = mockGitHub(() =>
			Response.json(issue(), {
				status: 201,
				headers: {
					etag: '"i1"',
					"x-ratelimit-remaining": "4321",
					"x-ratelimit-reset": "1800000000",
				},
			}),
		);
		const res = await repo.write("POST", "/issues?x=1", { title: "Fix race" });

		expect(res.status).toBe(201);
		expect(res.headers.get("etag")).toBe('"i1"');
		expect(await res.json()).toEqual(issue());
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			method: "POST",
			path: "/repos/acme/widgets/issues?x=1",
			body: '{"title":"Fix race"}',
		});
		expect(calls[0].headers.get("content-type")).toBe("application/json");
		// Subhub's own API key must never leave Subhub
		expect(calls[0].headers.get("authorization")).toBeNull();
		expect(await repo.repoStub.getStatus()).toMatchObject({
			rateLimitRemaining: 4321,
			rateLimitResetAt: 1_800_000_000_000,
		});
	});

	it("leaves local state alone when upstream rejects the mutation", async () => {
		await repo.webhook("issues", { action: "opened", issue: issue() });
		mockGitHubReply({ message: "Validation Failed", id: 5001, number: 12, title: "Bad" }, 422);
		const res = await exports.default.fetch(`${ORIGIN}/repos/acme/widgets/issues/12`, {
			method: "PATCH",
			headers: { authorization: `Bearer ${repo.token}` },
			body: "{}",
		});
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ message: "Validation Failed" });
		expect(await repo.read("/issues/12")).toEqual(issue());
	});

	it("reads back created and edited issues, and ignores webhooks older than the write", async () => {
		mockGitHubReply(issue(), 201);
		await repo.write("POST", "/issues", { title: "Fix race" });
		expect(await repo.read("/issues/12")).toEqual(issue());

		mockGitHubReply(issue({ title: "Edited", state: "closed", updated_at: T2 }));
		await repo.write("PATCH", "/issues/12", { title: "Edited", state: "closed" });
		await repo.webhook("issues", {
			action: "edited",
			issue: issue({ title: "Late", updated_at: T1 }),
		});

		expect(await repo.read("/issues/12")).toMatchObject({ title: "Edited", state: "closed" });
		expect(await repo.read("/issues")).toEqual([]);
	});

	it("reads back label and assignee changes on an issue", async () => {
		await repo.webhook("issues", { action: "opened", issue: issue() });

		mockGitHubReply([{ name: "bug" }, { name: "p1" }]);
		await repo.write("POST", "/issues/12/labels", { labels: ["bug", "p1"] });
		expect(await repo.read("/issues?labels=bug,p1")).toHaveLength(1);

		mockGitHubReply([{ name: "p1" }]);
		await repo.write("DELETE", "/issues/12/labels/bug");
		expect(await repo.read("/issues?labels=bug")).toEqual([]);

		mockGitHubReply();
		await repo.write("DELETE", "/issues/12/labels");
		expect(await repo.read("/issues/12")).toMatchObject({ labels: [] });

		mockGitHubReply(issue({ assignees: [{ login: "bob" }], updated_at: T1 }), 201);
		await repo.write("POST", "/issues/12/assignees", { assignees: ["bob"] });
		expect(await repo.read("/issues?assignee=bob")).toHaveLength(1);

		const calls = mockGitHubReply(issue({ updated_at: T2 }));
		await repo.write("DELETE", "/issues/12/assignees", { assignees: ["bob"] });
		expect(calls.at(-1)?.body).toBe('{"assignees":["bob"]}');
		expect(await repo.read("/issues?assignee=none")).toHaveLength(1);
	});

	it("reads back created, edited and deleted issue comments", async () => {
		mockGitHubReply(comment(), 201);
		await repo.write("POST", "/issues/12/comments", { body: "First" });
		expect(await repo.read("/issues/12/comments")).toEqual([comment()]);

		mockGitHubReply(comment({ body: "Edited", updated_at: T1 }));
		await repo.write("PATCH", "/issues/comments/7001", { body: "Edited" });
		// The webhook for the original comment can arrive after the edit
		await repo.webhook("issue_comment", { action: "created", issue: issue(), comment: comment() });
		expect(await repo.read("/issues/12/comments")).toMatchObject([{ body: "Edited" }]);

		mockGitHubReply();
		const res = await repo.write("DELETE", "/issues/comments/7001");
		expect(res.status).toBe(204);
		expect(await repo.read("/issues/12/comments")).toEqual([]);
	});

	it("reads back created, edited and merged pull requests", async () => {
		mockGitHubReply(pull(), 201);
		await repo.write("POST", "/pulls", { title: "Add cache" });
		expect(await repo.read("/pulls/15")).toEqual(pull());
		expect(await repo.read("/issues/15")).toMatchObject({ number: 15, pull_request: {} });

		mockGitHubReply(pull({ title: "Edited", updated_at: T1 }));
		await repo.write("PATCH", "/pulls/15", { title: "Edited" });
		expect(await repo.read("/pulls?head=acme:feat/cache")).toMatchObject([{ title: "Edited" }]);

		mockGitHubReply({ sha: "c".repeat(40), merged: true, message: "Merged" });
		await repo.write("PUT", "/pulls/15/merge");
		expect(await repo.read("/pulls/15")).toMatchObject({
			state: "closed",
			merged: true,
			merged_at: expect.stringMatching(/^\d{4}-.*Z$/) as string,
			merge_commit_sha: "c".repeat(40),
		});
		expect(await repo.read("/pulls")).toEqual([]);

		// GitHub's own account of the merge still wins, though its clock may trail ours
		await repo.webhook("pull_request", {
			action: "closed",
			pull_request: pull({ state: "closed", merged: true, merged_at: T2, updated_at: T2 }),
		});
		expect(await repo.read("/pulls/15")).toMatchObject({ merged_at: T2 });
	});

	it("applies edits made through the issues API to the pull request too", async () => {
		await repo.webhook("pull_request", { action: "opened", pull_request: pull() });

		mockGitHubReply(
			issue({ id: 5015, number: 15, title: "Via issues", pull_request: {}, updated_at: T1 }),
		);
		await repo.write("PATCH", "/issues/15", { title: "Via issues" });
		mockGitHubReply([{ name: "bug" }]);
		await repo.write("PUT", "/issues/15/labels", { labels: ["bug"] });

		expect(await repo.read("/pulls/15")).toMatchObject({
			id: 6001,
			title: "Via issues",
			labels: [{ name: "bug" }],
			head: { ref: "feat/cache" },
		});
		expect(await repo.read("/issues/15")).toMatchObject({ id: 5015, labels: [{ name: "bug" }] });
	});

	it("reads back submitted, dismissed and deleted reviews", async () => {
		const review = { id: 8001, state: "APPROVED", user: { login: "carol" }, submitted_at: T0 };
		mockGitHubReply(review);
		await repo.write("POST", "/pulls/15/reviews", { event: "APPROVE" });
		expect(await repo.read("/pulls/15/reviews")).toEqual([review]);

		mockGitHubReply({ ...review, state: "DISMISSED" });
		await repo.write("PUT", "/pulls/15/reviews/8001/dismissals", { message: "Stale" });
		expect(await repo.read("/pulls/15/reviews")).toMatchObject([{ state: "DISMISSED" }]);

		mockGitHubReply(review);
		await repo.write("DELETE", "/pulls/15/reviews/8001");
		expect(await repo.read("/pulls/15/reviews")).toEqual([]);
	});

	it("reads back created, answered, edited and deleted review comments", async () => {
		mockGitHubReply(reviewComment(), 201);
		await repo.write("POST", "/pulls/15/comments", { body: "Nit" });
		mockGitHubReply(reviewComment({ id: 7102, body: "Done", created_at: T1 }), 201);
		await repo.write("POST", "/pulls/15/comments/7101/replies", { body: "Done" });
		mockGitHubReply(reviewComment({ body: "Edited", updated_at: T1 }));
		await repo.write("PATCH", "/pulls/comments/7101", { body: "Edited" });
		expect(await repo.read("/pulls/15/comments")).toMatchObject([
			{ id: 7101, body: "Edited" },
			{ id: 7102, body: "Done" },
		]);

		mockGitHubReply();
		await repo.write("DELETE", "/pulls/comments/7101");
		expect(await repo.read("/pulls/15/comments")).toMatchObject([{ id: 7102 }]);
	});

	it("reads back created, renamed and deleted labels", async () => {
		mockGitHubReply({ id: 1, name: "Needs Review", color: "ff0000" }, 201);
		await repo.write("POST", "/labels", { name: "Needs Review" });
		expect(await repo.read("/labels")).toMatchObject([{ name: "Needs Review" }]);

		mockGitHubReply({ id: 1, name: "In Review", color: "ff0000" });
		await repo.write("PATCH", "/labels/Needs%20Review", { new_name: "In Review" });
		expect(await repo.read("/labels")).toMatchObject([{ name: "In Review" }]);

		// GitHub matches label names case-insensitively
		mockGitHubReply();
		await repo.write("DELETE", "/labels/in%20review");
		expect(await repo.read("/labels")).toEqual([]);
	});

	it("reads back created, edited and deleted releases", async () => {
		const release = { id: 9001, tag_name: "v1.0.0", draft: false, published_at: T0 };
		mockGitHubReply(release, 201);
		await repo.write("POST", "/releases", { tag_name: "v1.0.0" });
		mockGitHubReply({ ...release, name: "One" });
		await repo.write("PATCH", "/releases/9001", { name: "One" });
		expect(await repo.read("/releases")).toEqual([{ ...release, name: "One" }]);

		mockGitHubReply();
		await repo.write("DELETE", "/releases/9001");
		expect(await repo.read("/releases")).toEqual([]);
	});

	it("reads back created, moved and deleted refs, and repository settings", async () => {
		const ref = (sha: string): Json => ({
			ref: "refs/heads/feat/x",
			object: { sha, type: "commit" },
		});
		mockGitHubReply(ref("a".repeat(40)), 201);
		await repo.write("POST", "/git/refs", { ref: "refs/heads/feat/x" });
		mockGitHubReply(ref("b".repeat(40)));
		await repo.write("PATCH", "/git/refs/heads/feat/x", { sha: "b".repeat(40) });
		expect(await repo.read("/git/ref/heads/feat/x")).toEqual(ref("b".repeat(40)));

		mockGitHubReply();
		await repo.write("DELETE", "/git/refs/heads/feat/x");
		expect(await repo.read("/branches")).toEqual([]);

		mockGitHubReply({ ...repo.payload, description: "New" });
		await repo.write("PATCH", "", { description: "New" });
		expect(await repo.read("")).toMatchObject({ description: "New" });
	});

	it("passes through mutations it does not model", async () => {
		mockGitHubReply({ id: 1 }, 201);
		const res = await repo.write("POST", "/milestones", { title: "M1" });
		expect(await res.json()).toEqual({ id: 1 });
		mockGitHub(() => new Response("not json", { status: 202 }));
		expect((await repo.write("POST", "/issues", {})).status).toBe(202);
		expect(await repo.read("/issues")).toEqual([]);
	});
});
