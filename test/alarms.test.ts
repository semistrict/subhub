import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { adminFetch, TestRepo } from "./helpers.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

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

// Backfill and reconciliation themselves are covered in backfill.test.ts.
describe("RepoDO alarm", () => {
	it("serves background sync and the Git mirror, whichever is due first", async () => {
		const { installationId, repoId, fullName, repoStub } = repo;
		const identity = { installationId, repoId, owner: "acme", name: "widgets", fullName };
		await repoStub.requestGitMirror(10 * MINUTE_MS);
		await repoStub.startSync(identity, 5 * MINUTE_MS);
		expectAbout(await untilAlarm(repoStub), 5 * MINUTE_MS);

		// A webhook re-arms the alarm; it must not lose or hasten either job.
		await repo.webhook("label", { action: "created", label: { id: 1, name: "bug" } });
		expectAbout(await untilAlarm(repoStub), 5 * MINUTE_MS);

		await repoStub.stopSync();
		expectAbout(await untilAlarm(repoStub), 10 * MINUTE_MS);
	});
});

describe("admin sync endpoint", () => {
	it("schedules both objects", async () => {
		const res = await adminFetch(`/installations/${repo.installationId}/repos/acme/widgets/sync`, {
			method: "POST",
		});
		expect(await res.json()).toMatchObject({ ok: true, repoId: repo.repoId });
		for (const stub of [repo.repoStub, repo.ciStub]) {
			expect((await stub.getStatus())?.backfillStatus).toBe("scheduled");
			expect(await untilAlarm(stub)).not.toBeNull();
			await stub.stopSync();
		}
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
