CREATE TABLE `drive_folders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`space` text DEFAULT 'public' NOT NULL,
	`customer_id` integer,
	`parent_id` integer,
	`name` text NOT NULL,
	`created_by` integer,
	`created_at` text NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_drive_folders_space` ON `drive_folders` (`space`,`customer_id`,`parent_id`);--> statement-breakpoint
CREATE TABLE `share_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `drive_files` ADD `folder_id` integer;--> statement-breakpoint
ALTER TABLE `drive_files` ADD `deleted_at` text;--> statement-breakpoint
ALTER TABLE `drive_files` ADD `deleted_by` integer REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `share_links` ADD `group_id` integer;--> statement-breakpoint
ALTER TABLE `share_links` ADD `target_url` text;