-- Units are gone: keep which unit a transaction was for in its notes.
UPDATE `transactions` SET `notes` = TRIM(COALESCE(`notes` || ' · ', '') || 'Unit: ' || (SELECT `name` FROM `units` u WHERE u.`id` = `transactions`.`unit_id`))
WHERE `unit_id` IS NOT NULL;--> statement-breakpoint
UPDATE `transactions` SET `property_id` = (SELECT `property_id` FROM `units` u WHERE u.`id` = `transactions`.`unit_id`)
WHERE `unit_id` IS NOT NULL AND `property_id` IS NULL;--> statement-breakpoint
DROP TABLE `units`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`import_id` integer,
	`date` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`currency` text NOT NULL,
	`description_raw` text NOT NULL,
	`merchant` text,
	`category_id` integer,
	`property_id` integer,
	`card_last4` text,
	`person_id` integer,
	`transfer_id` text,
	`notes` text,
	`fingerprint` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`import_id`) REFERENCES `imports`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`person_id`) REFERENCES `people`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_transactions`("id", "account_id", "import_id", "date", "amount_minor", "currency", "description_raw", "merchant", "category_id", "property_id", "card_last4", "person_id", "transfer_id", "notes", "fingerprint", "created_at", "updated_at") SELECT "id", "account_id", "import_id", "date", "amount_minor", "currency", "description_raw", "merchant", "category_id", "property_id", "card_last4", "person_id", "transfer_id", "notes", "fingerprint", "created_at", "updated_at" FROM `transactions`;--> statement-breakpoint
DROP TABLE `transactions`;--> statement-breakpoint
ALTER TABLE `__new_transactions` RENAME TO `transactions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `tx_account_date` ON `transactions` (`account_id`,`date`);--> statement-breakpoint
CREATE INDEX `tx_date` ON `transactions` (`date`);--> statement-breakpoint
CREATE INDEX `tx_category` ON `transactions` (`category_id`);--> statement-breakpoint
CREATE INDEX `tx_fingerprint` ON `transactions` (`fingerprint`);