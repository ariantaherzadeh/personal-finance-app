CREATE TABLE `people` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`aliases` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `people_name_unique` ON `people` (`name`);--> statement-breakpoint
ALTER TABLE `accounts` ADD `owner_person_id` integer REFERENCES people(id);--> statement-breakpoint
ALTER TABLE `accounts` ADD `parent_account_id` integer;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `card_last4` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `cardholder` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `target_account_id` integer REFERENCES accounts(id);--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `person_id` integer REFERENCES people(id);--> statement-breakpoint
ALTER TABLE `transactions` ADD `person_id` integer REFERENCES people(id);
