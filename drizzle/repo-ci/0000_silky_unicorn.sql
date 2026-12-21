CREATE TABLE `check_runs` (
	`check_run_id` integer PRIMARY KEY NOT NULL,
	`check_suite_id` integer,
	`head_sha` text NOT NULL,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`conclusion` text,
	`started_at` text,
	`completed_at` text,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_check_runs_sha_name` ON `check_runs` (`head_sha`,`name`);--> statement-breakpoint
CREATE INDEX `idx_check_runs_updated` ON `check_runs` (`updated_at`);--> statement-breakpoint
CREATE TABLE `check_suites` (
	`suite_id` integer PRIMARY KEY NOT NULL,
	`head_sha` text NOT NULL,
	`head_branch` text,
	`status` text,
	`conclusion` text,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_check_suites_sha` ON `check_suites` (`head_sha`);--> statement-breakpoint
CREATE TABLE `ci_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`repo_id` integer NOT NULL,
	`full_name` text NOT NULL,
	`cached_token` text,
	`cached_token_expires_at` integer,
	`rate_limit_remaining` integer,
	`rate_limit_reset_at` integer,
	`last_webhook_at` integer,
	`last_pruned_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`event` text NOT NULL,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `commit_statuses` (
	`status_id` integer PRIMARY KEY NOT NULL,
	`sha` text NOT NULL,
	`context` text NOT NULL,
	`state` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_commit_statuses_sha_ctx` ON `commit_statuses` (`sha`,`context`);--> statement-breakpoint
CREATE TABLE `deployments` (
	`deployment_id` integer PRIMARY KEY NOT NULL,
	`sha` text NOT NULL,
	`ref` text NOT NULL,
	`environment` text NOT NULL,
	`latest_state` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_deployments_env_updated` ON `deployments` (`environment`,`updated_at`);--> statement-breakpoint
CREATE TABLE `workflow_jobs` (
	`job_id` integer PRIMARY KEY NOT NULL,
	`run_id` integer NOT NULL,
	`head_sha` text,
	`name` text NOT NULL,
	`status` text NOT NULL,
	`conclusion` text,
	`started_at` text,
	`completed_at` text,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_jobs_run` ON `workflow_jobs` (`run_id`);--> statement-breakpoint
CREATE TABLE `workflow_runs` (
	`run_id` integer PRIMARY KEY NOT NULL,
	`workflow_id` integer,
	`name` text,
	`head_branch` text,
	`head_sha` text NOT NULL,
	`event` text,
	`status` text,
	`conclusion` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`payload_json` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_runs_created` ON `workflow_runs` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_workflow_runs_sha` ON `workflow_runs` (`head_sha`);