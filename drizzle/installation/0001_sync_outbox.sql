CREATE TABLE `sync_outbox` (
	`repo_id` integer PRIMARY KEY NOT NULL,
	`change` text NOT NULL
);
