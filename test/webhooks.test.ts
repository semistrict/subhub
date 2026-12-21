import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { type Json, sendWebhook, TestRepo } from "./helpers.ts";

const T0 = "2026-12-20T10:00:00Z";
const T1 = "2026-12-20T11:00:00Z";
const T2 = "2026-12-20T12:00:00Z";
const SHA = "a".repeat(40);

let repo: TestRepo;
beforeEach(async () => {
	repo = await TestRepo.create();
});

describe("collaboration webhooks", () => {
	const issue = { id: 1, number: 12, state: "open", title: "Bug", created_at: T0, updated_at: T0 };
	const pull_request = { ...issue, id: 2, number: 15, title: "PR", merged_at: null };

	it("issue_comment: creates, edits, filters and deletes comments along with their issue", async () => {
		const comment = { id: 71, body: "Hi", created_at: T0, updated_at: T0 };
		await repo.webhook("issue_comment", { action: "created", issue, comment });
		await repo.webhook("issue_comment", {
			action: "created",
			issue,
			comment: { ...comment, id: 72, created_at: T1, updated_at: T1 },
		});
		await repo.webhook("issue_comment", {
			action: "edited",
			issue,
			comment: { ...comment, body: "Edited", updated_at: T2 },
		});
		expect(await repo.read("/issues/12")).toMatchObject({ title: "Bug" });
		expect(await repo.read("/issues/12/comments")).toMatchObject([
			{ id: 71, body: "Edited" },
			{ id: 72 },
		]);
		expect(await repo.read(`/issues/12/comments?since=${T2}`)).toMatchObject([{ id: 71 }]);

		await repo.webhook("issue_comment", { action: "deleted", issue, comment });
		expect(await repo.read("/issues/12/comments")).toMatchObject([{ id: 72 }]);

		await repo.webhook("issues", { action: "deleted", issue });
		expect((await repo.get("/issues/12")).status).toBe(404);
		expect(await repo.read("/issues/12/comments")).toEqual([]);
	});

	it("pull_request_review: serves review states in the REST API's upper case", async () => {
		const review = { id: 81, state: "approved", user: { login: "carol" }, submitted_at: T0 };
		await repo.webhook("pull_request_review", { action: "submitted", pull_request, review });
		// These events carry the reduced pull request of listings, so only a listing can serve it.
		expect(await repo.read("/pulls")).toMatchObject([{ number: 15, title: "PR" }]);
		expect(await repo.read("/pulls/15/reviews")).toEqual([{ ...review, state: "APPROVED" }]);

		await repo.webhook("pull_request_review", {
			action: "dismissed",
			pull_request,
			review: { ...review, state: "dismissed" },
		});
		expect(await repo.read("/pulls/15/reviews")).toMatchObject([{ id: 81, state: "DISMISSED" }]);
	});

	it("pull_request_review_comment: creates, edits and deletes, ignoring stale edits", async () => {
		const comment = { id: 91, body: "Nit", path: "a.ts", created_at: T0, updated_at: T0 };
		const send = (action: string, fields: Json = {}): Promise<void> =>
			repo.webhook("pull_request_review_comment", {
				action,
				pull_request,
				comment: { ...comment, ...fields },
			});
		await send("created");
		await send("edited", { body: "Final", updated_at: T2 });
		await send("edited", { body: "Stale", updated_at: T1 });
		expect(await repo.read("/pulls/15/comments")).toMatchObject([{ id: 91, body: "Final" }]);
		await send("deleted");
		expect(await repo.read("/pulls/15/comments")).toEqual([]);
	});

	it("records a pull request as merged only once it is", async () => {
		// Not every payload has `merged` or `merged_at`
		const { merged_at: _, ...bare } = pull_request;
		await repo.webhook("pull_request", { action: "opened", pull_request: bare });
		const merged = (): Promise<unknown> =>
			runInDurableObject(
				repo.repoStub,
				(_instance, state) =>
					state.storage.sql.exec("SELECT merged FROM pull_requests").one().merged,
			);
		expect(await merged()).toBe(0);
		await repo.webhook("pull_request", {
			action: "closed",
			pull_request: { ...pull_request, merged_at: T1, updated_at: T1 },
		});
		expect(await merged()).toBe(1);
	});

	it("label: creates, renames and deletes", async () => {
		await repo.webhook("label", { action: "created", label: { id: 1, name: "bug" } });
		await repo.webhook("label", { action: "created", label: { id: 2, name: "docs" } });
		await repo.webhook("label", {
			action: "edited",
			label: { id: 1, name: "defect" },
			changes: { name: { from: "bug" } },
		});
		expect(await repo.read("/labels")).toMatchObject([{ name: "defect" }, { name: "docs" }]);
		await repo.webhook("label", { action: "deleted", label: { id: 2, name: "docs" } });
		expect(await repo.read("/labels")).toMatchObject([{ name: "defect" }]);
	});

	it("release: publishes, edits and deletes, newest first", async () => {
		const old = { id: 1, tag_name: "v1", published_at: T0 };
		const latest = { id: 2, tag_name: "v2", published_at: T1 };
		await repo.webhook("release", { action: "published", release: old });
		await repo.webhook("release", { action: "published", release: latest });
		await repo.webhook("release", { action: "edited", release: { ...old, name: "One" } });
		expect(await repo.read("/releases")).toMatchObject([{ id: 2 }, { id: 1, name: "One" }]);
		await repo.webhook("release", { action: "deleted", release: latest });
		expect(await repo.read("/releases")).toMatchObject([{ id: 1 }]);
	});

	it("delete and push: remove the named branch or tag only", async () => {
		for (const ref of ["refs/heads/main", "refs/heads/v1", "refs/tags/v1", "refs/heads/gone"]) {
			await repo.webhook("push", { ref, after: SHA });
		}
		await repo.webhook("delete", { ref: "v1", ref_type: "tag" });
		expect(await repo.read("/git/ref/heads/v1")).toMatchObject({ object: { sha: SHA } });
		expect(await repo.repoStub.getRef("tags/v1")).toBeNull();

		await repo.webhook("delete", { ref: "v1", ref_type: "branch" });
		await repo.webhook("push", { ref: "refs/heads/gone", after: "0".repeat(40), deleted: true });
		expect(await repo.read("/branches")).toEqual([
			{ name: "main", commit: { sha: SHA }, protected: false },
		]);
	});
});

