import { desc, eq, gte, max } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { type AnyRecord, asNumber, asString } from "../lib/json.ts";
import * as schema from "./repo-ci.schema.ts";
import { supersedes, type WriteSource } from "./write-source.ts";

/** Writes the CI objects that both webhooks and background sync deliver to `RepoCiDO`. */
export class RepoCiRows {
	constructor(private readonly db: DrizzleSqliteDODatabase<typeof schema>) {}

	upsertCheckSuite(suite: AnyRecord, source: WriteSource = "live"): void {
		const suiteId = asNumber(suite.id);
		const headSha = asString(suite.head_sha);
		if (suiteId === null || !headSha) {
			return;
		}
		const updatedAt = asString(suite.updated_at) ?? new Date().toISOString();
		const existing = this.db
			.select({ updatedAt: schema.checkSuites.updatedAt })
			.from(schema.checkSuites)
			.where(eq(schema.checkSuites.suiteId, suiteId))
			.get();
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
			return;
		}
		const values = {
			headSha,
			headBranch: asString(suite.head_branch),
			status: asString(suite.status),
			conclusion: asString(suite.conclusion),
			updatedAt,
			payloadJson: JSON.stringify(suite),
		};
		this.db
			.insert(schema.checkSuites)
			.values({ suiteId, ...values })
			.onConflictDoUpdate({ target: schema.checkSuites.suiteId, set: values })
			.run();
	}

	upsertWorkflowRun(run: AnyRecord, source: WriteSource = "live"): void {
		const runId = asNumber(run.id);
		const headSha = asString(run.head_sha);
		if (runId === null || !headSha) {
			return;
		}
		const nowIso = new Date().toISOString();
		const updatedAt = asString(run.updated_at) ?? nowIso;
		const existing = this.db
			.select({ updatedAt: schema.workflowRuns.updatedAt })
			.from(schema.workflowRuns)
			.where(eq(schema.workflowRuns.runId, runId))
			.get();
		if (!supersedes(updatedAt, existing?.updatedAt, source)) {
			return;
		}
		const values = {
			workflowId: asNumber(run.workflow_id),
			name: asString(run.name),
			headBranch: asString(run.head_branch),
			headSha,
			event: asString(run.event),
			status: asString(run.status),
			conclusion: asString(run.conclusion),
			createdAt: asString(run.created_at) ?? nowIso,
			updatedAt,
			payloadJson: JSON.stringify(run),
		};
		this.db
			.insert(schema.workflowRuns)
			.values({ runId, ...values })
			.onConflictDoUpdate({ target: schema.workflowRuns.runId, set: values })
			.run();
	}

	/** Commits with workflow runs updated at or after `since`, latest activity first. */
	recentCommits(since: string | null, limit: number): string[] {
		const latest = max(schema.workflowRuns.updatedAt);
		return this.db
			.select({ headSha: schema.workflowRuns.headSha })
			.from(schema.workflowRuns)
			.where(since === null ? undefined : gte(schema.workflowRuns.updatedAt, since))
			.groupBy(schema.workflowRuns.headSha)
			.orderBy(desc(latest))
			.limit(limit)
			.all()
			.map((row) => row.headSha);
	}
}
