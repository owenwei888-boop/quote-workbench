CREATE TABLE `drive_files` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`space` text DEFAULT 'public' NOT NULL,
	`customer_id` integer,
	`name` text NOT NULL,
	`stored_name` text NOT NULL,
	`mime_type` text DEFAULT 'application/octet-stream' NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`uploaded_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`uploaded_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_drive_space` ON `drive_files` (`space`,`customer_id`);--> statement-breakpoint
ALTER TABLE `suppliers` ADD `supplier_type` text DEFAULT 'factory' NOT NULL;--> statement-breakpoint
ALTER TABLE `suppliers` ADD `country` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `suppliers` ADD `specialty` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `suppliers` ADD `updated_at` text DEFAULT '' NOT NULL;
