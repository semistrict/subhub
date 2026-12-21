CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`key_prefix` text NOT NULL,
	`key_hash` text NOT NULL,
	`scopes_json` text NOT NULL,
	`repo_allowlist_json` text,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_hash_unique` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE INDEX `idx_api_keys_hash` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `installation_meta` (
	`id` integer PRIMARY KEY NOT NULL,
	`installation_id` integer NOT NULL,
	`account_id` integer,
	`account_login` text,
	`account_type` text,
	`suspended_at` text,
	`app_token` text,
	`app_token_expires_at` integer,
	`payload_json` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_deliveries` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`event` text NOT NULL,
	`received_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `org_members` (
	`user_id` integer PRIMARY KEY NOT NULL,
	`org_login` text NOT NULL,
	`login` text NOT NULL,
	`role` text,
	`payload_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_org_members_org_login` ON `org_members` (`org_login`,`login`);--> statement-breakpoint
CREATE TABLE `org_teams` (
	`team_id` integer PRIMARY KEY NOT NULL,
	`org_login` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`payload_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_org_teams_org_slug` ON `org_teams` (`org_login`,`slug`);--> statement-breakpoint
CREATE TABLE `repo_aliases` (
	`full_name` text PRIMARY KEY NOT NULL,
	`repo_id` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_repo_aliases_repo_id` ON `repo_aliases` (`repo_id`);--> statement-breakpoint
CREATE TABLE `repositories` (
	`repo_id` integer PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`name` text NOT NULL,
	`full_name` text NOT NULL,
	`is_private` integer DEFAULT false NOT NULL,
	`default_branch` text,
	`archived` integer DEFAULT false NOT NULL,
	`removed_at` integer,
	`payload_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `repositories_full_name_unique` ON `repositories` (`full_name`);--> statement-breakpoint
CREATE INDEX `idx_repositories_full_name` ON `repositories` (`full_name`);--> statement-breakpoint
CREATE INDEX `idx_repositories_owner` ON `repositories` (`owner`);