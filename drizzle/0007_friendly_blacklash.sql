PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_market_prices` (
	`symbol` text NOT NULL,
	`date` text NOT NULL,
	`price_usd` integer NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`symbol`, `date`)
);
--> statement-breakpoint
-- Prices become whole US dollars: round each existing price to the nearest dollar as it's copied.
INSERT INTO `__new_market_prices`("symbol", "date", "price_usd", "source") SELECT "symbol", "date", CAST(ROUND("price_usd") AS INTEGER), "source" FROM `market_prices`;--> statement-breakpoint
DROP TABLE `market_prices`;--> statement-breakpoint
ALTER TABLE `__new_market_prices` RENAME TO `market_prices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;