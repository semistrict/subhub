import type { SyncStatus } from "../types.ts";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export { syncPages } from "./sync.schema.ts";

export const ciState = sqliteTable("ci_state", {
	id: integer("id").primaryKey(),
	installationId: integer("installation_id").notNull(),
	repoId: integer("repo_id").notNull(),
	fullName: text("full_name").notNull(),
	cachedToken: text("cached_token"),
	cachedTokenExpiresAt: integer("cached_token_expires_at"),
	rateLimitRemaining: integer("rate_limit_remaining"),
	rateLimitResetAt: integer("rate_limit_reset_at"),
	rateLimitPausedUntil: integer("rate_limit_paused_until"),
	backfillStatus: text("backfill_status").$type<SyncStatus>().notNull().default("idle"),
	backfillCursorJson: text("backfill_cursor_json"),
	lastReconciledAt: integer("last_reconciled_at"),
	lastWebhookAt: integer("last_webhook_at"),
	lastPrunedAt: integer("last_pruned_at"),
	updatedAt: integer("updated_at").notNull(),
});

export const checkSuites = sqliteTable(
	"check_suites",
	{
		suiteId: integer("suite_id").primaryKey(),
		headSha: text("head_sha").notNull(),
		headBranch: text("head_branch"),
		status: text("status"),
		conclusion: text("conclusion"),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_check_suites_sha").on(table.headSha)],
);

export const checkRuns = sqliteTable(
	"check_runs",
	{
		checkRunId: integer("check_run_id").primaryKey(),
		checkSuiteId: integer("check_suite_id"),
		headSha: text("head_sha").notNull(),
		name: text("name").notNull(),
		status: text("status").notNull(),
		conclusion: text("conclusion"),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [
		index("idx_check_runs_sha_name").on(table.headSha, table.name),
		index("idx_check_runs_updated").on(table.updatedAt),
	],
);

export const workflowRuns = sqliteTable(
	"workflow_runs",
	{
		runId: integer("run_id").primaryKey(),
		workflowId: integer("workflow_id"),
		name: text("name"),
		headBranch: text("head_branch"),
		headSha: text("head_sha").notNull(),
		event: text("event"),
		status: text("status"),
		conclusion: text("conclusion"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [
		index("idx_workflow_runs_created").on(table.createdAt),
		index("idx_workflow_runs_sha").on(table.headSha),
	],
);

export const workflowJobs = sqliteTable(
	"workflow_jobs",
	{
		jobId: integer("job_id").primaryKey(),
		runId: integer("run_id").notNull(),
		headSha: text("head_sha"),
		name: text("name").notNull(),
		status: text("status").notNull(),
		conclusion: text("conclusion"),
		startedAt: text("started_at"),
		completedAt: text("completed_at"),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_workflow_jobs_run").on(table.runId)],
);

export const commitStatuses = sqliteTable(
	"commit_statuses",
	{
		statusId: integer("status_id").primaryKey(),
		sha: text("sha").notNull(),
		context: text("context").notNull(),
		state: text("state").notNull(),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_commit_statuses_sha_ctx").on(table.sha, table.context)],
);

export const deployments = sqliteTable(
	"deployments",
	{
		deploymentId: integer("deployment_id").primaryKey(),
		sha: text("sha").notNull(),
		ref: text("ref").notNull(),
		environment: text("environment").notNull(),
		latestState: text("latest_state"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_deployments_env_updated").on(table.environment, table.updatedAt)],
);

export const ciWebhookDeliveries = sqliteTable("webhook_deliveries", {
	deliveryId: text("delivery_id").primaryKey(),
	event: text("event").notNull(),
	receivedAt: integer("received_at").notNull(),
});
