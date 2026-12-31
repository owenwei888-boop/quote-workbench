DROP INDEX IF EXISTS `uq_staging_user_product`;--> statement-breakpoint
ALTER TABLE `staging_items` ADD `variant_id` integer REFERENCES product_variants(id);--> statement-breakpoint
CREATE INDEX `idx_staging_user_product_variant` ON `staging_items` (`user_id`,`product_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_staging_user_variant` ON `staging_items` (`user_id`,`product_id`,COALESCE(`variant_id`,0));--> statement-breakpoint
ALTER TABLE `product_variants` ADD `unit_cost` real;--> statement-breakpoint
ALTER TABLE `product_variants` ADD `default_price` real;--> statement-breakpoint
ALTER TABLE `product_variants` ADD `default_currency` text;--> statement-breakpoint
ALTER TABLE `quote_items` ADD `variant_id` integer REFERENCES product_variants(id);--> statement-breakpoint
ALTER TABLE `quote_items` ADD `name_en_snapshot` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `quote_items` ADD `desc_en_snapshot` text DEFAULT '' NOT NULL;
