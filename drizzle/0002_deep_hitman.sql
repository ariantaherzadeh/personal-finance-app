CREATE TABLE `cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`last4` text NOT NULL,
	`person_id` integer,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`person_id`) REFERENCES `people`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cards_account_last4` ON `cards` (`account_id`,`last4`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_staged_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`import_id` integer NOT NULL,
	`row_index` integer NOT NULL,
	`date` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`description` text NOT NULL,
	`balance_after_minor` integer,
	`source_line` integer,
	`card_last4` text,
	`cardholder` text,
	`person_id` integer,
	`is_duplicate` integer DEFAULT false NOT NULL,
	`include` integer DEFAULT true NOT NULL,
	`suggested_category_id` integer,
	FOREIGN KEY (`import_id`) REFERENCES `imports`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`person_id`) REFERENCES `people`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`suggested_category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_staged_transactions`("id", "import_id", "row_index", "date", "amount_minor", "description", "balance_after_minor", "source_line", "card_last4", "cardholder", "person_id", "is_duplicate", "include", "suggested_category_id") SELECT "id", "import_id", "row_index", "date", "amount_minor", "description", "balance_after_minor", "source_line", "card_last4", "cardholder", "person_id", "is_duplicate", "include", "suggested_category_id" FROM `staged_transactions`;--> statement-breakpoint
DROP TABLE `staged_transactions`;--> statement-breakpoint
ALTER TABLE `__new_staged_transactions` RENAME TO `staged_transactions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `staged_import` ON `staged_transactions` (`import_id`);--> statement-breakpoint
ALTER TABLE `transactions` ADD `property_id` integer REFERENCES properties(id);--> statement-breakpoint
ALTER TABLE `transactions` ADD `card_last4` text;--> statement-breakpoint
ALTER TABLE `units` ADD `share_pct` real;--> statement-breakpoint
ALTER TABLE `units` ADD `owner_occupied` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Supplementary card accounts become cards on their primary account.
INSERT INTO `cards` (`account_id`, `last4`, `person_id`)
  SELECT `parent_account_id`, `mask`, `owner_person_id` FROM `accounts`
  WHERE `parent_account_id` IS NOT NULL AND `mask` IS NOT NULL;--> statement-breakpoint
UPDATE `transactions` SET
  `card_last4` = (SELECT `mask` FROM `accounts` a WHERE a.`id` = `transactions`.`account_id`),
  `fingerprint` = (SELECT `parent_account_id` FROM `accounts` a WHERE a.`id` = `transactions`.`account_id`)
                  || substr(`fingerprint`, instr(`fingerprint`, '|')),
  `account_id` = (SELECT `parent_account_id` FROM `accounts` a WHERE a.`id` = `transactions`.`account_id`)
  WHERE `account_id` IN (SELECT `id` FROM `accounts` WHERE `parent_account_id` IS NOT NULL);--> statement-breakpoint
DELETE FROM `accounts` WHERE `parent_account_id` IS NOT NULL;--> statement-breakpoint
-- Transactions tagged to a unit belong to that unit's property.
UPDATE `transactions` SET `property_id` = (SELECT `property_id` FROM `units` u WHERE u.`id` = `transactions`.`unit_id`)
  WHERE `unit_id` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `accounts` DROP COLUMN `parent_account_id`;