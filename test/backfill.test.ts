import {
	evictDurableObject,
	reset,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { installationDoName, repoCiDoName, repoDoName } from "../src/lib/auth.ts";
import { signGitHubWebhookSignature } from "../src/lib/crypto.ts";
import { deterministicJitterMs, parseRateLimit } from "../src/lib/rate-limit.ts";
import { MAX_REQUESTS_PER_TICK, RECONCILE_INTERVAL_MS } from "../src/sync/engine.ts";
import type { RepoCiStatusSnapshot, RepoStatusSnapshot, SyncSnapshot } from "../src/types.ts";
import { FakeGitHubApi } from "./support/fake-github-api.ts";

const INSTALLATION_ID = 31;
const REPO_ID = 77;
const FULL_NAME = "acme/big";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REPOSITORY = {
	id: REPO_ID,
	name: "big",
	full_name: FULL_NAME,
	private: true,
	default_branch: "main",
	owner: { login: "acme" },
};
const IDENTITY = {
	installationId: INSTALLATION_ID,
	repoId: REPO_ID,
	owner: "acme",
	name: "big",
	fullName: FULL_NAME,
};

const installation = () => exports.InstallationDO.getByName(installationDoName(INSTALLATION_ID));
const repo = () => exports.RepoDO.getByName(repoDoName(INSTALLATION_ID, REPO_ID));
const ci = () => exports.RepoCiDO.getByName(repoCiDoName(INSTALLATION_ID, REPO_ID));

/** A GitHub timestamp `minutes` before the test's clock. */
function ago(minutes: number): string {
	return new Date(Date.now() - minutes * MINUTE).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function sendWebhook(event: string, payload: Record<string, unknown>): Promise<void> {
	const body = JSON.stringify({ installation: { id: INSTALLATION_ID }, ...payload });
	const res = await exports.default.fetch("https://subhub.test/webhooks/github", {
		method: "POST",
		headers: {
			"x-github-event": event,
			"x-github-delivery": crypto.randomUUID(),
			"x-hub-signature-256": await signGitHubWebhookSignature("test-webhook-secret", body),
		},
		body,
	});
	expect(res.status).toBe(200);
}

async function fetchStatus(): Promise<{ repo: RepoStatusSnapshot; ci: RepoCiStatusSnapshot }> {
	const res = await exports.default.fetch(
		`https://subhub.test/_subhub/installations/${INSTALLATION_ID}/repos/${FULL_NAME}/status`,
		{ headers: { authorization: "Bearer test-admin-secret" } },
	);
	expect(res.status).toBe(200);
	return res.json();
}

function phase(status: SyncSnapshot | null, name: string) {
	return status?.backfill?.phases.find((p) => p.name === name);
}

/** Fires `RepoDO`'s alarm with sync due, leaving out the Git mirror that shares the alarm. */
async function wakeRepo(): Promise<boolean> {
	await runInDurableObject(repo(), (_, state) => {
		state.storage.sql.exec("DELETE FROM git_mirror");
		state.storage.sql.exec(
			"UPDATE repo_state SET reconcile_due_at = 1 WHERE reconcile_due_at IS NOT NULL",
		);
	});
	return runDurableObjectAlarm(repo());
}

/** Fires alarms until the pass ends or something other than the page budget interrupts it. */
async function runPass(target: "repo" | "ci"): Promise<{ ticks: number; status: SyncSnapshot }> {
	vi.setSystemTime(Date.now() + 1000); // The faked clock stands still between passes otherwise.
	for (let ticks = 1; ticks <= 50; ticks++) {
		expect(await (target === "repo" ? wakeRepo() : runDurableObjectAlarm(ci()))).toBe(true);
		const status = (await (target === "repo" ? repo() : ci()).getStatus())!;
		if (status.backfillStatus !== "syncing") {
			return { ticks, status };
		}
	}
	throw new Error("Sync pass did not end");
}

function seedRepository(github: FakeGitHubApi): void {
	github.object("", REPOSITORY);
	github.list(
		"/labels",
		["bug", "docs", "perf"].map((name, i) => ({ id: i + 1, name, color: "fff" })),
	);
	// Together these exceed SQLite's 2 MB row limit, as release pages of busy repositories do.
	const body = "release notes ".repeat(90_000);
	github.list(
		"/releases",
		[1, 2].map((id) => ({ id, tag_name: `v${id}`, published_at: ago(900 - id), body })),
	);
	github.list(
		"/branches",
		["main", "dev", "old"].map((name, i) => ({
			name,
			commit: { sha: String(i).repeat(40) },
			protected: name === "main",
		})),
	);
	github.list("/git/matching-refs/tags/", [
		{ ref: "refs/tags/v1", object: { sha: "f".repeat(40), type: "tag" } },
	]);
	const issue = (number: number) => ({
		id: 1000 + number,
		number,
		state: "open",
		title: `Issue ${number}`,
		user: { login: "alice" },
		created_at: ago(1000),
		updated_at: ago(500 - number),
	});
	github.list("/issues", [
		...Array.from({ length: 21 }, (_, i) => issue(i + 1)),
		{ ...issue(22), pull_request: { url: "x" } },
		{ ...issue(23), pull_request: { url: "x" } },
	]);
	github.list(
		"/pulls",
		[22, 23].map((number) => ({
			...issue(number),
			id: 2000 + number,
			title: `PR ${number}`,
			merged_at: null,
			head: { ref: `topic-${number}`, sha: "a".repeat(40), label: `acme:topic-${number}` },
			base: { ref: "main", sha: "0".repeat(40) },
		})),
	);
	github.list(
		"/issues/comments",
		[1, 2, 3].map((id) => ({
			id,
			issue_url: `https://api.github.com/repos/${FULL_NAME}/issues/1`,
			user: { login: "bob" },
			created_at: ago(300),
			updated_at: ago(300 - id),
		})),
	);
	github.list("/pulls/comments", [
		{
			id: 9,
			pull_request_url: `https://api.github.com/repos/${FULL_NAME}/pulls/22`,
			created_at: ago(200),
			updated_at: ago(200),
		},
	]);
	github.list("/pulls/22/reviews", [
		{ id: 1, state: "APPROVED", submitted_at: ago(90) },
		{ id: 2, state: "COMMENTED", submitted_at: ago(80) },
		{ id: 3, state: "APPROVED", submitted_at: ago(70) },
	]);
	github.list("/pulls/23/reviews", []);
}

describe("resumable backfill and reconciliation", () => {
	let github: FakeGitHubApi;

	beforeEach(async () => {
		// A clock ahead of the runtime's keeps scheduled alarms from firing on their own; noon keeps
		// tests clear of a date change.
		const now = (Math.ceil(Date.now() / DAY) + 1.5) * DAY;
		vi.useFakeTimers({ toFake: ["Date"], now });
		github = new FakeGitHubApi(FULL_NAME, REPO_ID);
		github.resetAt = Math.ceil(Date.now() / 1000) * 1000 + 30 * MINUTE;
		seedRepository(github);
		await installation().ensureInstallation({ installationId: INSTALLATION_ID });
		await runInDurableObject(installation(), (_, state) => {
			state.storage.sql.exec(
				"UPDATE installation_meta SET app_token = 'ghs_test', app_token_expires_at = ?",
				Date.now() + 30 * DAY,
			);
		});
	});

	afterEach(async () => {
		await reset();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("backfills a newly installed repo across alarms and resumes after eviction", async () => {
		await sendWebhook("installation", { action: "created", repositories: [REPOSITORY] });
		expect(await runDurableObjectAlarm(installation())).toBe(true);
		expect((await fetchStatus()).repo).toMatchObject({ backfillStatus: "scheduled" });

		// One alarm spends its request budget and leaves a cursor in the middle of the issues.
		await wakeRepo();
		expect(github.requests).toHaveLength(MAX_REQUESTS_PER_TICK);
		const partial = (await fetchStatus()).repo;
		expect(partial).toMatchObject({
			backfillStatus: "syncing",
			lastReconciledAt: null,
			backfill: { mode: "backfill", currentPhase: "issues", phasesTotal: 10, completedAt: null },
			counts: { labels: 3, releases: 2, refs: 4, pullRequests: 0 },
		});
		expect(phase(partial, "issues")).toMatchObject({ status: "running", totalPages: 12 });
		expect(partial.counts.issues).toBe(phase(partial, "issues")!.pages * 2);

		await evictDurableObject(repo());
		await runPass("repo");

		const done = (await fetchStatus()).repo;
		expect(done).toMatchObject({
			backfillStatus: "synced",
			backfill: { currentPhase: null, phasesCompleted: 10, lastError: null },
			counts: {
				issues: 23,
				pullRequests: 2,
				issueComments: 3,
				prReviews: 3,
				prReviewComments: 1,
				labels: 3,
				releases: 2,
				refs: 4,
			},
		});
		expect(done.lastReconciledAt).not.toBeNull();
		expect(done.nextAlarmAt).toBeGreaterThanOrEqual(Date.now() + RECONCILE_INTERVAL_MS);
		// Resuming neither skipped nor repeated a page.
		expect(new Set(github.paths()).size).toBe(github.requests.length);
		expect(await repo().getRef("tags/v1")).toMatchObject({ object: { type: "tag" } });
		expect((await repo().listPrReviews(22, { offset: 0, limit: 10 })).totalCount).toBe(3);
	});

	it("reconciles for free while nothing changed, then applies additions, edits and deletions", async () => {
		await repo().startSync(IDENTITY);
		await runPass("repo");
		await runPass("repo"); // First incremental pass establishes the `since` URLs.

		github.requests.length = 0;
		const { status: idle } = await runPass("repo");
		expect(idle.backfill).toMatchObject({ mode: "reconcile" });
		expect(github.requests.map((r) => r.status)).toEqual(github.requests.map(() => 304));
		expect((await repo().getStatus())!.counts).toMatchObject({ issues: 23, labels: 3, refs: 4 });

		github.list("/labels", [
			{ id: 1, name: "bug", color: "000" },
			{ id: 9, name: "new", color: "fff" },
		]);
		github.list("/branches", [{ name: "main", commit: { sha: "9".repeat(40) }, protected: true }]);
		const changed = { state: "closed", created_at: ago(1000), updated_at: ago(1) };
		github.list("/issues", [{ ...changed, id: 1001, number: 1, title: "Edited" }]);
		await runPass("repo");

		const labels = await repo().listLabels({ offset: 0, limit: 10 });
		expect(labels.itemsJson.map((json) => JSON.parse(json))).toMatchObject([
			{ name: "bug", color: "000" },
			{ name: "new" },
		]);
		expect((await repo().listBranches({ offset: 0, limit: 10 })).itemsJson).toHaveLength(1);
		expect(await repo().getRef("tags/v1")).not.toBeNull();
		expect(JSON.parse((await repo().getIssueJson(1))!)).toMatchObject({ title: "Edited" });
		expect((await repo().getStatus())!.counts.issues).toBe(23);
	});

	it("pauses at the safety reserve until the quota resets, then resumes at the next page", async () => {
		await repo().startSync(IDENTITY);
		github.intercept = (path) => {
			github.remaining = path === "/issues" ? 499 : 5000;
			return undefined;
		};
		const { status } = await runPass("repo");
		expect(status.backfillStatus).toBe("rate_limited");
		expect(status.rateLimitRemaining).toBe(499);
		expect(status.rateLimitPausedUntil).toBeGreaterThan(github.resetAt);
		expect(status.nextAlarmAt).toBe(status.rateLimitPausedUntil);
		// The page that revealed the low quota was still kept.
		expect(phase(status, "issues")).toMatchObject({ pages: 1, items: 2 });

		// An early wake-up must not spend quota.
		const before = github.requests.length;
		await wakeRepo();
		expect(github.requests).toHaveLength(before);
		expect((await repo().getStatus())!.nextAlarmAt).toBe(status.rateLimitPausedUntil);

		vi.setSystemTime(status.rateLimitPausedUntil! + 1);
		github.intercept = () => undefined;
		github.remaining = 5000;
		expect((await runPass("repo")).status.backfillStatus).toBe("synced");
		expect(github.paths()[before]).toBe("/issues#2");
		expect((await repo().getStatus())!.counts.issues).toBe(23);
	});

	it("honours Retry-After and escalates unexplained secondary limits without losing the page", async () => {
		await repo().startSync(IDENTITY);
		github.intercept = (path) =>
			path === "/labels" ? { status: 429, headers: { "retry-after": "600" } } : undefined;
		const first = (await runPass("repo")).status;
		expect(first.backfillStatus).toBe("rate_limited");
		expect(first.rateLimitPausedUntil).toBeGreaterThan(Date.now() + 10 * MINUTE);
		expect(first.rateLimitPausedUntil).toBeLessThanOrEqual(Date.now() + 11 * MINUTE);

		const message = "You have exceeded a secondary rate limit";
		github.intercept = (path) =>
			path === "/labels" ? { status: 403, body: { message } } : undefined;
		const waits: number[] = [];
		let pausedUntil = first.rateLimitPausedUntil!;
		for (let i = 0; i < 2; i++) {
			vi.setSystemTime(pausedUntil + 1);
			const { status } = await runPass("repo");
			expect(status.backfillStatus).toBe("rate_limited");
			pausedUntil = status.rateLimitPausedUntil!;
			waits.push(pausedUntil - Date.now());
		}
		expect(waits[1]! - waits[0]!).toBe(2 * MINUTE);

		vi.setSystemTime(pausedUntil + 1);
		github.intercept = () => undefined;
		const { status } = await runPass("repo");
		expect(status.backfillStatus).toBe("synced");
		expect(phase(status, "labels")).toMatchObject({ status: "done", items: 3 });
	});

	it("yields to interactive traffic that has drained the shared quota", async () => {
		await repo().startSync(IDENTITY);
		const headers = new Headers({
			"x-ratelimit-remaining": "120",
			"x-ratelimit-reset": String(github.resetAt / 1000),
		});
		await repo().observeRateLimit(parseRateLimit(200, headers, ""));
		expect((await runPass("repo")).status.backfillStatus).toBe("rate_limited");
		expect(github.requests).toHaveLength(0);

		// Other quota buckets say nothing about REST headroom.
		headers.set("x-ratelimit-resource", "search");
		headers.set("x-ratelimit-remaining", "1");
		await ci().startSync(IDENTITY);
		await repo().observeRateLimit(parseRateLimit(200, headers, ""));
		expect((await repo().getStatus())!.rateLimitRemaining).toBe(120);
	});

	it("skips resources the App may not read and retries upstream outages", async () => {
		await repo().startSync(IDENTITY);
		let outage = true;
		github.intercept = (path) => {
			if (path === "/releases") {
				return { status: 403, body: { message: "Resource not accessible by integration" } };
			}
			return path === "/branches" && outage ? { status: 502, body: {} } : undefined;
		};
		const { status: down } = await runPass("repo");
		expect(down).toMatchObject({
			backfillStatus: "retrying",
			rateLimitPausedUntil: null,
			backfill: { currentPhase: "branches", consecutiveFailures: 1 },
		});
		expect(down.nextAlarmAt).toBeGreaterThan(Date.now());

		outage = false;
		const { status } = await runPass("repo");
		expect(status.backfillStatus).toBe("synced");
		expect(phase(status, "releases")).toMatchObject({ status: "skipped", skippedListings: 1 });
		expect(phase(status, "branches")).toMatchObject({ status: "done", items: 3 });
	});

	it("reports an inaccessible repo as failed, with a single request per attempt", async () => {
		github.intercept = () => ({ status: 404, body: { message: "Not Found" } });
		await repo().startSync(IDENTITY);
		const { status } = await runPass("repo");
		expect(status).toMatchObject({ backfillStatus: "failed", lastReconciledAt: null });
		expect(status.nextAlarmAt).toBeGreaterThan(Date.now());
		expect(github.requests).toHaveLength(1);
	});

	it("waits for credentials and picks up once a token exists", async () => {
		const setExpiry = (at: number) =>
			runInDurableObject(installation(), (_, state) => {
				state.storage.sql.exec("UPDATE installation_meta SET app_token_expires_at = ?", at);
			});
		await setExpiry(0);
		await repo().startSync(IDENTITY);
		const { status } = await runPass("repo");
		expect(status.backfillStatus).toBe("awaiting_credentials");
		expect(status.nextAlarmAt).toBeGreaterThan(Date.now());

		await setExpiry(Date.now() + DAY);
		expect((await runPass("repo")).status.backfillStatus).toBe("synced");
	});

	it("never lets a background page overwrite fresher webhook data", async () => {
		await repo().startSync(IDENTITY);
		const update = { created_at: ago(1000), updated_at: ago(0), state: "closed" };
		await sendWebhook("issues", {
			action: "closed",
			repository: REPOSITORY,
			issue: { ...update, id: 1001, number: 1, title: "From webhook" },
		});
		// The push lands while the branches page is already in flight.
		let pushed: Promise<unknown> | undefined;
		github.intercept = (path) => {
			if (path === "/branches" && !pushed) {
				vi.setSystemTime(Date.now() + 1000);
				const payload = { ref: "refs/heads/main", after: "e".repeat(40) };
				pushed = runInDurableObject(repo(), (instance) =>
					instance.ingestWebhook("push-1", "push", JSON.stringify(payload)),
				);
			}
			return undefined;
		};
		await runPass("repo");
		await pushed;
		expect(JSON.parse((await repo().getIssueJson(1))!)).toMatchObject({ title: "From webhook" });
		expect((await repo().getRef("heads/main"))!.object.sha).toBe("e".repeat(40));
	});

	it("serves listing-shaped pull requests through the proxy, not as complete ones", async () => {
		await sendWebhook("installation", { action: "created", repositories: [REPOSITORY] });
		await runDurableObjectAlarm(installation());
		await runPass("repo");
		github.object("/pulls/22", { number: 22, merged: false, mergeable: true });
		const { token } = await installation().issueApiKey({
			installationId: INSTALLATION_ID,
			name: "reader",
		});
		const res = await exports.default.fetch(`https://subhub.test/repos/${FULL_NAME}/pulls/22`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(res.headers.get("x-subhub-cache")).toBe("MISS");
		expect(await res.json()).toMatchObject({ mergeable: true });

		// Merging patches the stored listing form, which must not make it look complete.
		const merge = JSON.stringify({ merged: true, sha: "b".repeat(40) });
		await repo().applyWriteThrough("PUT", "/pulls/22/merge", merge);
		expect((await repo().getPullRequest(22))!.isComplete).toBe(false);
	});

	it("starts added repos and stops removed ones", async () => {
		await sendWebhook("installation_repositories", {
			action: "added",
			repositories_added: [REPOSITORY],
		});
		await runDurableObjectAlarm(installation());
		await wakeRepo();
		const spent = github.requests.length;
		expect(spent).toBeGreaterThan(0);

		await sendWebhook("installation_repositories", {
			action: "removed",
			repositories_removed: [REPOSITORY],
		});
		await runDurableObjectAlarm(installation());
		await wakeRepo();
		expect(await repo().getStatus()).toMatchObject({
			backfillStatus: "stopped",
			nextAlarmAt: null,
		});
		await runDurableObjectAlarm(ci());
		expect(github.requests).toHaveLength(spent);
	});

	it("still stops a deleted repo whose name is reused before the stop is delivered", async () => {
		await sendWebhook("installation_repositories", {
			action: "added",
			repositories_added: [REPOSITORY],
		});
		await runDurableObjectAlarm(installation());
		await sendWebhook("repository", { action: "deleted", repository: REPOSITORY });
		await sendWebhook("installation_repositories", {
			action: "added",
			repositories_added: [{ ...REPOSITORY, id: REPO_ID + 1 }],
		});
		await runDurableObjectAlarm(installation());
		expect((await repo().getStatus())!.backfillStatus).toBe("stopped");
		const successor = exports.RepoDO.getByName(repoDoName(INSTALLATION_ID, REPO_ID + 1));
		expect((await successor.getStatus())!.backfillStatus).toBe("scheduled");
	});

	it("does not start syncing when the App is uninstalled", async () => {
		await sendWebhook("installation", { action: "created", repositories: [REPOSITORY] });
		await sendWebhook("installation", { action: "deleted", repositories: [REPOSITORY] });
		await runDurableObjectAlarm(installation());
		await wakeRepo();
		expect(github.requests).toHaveLength(0);
		expect((await repo().getStatus())!.nextAlarmAt).toBeNull();
		expect(await installation().resolveRepo(FULL_NAME)).toBeNull();
	});

	it("queues every repo of a large installation without exceeding one batch per alarm", async () => {
		const repositories = Array.from({ length: 60 }, (_, i) => ({
			...REPOSITORY,
			id: 500 + i,
			name: `r${i}`,
			full_name: `acme/r${i}`,
		}));
		await sendWebhook("installation", { action: "created", repositories });
		let alarms = 0;
		while (await runDurableObjectAlarm(installation())) {
			alarms += 1;
		}
		expect(alarms).toBe(3);
		const last = exports.RepoDO.getByName(repoDoName(INSTALLATION_ID, 559));
		expect(await last.getStatus()).toMatchObject({ backfillStatus: "scheduled" });
	});

	it("backfills recent workflow runs and check suites beside retention pruning", async () => {
		const run = (id: number, minutes: number) => ({
			id,
			workflow_id: 1,
			name: "CI",
			head_sha: String(id).repeat(40),
			status: "completed",
			conclusion: "success",
			created_at: ago(minutes),
			updated_at: ago(minutes),
		});
		github.list("/actions/runs", [run(1, 10), run(2, 20), run(3, 30)], "workflow_runs");
		const suite = (id: number, sha: string) => ({
			id,
			head_sha: sha,
			status: "completed",
			conclusion: "success",
			updated_at: ago(5),
		});
		github.list("/commits/HEAD/check-suites", [suite(10, "c".repeat(40))], "check_suites");
		for (const id of [1, 2]) {
			const sha = String(id).repeat(40);
			github.list(`/commits/${sha}/check-suites`, [suite(20 + id, sha)], "check_suites");
		}
		// Commit 3 answers 404: it must not cost the other commits their suites.
		await sendWebhook("check_run", {
			repository: REPOSITORY,
			check_run: {
				id: 1,
				head_sha: "d".repeat(40),
				name: "ancient",
				status: "completed",
				completed_at: ago(40 * 24 * 60),
			},
		});

		await ci().startSync(IDENTITY);
		const { status } = await runPass("ci");
		expect(status.backfillStatus).toBe("synced");
		expect(phase(status, "workflow_runs")).toMatchObject({ pages: 2, items: 3, status: "done" });
		expect(phase(status, "check_suites")).toMatchObject({ items: 3, skippedListings: 1 });
		expect(await ci().getStatus()).toMatchObject({
			counts: { workflowRuns: 3, checkSuites: 3, checkRuns: 0 },
		});
		expect((await ci().getStatus())!.lastPrunedAt).not.toBeNull();
		expect(status.nextAlarmAt).toBeLessThan(Date.now() + 2 * RECONCILE_INTERVAL_MS);

		github.requests.length = 0;
		await runPass("ci");
		expect(github.requests.filter((r) => r.path === "/actions/runs").map((r) => r.status)).toEqual([
			200, 200,
		]);
		github.requests.length = 0;
		await runPass("ci");
		expect(github.requests.filter((r) => r.path === "/actions/runs").map((r) => r.status)).toEqual([
			304, 304,
		]);
	});

	it("derives stable, spread-out jitter", () => {
		const jitters = Array.from({ length: 50 }, (_, i) =>
			deterministicJitterMs(`repo:${i}`, 55_000),
		);
		expect(jitters).toEqual(
			Array.from({ length: 50 }, (_, i) => deterministicJitterMs(`repo:${i}`, 55_000)),
		);
		expect(new Set(jitters).size).toBeGreaterThan(45);
	});
});
