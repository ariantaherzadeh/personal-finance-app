ALTER TABLE `rules` ADD `direction` text;--> statement-breakpoint
ALTER TABLE `rules` ADD `amount_min_minor` integer;--> statement-breakpoint
ALTER TABLE `rules` ADD `amount_max_minor` integer;--> statement-breakpoint
ALTER TABLE `rules` ADD `set_person_id` integer REFERENCES people(id);--> statement-breakpoint
ALTER TABLE `rules` ADD `set_joint` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `rules` ADD `set_property_id` integer REFERENCES properties(id);--> statement-breakpoint
ALTER TABLE `rules` ADD `set_notes` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `merchant` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `notes` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `property_id` integer REFERENCES properties(id);--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `link_transaction_id` integer REFERENCES transactions(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `rule_id` integer REFERENCES rules(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `suggestion_reason` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `suggestion_confidence` text;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `needs_input` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `staged_transactions` ADD `edited_fields` text;