describe("CI webhooks", () => {
	const at = { created_at: T0, updated_at: T0 };

	it("check_suite: serves suites by branch name, ignoring stale events", async () => {
		await repo.webhook("push", { ref: "refs/heads/main", after: SHA });
		const suite = { id: 1, head_sha: SHA, status: "completed", conclusion: "success", ...at };
		await repo.webhook("check_suite", { check_suite: { ...suite, updated_at: T1 } });
		await repo.webhook("check_suite", { check_suite: { ...suite, status: "queued" } });
		expect(await repo.read("/commits/main/check-suites")).toMatchObject({
			total_count: 1,
			check_suites: [{ id: 1, status: "completed", conclusion: "success" }],
		});
	});

	it("check_run: is not reopened by a late in_progress event", async () => {
		const run = { id: 5, name: "unit", head_sha: SHA, started_at: T0, completed_at: null };
		const send = (fields: Json): Promise<void> =>
			repo.webhook("check_run", { check_run: { ...run, ...fields } });
		await send({ status: "completed", conclusion: "failure", completed_at: T1 });
		await send({ status: "in_progress" });
		expect(await repo.read("/check-runs/5")).toMatchObject({ status: "completed" });
		await send({ status: "in_progress", started_at: T2 });
		expect(await repo.read("/check-runs/5")).toMatchObject({ status: "in_progress" });
		expect(await repo.read(`/commits/${SHA}/check-runs?check_name=other`)).toMatchObject({
			total_count: 0,
		});
		expect((await repo.get("/check-runs/6")).status).toBe(404);
	});

	it("workflow_run: serves single runs and filtered lists, ignoring stale events", async () => {
		const run = { id: 1, head_sha: SHA, head_branch: "main", event: "push", ...at };
		await repo.webhook("workflow_run", {
			workflow_run: { ...run, status: "completed", conclusion: "success", updated_at: T1 },
		});
		await repo.webhook("workflow_run", { workflow_run: { ...run, status: "in_progress" } });
		await repo.webhook("workflow_run", {
			workflow_run: { ...run, id: 2, head_branch: "dev", status: "queued", created_at: T1 },
		});

		expect(await repo.read("/actions/runs/1")).toMatchObject({ status: "completed" });
		expect((await repo.get("/actions/runs/3")).status).toBe(404);
		const ids = async (query: string): Promise<number[]> =>
			(
				await repo.read<{ workflow_runs: { id: number }[] }>(`/actions/runs${query}`)
			).workflow_runs.map((r) => r.id);
		expect(await ids("")).toEqual([2, 1]);
		expect(await ids("?branch=dev")).toEqual([2]);
		expect(await ids("?status=success")).toEqual([1]);
		expect(await ids("?event=schedule")).toEqual([]);
	});

	it("workflow_job: serves a run's jobs and is not reopened by late events", async () => {
		const job = { id: 11, run_id: 1, head_sha: SHA, name: "build", started_at: T0 };
		await repo.webhook("workflow_job", {
			workflow_job: { ...job, status: "completed", conclusion: "success", completed_at: T1 },
		});
		await repo.webhook("workflow_job", {
			workflow_job: { ...job, status: "in_progress", completed_at: null },
		});
		await repo.webhook("workflow_job", { workflow_job: { ...job, id: 12, run_id: 2 } });
		expect(await repo.read("/actions/runs/1/jobs")).toMatchObject({
			total_count: 1,
			jobs: [{ id: 11, status: "completed" }],
		});
	});

	it("status: combines the latest status of each context", async () => {
		const send = (id: number, context: string, state: string): Promise<void> =>
			repo.webhook("status", { id, sha: SHA, context, state, ...at });
		// Same-second updates: the higher ID is the later status
		await send(2, "ci/a", "success");
		await send(1, "ci/a", "pending");
		expect(await repo.read(`/commits/${SHA}/status`)).toMatchObject({
			state: "success",
			total_count: 1,
		});
		await send(3, "ci/b", "error");
		expect(await repo.read(`/commits/${SHA}/status`)).toMatchObject({
			state: "failure",
			total_count: 2,
		});
	});

	it("deployment and deployment_status: keep the latest state whatever the order", async () => {
		const deployment = { id: 1, sha: SHA, ref: "main", environment: "production", ...at };
		await repo.webhook("deployment_status", {
			deployment,
			deployment_status: { state: "success", updated_at: T1 },
		});
		await repo.webhook("deployment", { deployment });
		const state = await runInDurableObject(repo.ciStub, (_instance, ctx) =>
			ctx.storage.sql.exec("SELECT latest_state FROM deployments").one(),
		);
		expect(state).toEqual({ latest_state: "success" });
		expect(await repo.read("/deployments?environment=production&ref=main")).toMatchObject([
			{ id: 1 },
		]);
		expect(await repo.read("/deployments?environment=staging")).toEqual([]);
	});
});

