ALTER TABLE `customer_followups` ADD `reminder_sent_at` text;--> statement-breakpoint
ALTER TABLE `drive_folders` ADD `deleted_at` text;--> statement-breakpoint
ALTER TABLE `drive_folders` ADD `deleted_by` integer REFERENCES users(id);