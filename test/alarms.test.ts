import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { shouldBackoffBackgroundSync } from "../src/lib/github.ts";
import { adminFetch, type Json, mockGitHub, TestRepo } from "./helpers.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const RECONCILE_MS = 15 * MINUTE_MS;

let repo: TestRepo;
beforeEach(async () => {
	repo = await TestRepo.create();
});
afterEach(() => {
	vi.restoreAllMocks();
});

/** Milliseconds until the object's next alarm, or null when none is set. */
function untilAlarm(stub: DurableObjectStub): Promise<number | null> {
	return runInDurableObject(stub, async (_instance, state) => {
		const at = await state.storage.getAlarm();
		return at === null ? null : at - Date.now();
	});
}

function expectAbout(actual: number | null, expectedMs: number): void {
	expect(actual).toBeGreaterThan(expectedMs - 5_000);
	expect(actual).toBeLessThanOrEqual(expectedMs);
}

describe("RepoDO alarm", () => {
	// The Git mirror shares this alarm; without its pending sync only the reconciler is scheduled.
	beforeEach(() =>
		runInDurableObject(repo.repoStub, (_instance, state) => {
			state.storage.sql.exec("DELETE FROM git_mirror");
		}),
	);

	/** Fires the alarm as if the time the reconciler is waiting for had come. */
	const runReconcileAlarm = async (): Promise<boolean> => {
		await runInDurableObject(repo.repoStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE repo_state SET reconcile_due_at = 0 WHERE reconcile_due_at IS NOT NULL",
			);
		});
		return runDurableObjectAlarm(repo.repoStub);
	};

	/** Gives RepoDO a cached upstream token, as if InstallationDO had issued it. */
	const setToken = (): Promise<void> =>
		runInDurableObject(repo.repoStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE repo_state SET cached_token = 'ghs_test', cached_token_expires_at = ?",
				Date.now() + 60 * MINUTE_MS,
			);
		});

	const issue = (number: number, title: string, updatedAt: string): Json => ({
		id: 5000 + number,
		number,
		state: "open",
		title,
		created_at: "2026-12-01T00:00:00Z",
		updated_at: updatedAt,
	});

	it("is scheduled by the admin sync endpoint", async () => {
		const res = await adminFetch(`/installations/${repo.installationId}/repos/acme/widgets/sync`, {
			method: "POST",
		});
		expect(await res.json()).toMatchObject({ ok: true, repoId: repo.repoId });
		expect((await repo.repoStub.getStatus())?.backfillStatus).toBe("scheduled");
		expect(await untilAlarm(repo.repoStub)).not.toBeNull();
	});

	it("reconciles metadata and issues, then revalidates by ETag every 15 minutes", async () => {
		await setToken();
		await repo.webhook("issues", {
			action: "edited",
			issue: issue(1, "Newer local", "2026-12-20T12:00:00Z"),
		});
		const calls = mockGitHub(({ path, headers }) => {
			if (path.includes("/issues?")) {
				return Response.json([
					issue(1, "Older upstream", "2026-12-20T11:00:00Z"),
					issue(2, "Missed", "2026-12-20T11:00:00Z"),
				]);
			}
			return headers.get("if-none-match") === '"r1"'
				? new Response(null, { status: 304 })
				: Response.json(
						{ ...repo.payload, description: "Synced" },
						{ headers: { etag: '"r1"', "x-ratelimit-remaining": "4900" } },
					);
		});

		await repo.repoStub.scheduleSync(60_000);
		expect(await runReconcileAlarm()).toBe(true);

		expect(calls.map((c) => c.headers.get("authorization"))).toEqual([
			"Bearer ghs_test",
			"Bearer ghs_test",
		]);
		expect(await repo.read("")).toMatchObject({ description: "Synced" });
		expect(await repo.read("/issues/1")).toMatchObject({ title: "Newer local" });
		expect(await repo.read("/issues/2")).toMatchObject({ title: "Missed" });
		const status = await repo.repoStub.getStatus();
		expect(status).toMatchObject({ backfillStatus: "synced", rateLimitRemaining: 4900 });
		expect(status?.lastReconciledAt).not.toBeNull();
		expectAbout(await untilAlarm(repo.repoStub), RECONCILE_MS);

		await runReconcileAlarm();
		expect(calls[2].headers.get("if-none-match")).toBe('"r1"');
		expect(await repo.read("")).toMatchObject({ description: "Synced" });
		expect((await repo.repoStub.getStatus())?.backfillStatus).toBe("synced");
	});

	it("leaves a low rate limit to interactive traffic until it resets", async () => {
		await setToken();
		const calls = mockGitHub(() => Response.json([]));
		await repo.repoStub.recordRateLimit(499, Date.now() + 10 * MINUTE_MS);
		await repo.repoStub.scheduleSync(60_000);
		await runReconcileAlarm();
		expect(calls).toHaveLength(0);
		expect(await untilAlarm(repo.repoStub)).toBeGreaterThan(10 * MINUTE_MS);

		// Once the window has reset, the stale count must not hold sync back any longer
		await repo.repoStub.recordRateLimit(0, Date.now() - 1_000);
		await runReconcileAlarm();
		expect(calls).toHaveLength(2);
		expect((await repo.repoStub.getStatus())?.backfillStatus).toBe("synced");
	});

	it("spreads repositories that share a reset time", () => {
		const resetAt = Date.now() + MINUTE_MS;
		const delays = [0, 1, 25].map((repoId) => shouldBackoffBackgroundSync(0, resetAt, repoId) ?? 0);
		expect(delays[0]).toBeGreaterThan(MINUTE_MS);
		expect(new Set(delays.map((ms) => Math.round(ms / 1_000))).size).toBe(3);
		expect(shouldBackoffBackgroundSync(500, resetAt, 1)).toBeNull();
		expect(shouldBackoffBackgroundSync(null, null, 1)).toBeNull();
	});

	it("reports failed syncs and retries them", async () => {
		await setToken();
		mockGitHub(() =>
			Response.json({ message: "slow down" }, { status: 403, headers: { "retry-after": "120" } }),
		);
		await repo.repoStub.scheduleSync(60_000);
		await runReconcileAlarm();
		expect(await repo.repoStub.getStatus()).toMatchObject({
			backfillStatus: "error",
			lastReconciledAt: null,
		});
		expectAbout(await untilAlarm(repo.repoStub), 2 * MINUTE_MS);

		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		mockGitHub(() => Promise.reject(new Error("connection reset")));
		await runReconcileAlarm();
		expect(logged).toHaveBeenCalledOnce();
		expect((await repo.repoStub.getStatus())?.backfillStatus).toBe("error");
		expectAbout(await untilAlarm(repo.repoStub), RECONCILE_MS);
	});

	it("keeps checking for credentials when it has none", async () => {
		const calls = mockGitHub(() => Response.json({}));
		await repo.repoStub.scheduleSync(60_000);
		await runReconcileAlarm();
		expect(calls).toHaveLength(0);
		expect((await repo.repoStub.getStatus())?.backfillStatus).toBe("awaiting_credentials");
		expectAbout(await untilAlarm(repo.repoStub), RECONCILE_MS);
	});
});

