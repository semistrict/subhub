CREATE TABLE `git_mirror` (
	`id` integer PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`requested_at` integer NOT NULL,
	`due_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`last_synced_sha` text,
	`last_synced_at` integer,
	`last_error` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `repo_state` ADD `reconcile_due_at` integer;