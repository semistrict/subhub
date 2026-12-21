import type { SyncStatus } from "../types.ts";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export { syncPages } from "./sync.schema.ts";

export const repoState = sqliteTable("repo_state", {
	id: integer("id").primaryKey(),
	installationId: integer("installation_id").notNull(),
	repoId: integer("repo_id").notNull(),
	owner: text("owner").notNull(),
	name: text("name").notNull(),
	fullName: text("full_name").notNull(),
	defaultBranch: text("default_branch"),
	payloadJson: text("payload_json"),
	cachedToken: text("cached_token"),
	cachedTokenExpiresAt: integer("cached_token_expires_at"),
	rateLimitRemaining: integer("rate_limit_remaining"),
	rateLimitResetAt: integer("rate_limit_reset_at"),
	rateLimitPausedUntil: integer("rate_limit_paused_until"),
	backfillStatus: text("backfill_status").$type<SyncStatus>().notNull().default("idle"),
	backfillCursorJson: text("backfill_cursor_json"),
	lastWebhookAt: integer("last_webhook_at"),
	lastReconciledAt: integer("last_reconciled_at"),
	reconcileDueAt: integer("reconcile_due_at"),
	updatedAt: integer("updated_at").notNull(),
});

export const issues = sqliteTable(
	"issues",
	{
		number: integer("number").primaryKey(),
		githubId: integer("github_id").notNull().unique(),
		isPr: integer("is_pr", { mode: "boolean" }).notNull().default(false),
		state: text("state").notNull(),
		title: text("title").notNull(),
		authorLogin: text("author_login"),
		labelsJson: text("labels_json").notNull().default("[]"),
		assigneesJson: text("assignees_json").notNull().default("[]"),
		milestoneNumber: integer("milestone_number"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		closedAt: text("closed_at"),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [
		index("idx_issues_state_updated").on(table.state, table.updatedAt),
		index("idx_issues_pr_state_updated").on(table.isPr, table.state, table.updatedAt),
	],
);

export const pullRequests = sqliteTable(
	"pull_requests",
	{
		number: integer("number").primaryKey(),
		githubId: integer("github_id").notNull().unique(),
		state: text("state").notNull(),
		draft: integer("draft", { mode: "boolean" }).notNull().default(false),
		merged: integer("merged", { mode: "boolean" }).notNull().default(false),
		headRef: text("head_ref"),
		headSha: text("head_sha"),
		headLabel: text("head_label"),
		baseRef: text("base_ref"),
		baseSha: text("base_sha"),
		authorLogin: text("author_login"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		mergedAt: text("merged_at"),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [
		index("idx_prs_state_updated").on(table.state, table.updatedAt),
		index("idx_prs_head_sha").on(table.headSha),
	],
);

export const issueComments = sqliteTable(
	"issue_comments",
	{
		commentId: integer("comment_id").primaryKey(),
		issueNumber: integer("issue_number").notNull(),
		authorLogin: text("author_login"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_issue_comments_issue").on(table.issueNumber, table.createdAt)],
);

export const prReviews = sqliteTable(
	"pr_reviews",
	{
		reviewId: integer("review_id").primaryKey(),
		prNumber: integer("pr_number").notNull(),
		authorLogin: text("author_login"),
		state: text("state").notNull(),
		submittedAt: text("submitted_at"),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_pr_reviews_pr").on(table.prNumber, table.submittedAt)],
);

export const prReviewComments = sqliteTable(
	"pr_review_comments",
	{
		commentId: integer("comment_id").primaryKey(),
		prNumber: integer("pr_number").notNull(),
		reviewId: integer("review_id"),
		path: text("path"),
		authorLogin: text("author_login"),
		createdAt: text("created_at").notNull(),
		updatedAt: text("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_pr_review_comments_pr").on(table.prNumber, table.createdAt)],
);

export const labels = sqliteTable("labels", {
	name: text("name").primaryKey(),
	githubId: integer("github_id"),
	color: text("color"),
	description: text("description"),
	payloadJson: text("payload_json").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export const releases = sqliteTable(
	"releases",
	{
		releaseId: integer("release_id").primaryKey(),
		tagName: text("tag_name").notNull(),
		draft: integer("draft", { mode: "boolean" }).notNull().default(false),
		prerelease: integer("prerelease", { mode: "boolean" }).notNull().default(false),
		publishedAt: text("published_at"),
		updatedAt: integer("updated_at").notNull(),
		payloadJson: text("payload_json").notNull(),
	},
	(table) => [index("idx_releases_published").on(table.publishedAt)],
);

export const gitRefs = sqliteTable("git_refs", {
	ref: text("ref").primaryKey(),
	sha: text("sha").notNull(),
	objectType: text("object_type").notNull().default("commit"),
	isProtected: integer("is_protected", { mode: "boolean" }).notNull().default(false),
	payloadJson: text("payload_json").notNull(),
	updatedAt: integer("updated_at").notNull(),
});

export type GitMirrorStatus =
	| "pending"
	| "importing"
	| "syncing"
	| "ready"
	| "failed"
	| "too_large"
	| "removing";

/** Sync state of this repository's Artifacts mirror (at most one row; none until requested). */
export const gitMirror = sqliteTable("git_mirror", {
	id: integer("id").primaryKey(),
	status: text("status").$type<GitMirrorStatus>().notNull(),
	requestedAt: integer("requested_at").notNull(),
	dueAt: integer("due_at"),
	attempts: integer("attempts").notNull().default(0),
	lastSyncedSha: text("last_synced_sha"),
	lastSyncedAt: integer("last_synced_at"),
	lastError: text("last_error"),
	updatedAt: integer("updated_at").notNull(),
});

export const httpCache = sqliteTable("http_cache", {
	cacheKey: text("cache_key").primaryKey(),
	status: integer("status").notNull(),
	etag: text("etag"),
	contentType: text("content_type"),
	headersJson: text("headers_json").notNull(),
	body: text("body").notNull(),
	cachedAt: integer("cached_at").notNull(),
	revalidatedAt: integer("revalidated_at").notNull(),
});

export const repoWebhookDeliveries = sqliteTable("webhook_deliveries", {
	deliveryId: text("delivery_id").primaryKey(),
	event: text("event").notNull(),
	action: text("action"),
	receivedAt: integer("received_at").notNull(),
});
