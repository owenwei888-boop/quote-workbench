CREATE TABLE `staging_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`product_id` integer NOT NULL,
	`qty` real DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_staging_user_product` ON `staging_items` (`user_id`,`product_id`);--> statement-breakpoint
ALTER TABLE `products` ADD `packaging_model` text DEFAULT 'carton_pack' NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `packaging_json` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `packaging_verified` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `products` ADD `packaging_verified_at` text;--> statement-breakpoint
ALTER TABLE `products` ADD `packaging_verified_by` integer REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `quote_items` ADD `packaging_model` text DEFAULT 'carton_pack' NOT NULL;--> statement-breakpoint
ALTER TABLE `quote_items` ADD `packaging_json` text DEFAULT '{}' NOT NULL;