describe("installation webhooks", () => {
	const organization = { login: "Acme" };

	it("team: creates, renames and deletes org teams", async () => {
		const read = async (): Promise<unknown> => (await repo.fetch("/orgs/acme/teams")).json();
		await repo.webhook("team", { action: "created", organization, team: { id: 1, slug: "core" } });
		await repo.webhook("team", { action: "created", organization, team: { id: 2, slug: "apps" } });
		await repo.webhook("team", { action: "edited", organization, team: { id: 1, slug: "zeta" } });
		expect(await read()).toEqual([
			{ id: 2, slug: "apps" },
			{ id: 1, slug: "zeta" },
		]);
		await repo.webhook("team", { action: "deleted", organization, team: { id: 2, slug: "apps" } });
		expect(await read()).toEqual([{ id: 1, slug: "zeta" }]);
	});

	it("organization: tracks members, which repository collaborator events do not change", async () => {
		const read = async (): Promise<unknown> => (await repo.fetch("/orgs/acme/members")).json();
		const alice = { id: 1, login: "alice" };
		const bob = { id: 2, login: "bob" };
		const member = (action: string, user: Json): Promise<void> =>
			repo.webhook("organization", {
				action,
				organization,
				membership: { role: "member", user },
			});
		await member("member_added", bob);
		await member("member_added", alice);
		expect(await read()).toEqual([alice, bob]);

		// `member` is about collaborators of one repository, who may be outside the org
		await repo.webhook("member", {
			action: "added",
			organization,
			member: { id: 3, login: "eve" },
		});
		await repo.webhook("member", { action: "removed", organization, member: alice });
		expect(await read()).toEqual([alice, bob]);

		await member("member_removed", alice);
		expect(await read()).toEqual([bob]);
	});

	it("repository: lets a new repository take over a deleted one's name", async () => {
		await repo.webhook("repository", { action: "deleted" });
		const live = { "cache-control": "no-cache" };
		expect((await repo.get("/issues", live)).status).toBe(404);

		const successor = { ...repo.payload, id: repo.repoId + 1_000_000 };
		await repo.webhook("repository", { action: "created", repository: successor });
		expect(await (await repo.get("", live)).json()).toMatchObject({ id: successor.id });
	});

	it("keeps the default branch and REST timestamps when a payload lacks them", async () => {
		await repo.webhook("push", {
			ref: "refs/heads/main",
			after: SHA,
			repository: { ...repo.payload, created_at: 1766224800, pushed_at: 1766224800 },
		});
		const expected = { created_at: "2025-12-20T10:00:00Z", pushed_at: "2025-12-20T10:00:00Z" };
		expect(await repo.read("")).toMatchObject(expected);
		expect(await (await repo.fetch("/installation/repositories")).json()).toMatchObject({
			total_count: 1,
			repositories: [expected],
		});

		const { default_branch: _, ...minimal } = repo.payload;
		await repo.webhook("installation_repositories", {
			action: "added",
			repositories_added: [minimal],
		});
		const resolved = await repo.installationStub.resolveRepo(repo.fullName);
		expect(resolved?.defaultBranch).toBe("main");
	});

	it("installation: blocks API keys while suspended", async () => {
		const live = { "cache-control": "no-cache" };
		await repo.webhook("installation", { action: "suspend" });
		expect((await repo.get("/issues", live)).status).toBe(403);
		await repo.webhook("installation", { action: "unsuspend" });
		expect((await repo.get("/issues", live)).status).toBe(200);
	});

	it("rejects payloads without an installation", async () => {
		expect((await sendWebhook("issues", { action: "opened" })).status).toBe(400);
		expect((await sendWebhook("ping", { zen: "ok" })).status).toBe(200);
	});
});
