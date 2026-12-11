CREATE TABLE `stored_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sha256` text NOT NULL,
	`original_name` text NOT NULL,
	`path` text NOT NULL,
	`kind` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`account_id` integer,
	`period_end` text,
	`note` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `stored_files_sha256` ON `stored_files` (`sha256`);--> statement-breakpoint
CREATE UNIQUE INDEX `stored_files_path` ON `stored_files` (`path`);