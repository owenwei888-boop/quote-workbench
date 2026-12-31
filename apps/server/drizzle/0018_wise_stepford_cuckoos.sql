ALTER TABLE `customer_followups` ADD `channel` text DEFAULT 'note' NOT NULL;--> statement-breakpoint
ALTER TABLE `customer_followups` ADD `direction` text DEFAULT 'outbound' NOT NULL;--> statement-breakpoint
ALTER TABLE `customer_followups` ADD `subject` text DEFAULT '' NOT NULL;