describe("RepoCiDO alarm", () => {
	it("prunes telemetry older than 30 days, daily", async () => {
		const seed = async (id: number, ageDays: number): Promise<void> => {
			const at = new Date(Date.now() - ageDays * DAY_MS).toISOString();
			const head_sha = "a".repeat(40);
			const run = { id, head_sha, status: "completed", created_at: at, updated_at: at };
			const timed = { ...run, started_at: at, completed_at: at };
			await repo.webhook("check_suite", { check_suite: run });
			await repo.webhook("check_run", { check_run: timed });
			await repo.webhook("workflow_run", { workflow_run: run });
			await repo.webhook("workflow_job", { workflow_job: { ...timed, run_id: 1 } });
			await repo.webhook("status", {
				id,
				sha: head_sha,
				context: `ci/${id}`,
				state: "success",
				created_at: at,
				updated_at: at,
			});
			await repo.webhook("deployment", {
				deployment: { ...run, sha: head_sha, ref: "main", environment: "production" },
			});
		};
		await seed(1, 31);
		await seed(2, 29);
		await runInDurableObject(repo.ciStub, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE webhook_deliveries SET received_at = ? WHERE event = 'status'",
				Date.now() - 31 * DAY_MS,
			);
		});
		expectAbout(await untilAlarm(repo.ciStub), DAY_MS);

		expect(await runDurableObjectAlarm(repo.ciStub)).toBe(true);

		const status = await repo.ciStub.getStatus();
		expect(status?.counts).toEqual({
			checkSuites: 1,
			checkRuns: 1,
			workflowRuns: 1,
			workflowJobs: 1,
			commitStatuses: 1,
			deployments: 1,
		});
		expect(status?.lastPrunedAt).not.toBeNull();
		expect(await repo.read("/deployments")).toMatchObject([{ id: 2 }]);
		const deliveries = await runInDurableObject(repo.ciStub, (_instance, state) =>
			state.storage.sql.exec("SELECT event FROM webhook_deliveries").toArray(),
		);
		expect(deliveries).toHaveLength(10);
		expectAbout(await untilAlarm(repo.ciStub), DAY_MS);
	});
});
