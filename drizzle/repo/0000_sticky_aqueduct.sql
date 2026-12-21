CREATE TABLE `git_refs` (
	`ref` text PRIMARY KEY NOT NULL,
	`sha` text NOT NULL,
	`object_type` text DEFAULT 'commit' NOT NULL,
	`is_protected` integer DEFAULT false NOT NULL,
	`payload_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `http_cache` (
	`cache_key` text PRIMARY KEY NOT NULL,
	`status` integer NOT NULL,
	`etag` text,
	`content_type` text,
	`headers_json` text NOT NULL,
	`body` text NOT NULL,
	`cached_at` integer NOT NULL,
	`revalidated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `issue_comments` (
	`comment_id` integer PRIMARY KEY NOT NULL,
	`issue_number` integer NOT NULL,
	`author_login` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_issue_comments_issue` ON `issue_comments` (`issue_number`,`created_at`);--> statement-breakpoint
CREATE TABLE `issues` (
	`number` integer PRIMARY KEY NOT NULL,
	`github_id` integer NOT NULL,
	`is_pr` integer DEFAULT false NOT NULL,
	`state` text NOT NULL,
	`title` text NOT NULL,
	`author_login` text,
	`labels_json` text DEFAULT '[]' NOT NULL,
	`assignees_json` text DEFAULT '[]' NOT NULL,
	`milestone_number` integer,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`closed_at` text,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `issues_github_id_unique` ON `issues` (`github_id`);--> statement-breakpoint
CREATE INDEX `idx_issues_state_updated` ON `issues` (`state`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_issues_pr_state_updated` ON `issues` (`is_pr`,`state`,`updated_at`);--> statement-breakpoint
CREATE TABLE `labels` (
	`name` text PRIMARY KEY NOT NULL,
	`github_id` integer,
	`color` text,
	`description` text,
	`payload_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pr_review_comments` (
	`comment_id` integer PRIMARY KEY NOT NULL,
	`pr_number` integer NOT NULL,
	`review_id` integer,
	`path` text,
	`author_login` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_pr_review_comments_pr` ON `pr_review_comments` (`pr_number`,`created_at`);--> statement-breakpoint
CREATE TABLE `pr_reviews` (
	`review_id` integer PRIMARY KEY NOT NULL,
	`pr_number` integer NOT NULL,
	`author_login` text,
	`state` text NOT NULL,
	`submitted_at` text,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_pr_reviews_pr` ON `pr_reviews` (`pr_number`,`submitted_at`);--> statement-breakpoint
CREATE TABLE `pull_requests` (
	`number` integer PRIMARY KEY NOT NULL,
	`github_id` integer NOT NULL,
	`state` text NOT NULL,
	`draft` integer DEFAULT false NOT NULL,
	`merged` integer DEFAULT false NOT NULL,
	`head_ref` text,
	`head_sha` text,
	`head_label` text,
	`base_ref` text,
	`base_sha` text,
	`author_login` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`merged_at` text,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pull_requests_github_id_unique` ON `pull_requests` (`github_id`);--> statement-breakpoint
CREATE INDEX `idx_prs_state_updated` ON `pull_requests` (`state`,`updated_at`);--> statement-breakpoint
CREATE INDEX `idx_prs_head_sha` ON `pull_requests` (`head_sha`);--> statement-breakpoint
CREATE TABLE `releases` (
	`release_id` integer PRIMARY KEY NOT NULL,
	`tag_name` text NOT NULL,
	`draft` integer DEFAULT false NOT NULL,
	`prerelease` integer DEFAULT false NOT NULL,
	`published_at` text,
	`updated_at` integer NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_releases_published` ON `releases` (`published_at`);--> statement-breakpoint
CREATE TABLE `repo_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`full_name` text NOT NULL,
	`default_branch` text,
	`repo_etag` text,
	`payload_json` text,
	`cached_token` text,
	`cached_token_expires_at` integer,
	`rate_limit_remaining` integer,
	`rate_limit_reset_at` integer,
	`backfill_status` text DEFAULT 'idle' NOT NULL,
	`backfill_cursor_json` text,
	`last_webhook_at` integer,
	`last_reconciled_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`event` text NOT NULL,
	`action` text,
	`received_at` integer NOT NULL
);
