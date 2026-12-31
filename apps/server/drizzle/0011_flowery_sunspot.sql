CREATE TABLE `product_categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`name_en` text DEFAULT '' NOT NULL,
	`spec_fields_json` text DEFAULT '[]' NOT NULL,
	`default_packaging_model` text DEFAULT 'carton_pack' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `products` ADD `category_id` integer REFERENCES product_categories(id);