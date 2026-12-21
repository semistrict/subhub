CREATE TABLE `sync_pages` (
	`path` text PRIMARY KEY NOT NULL,
	`phase` text NOT NULL,
	`etag` text NOT NULL,
	`link` text,
	`body_gzip` blob NOT NULL,
	`fetched_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_sync_pages_phase` ON `sync_pages` (`phase`,`fetched_at`);--> statement-breakpoint
ALTER TABLE `repo_state` ADD `rate_limit_paused_until` integer;