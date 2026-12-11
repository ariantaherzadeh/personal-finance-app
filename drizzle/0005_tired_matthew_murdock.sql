CREATE TABLE `asset_holdings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` integer NOT NULL,
	`date` text NOT NULL,
	`quantity` real NOT NULL,
	`amount_minor` integer,
	`notes` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `market_prices` (
	`symbol` text NOT NULL,
	`date` text NOT NULL,
	`price_usd` real NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`symbol`, `date`)
);
--> statement-breakpoint
ALTER TABLE `accounts` ADD `price_symbol` text;--> statement-breakpoint
ALTER TABLE `accounts` ADD `price_unit` text;--> statement-breakpoint
ALTER TABLE `accounts` ADD `purity` real;