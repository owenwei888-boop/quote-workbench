CREATE TABLE `api_idempotency` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`api_key_id` integer NOT NULL,
	`idempotency_key` text NOT NULL,
	`endpoint` text NOT NULL,
	`request_hash` text NOT NULL,
	`status_code` integer NOT NULL,
	`response_json` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_api_idempotency_key` ON `api_idempotency` (`api_key_id`,`idempotency_key`);--> statement-breakpoint
CREATE TABLE `api_keys` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`profile` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_prefix` text NOT NULL,
	`owner_id` integer NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`revoked_at` text,
	`last_used_at` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_keys_key_hash_unique` ON `api_keys` (`key_hash`);--> statement-breakpoint
CREATE TABLE `api_operation_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`operation_id` text NOT NULL,
	`row_no` integer NOT NULL,
	`sku` text DEFAULT '' NOT NULL,
	`external_id` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`product_id` integer,
	`message` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`operation_id`) REFERENCES `api_operations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_api_operation_items_op` ON `api_operation_items` (`operation_id`,`row_no`);--> statement-breakpoint
CREATE TABLE `api_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`api_key_id` integer NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`summary_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`api_key_id`) REFERENCES `api_keys`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `product_external_refs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` integer NOT NULL,
	`source_system` text DEFAULT 'default' NOT NULL,
	`external_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_product_external_ref` ON `product_external_refs` (`source_system`,`external_id`);--> statement-breakpoint
CREATE INDEX `idx_product_external_refs_product` ON `product_external_refs` (`product_id`);