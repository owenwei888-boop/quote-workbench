CREATE TABLE `app_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `audit_logs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`actor_id` integer,
	`action` text NOT NULL,
	`entity` text DEFAULT '' NOT NULL,
	`entity_id` text DEFAULT '' NOT NULL,
	`detail_json` text DEFAULT '{}' NOT NULL,
	`created_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `company_profiles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name_zh` text NOT NULL,
	`name_en` text DEFAULT '' NOT NULL,
	`address_zh` text DEFAULT '' NOT NULL,
	`address_en` text DEFAULT '' NOT NULL,
	`phone` text DEFAULT '' NOT NULL,
	`email` text DEFAULT '' NOT NULL,
	`website` text DEFAULT '' NOT NULL,
	`logo_path` text,
	`bank_info_json` text DEFAULT '{}' NOT NULL,
	`default_language` text DEFAULT 'zh' NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `container_specs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`usable_volume_m3` real NOT NULL,
	`max_payload_kg` real NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `container_specs_code_unique` ON `container_specs` (`code`);--> statement-breakpoint
CREATE TABLE `customer_followups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`customer_id` integer NOT NULL,
	`quote_id` integer,
	`content` text NOT NULL,
	`next_follow_at` text,
	`created_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_followups_customer` ON `customer_followups` (`customer_id`);--> statement-breakpoint
CREATE TABLE `customers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`country` text DEFAULT '' NOT NULL,
	`contacts_json` text DEFAULT '[]' NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`default_currency` text DEFAULT 'USD' NOT NULL,
	`default_trade_term` text DEFAULT 'FOB' NOT NULL,
	`default_payment_terms` text DEFAULT '' NOT NULL,
	`credit_limit` real,
	`owner_id` integer,
	`note` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `fx_rates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_currency` text DEFAULT 'USD' NOT NULL,
	`base_currency` text DEFAULT 'CNY' NOT NULL,
	`rate` real NOT NULL,
	`source` text DEFAULT 'manual' NOT NULL,
	`effective_at` text NOT NULL,
	`created_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_fx_rates_pair` ON `fx_rates` (`quote_currency`,`effective_at`);--> statement-breakpoint
CREATE TABLE `loading_plans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_id` integer NOT NULL,
	`container_code` text NOT NULL,
	`result_json` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`quote_id`) REFERENCES `quotes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_loading_plans_quote` ON `loading_plans` (`quote_id`);--> statement-breakpoint
CREATE TABLE `products` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sku` text NOT NULL,
	`name_zh` text NOT NULL,
	`name_en` text DEFAULT '' NOT NULL,
	`desc_zh` text DEFAULT '' NOT NULL,
	`desc_en` text DEFAULT '' NOT NULL,
	`specs_json` text DEFAULT '{}' NOT NULL,
	`unit` text DEFAULT 'SET' NOT NULL,
	`image_path` text,
	`hs_code` text DEFAULT '' NOT NULL,
	`moq` real,
	`carton_l_cm` real,
	`carton_w_cm` real,
	`carton_h_cm` real,
	`pcs_per_carton` real,
	`gross_weight_kg` real,
	`net_weight_kg` real,
	`stackable` integer DEFAULT true NOT NULL,
	`max_layers` integer,
	`allowed_orientations` text DEFAULT 'LWH,LHW,WLH' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `products_sku_unique` ON `products` (`sku`);--> statement-breakpoint
CREATE TABLE `quote_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_id` integer NOT NULL,
	`line_no` integer NOT NULL,
	`product_id` integer,
	`sku_snapshot` text DEFAULT '' NOT NULL,
	`name_snapshot` text DEFAULT '' NOT NULL,
	`desc_snapshot` text DEFAULT '' NOT NULL,
	`spec_snapshot` text DEFAULT '{}' NOT NULL,
	`unit` text DEFAULT 'SET' NOT NULL,
	`qty` real NOT NULL,
	`cost_currency` text DEFAULT 'CNY' NOT NULL,
	`unit_cost` real NOT NULL,
	`price_mode` text DEFAULT 'percent' NOT NULL,
	`markup_pct` real,
	`fixed_addon` real,
	`unit_price` real NOT NULL,
	`line_total` real NOT NULL,
	`carton_l_cm` real,
	`carton_w_cm` real,
	`carton_h_cm` real,
	`pcs_per_carton` real,
	`gross_weight_kg` real,
	FOREIGN KEY (`quote_id`) REFERENCES `quotes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_quote_items_quote` ON `quote_items` (`quote_id`,`line_no`);--> statement-breakpoint
CREATE TABLE `quote_versions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_id` integer NOT NULL,
	`version_no` integer NOT NULL,
	`snapshot_json` text NOT NULL,
	`total_amount` real NOT NULL,
	`total_cost` real NOT NULL,
	`total_profit` real NOT NULL,
	`pdf_path` text,
	`created_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`quote_id`) REFERENCES `quotes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_quote_versions_no` ON `quote_versions` (`quote_id`,`version_no`);--> statement-breakpoint
CREATE TABLE `quotes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_no` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`customer_id` integer NOT NULL,
	`company_profile_id` integer,
	`term_template_id` integer,
	`currency` text DEFAULT 'USD' NOT NULL,
	`fx_rate` real NOT NULL,
	`fx_rate_at` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`trade_term` text DEFAULT 'FOB' NOT NULL,
	`port_loading` text DEFAULT '' NOT NULL,
	`port_discharge` text DEFAULT '' NOT NULL,
	`valid_until` text,
	`payment_terms_override` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`owner_id` integer,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`company_profile_id`) REFERENCES `company_profiles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`term_template_id`) REFERENCES `term_templates`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `quotes_quote_no_unique` ON `quotes` (`quote_no`);--> statement-breakpoint
CREATE INDEX `idx_quotes_customer` ON `quotes` (`customer_id`);--> statement-breakpoint
CREATE INDEX `idx_quotes_status` ON `quotes` (`status`);--> statement-breakpoint
CREATE TABLE `supplier_prices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`product_id` integer NOT NULL,
	`supplier_id` integer,
	`currency` text DEFAULT 'CNY' NOT NULL,
	`unit_price` real NOT NULL,
	`min_qty` real DEFAULT 1 NOT NULL,
	`quote_date` text NOT NULL,
	`valid_until` text,
	`remark` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`supplier_id`) REFERENCES `suppliers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_supplier_prices_product` ON `supplier_prices` (`product_id`,`min_qty`);--> statement-breakpoint
CREATE TABLE `suppliers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`contact` text DEFAULT '' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `term_templates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`trade_term` text DEFAULT 'FOB' NOT NULL,
	`payment_terms_zh` text DEFAULT '' NOT NULL,
	`payment_terms_en` text DEFAULT '' NOT NULL,
	`delivery_terms_zh` text DEFAULT '' NOT NULL,
	`delivery_terms_en` text DEFAULT '' NOT NULL,
	`warranty_zh` text DEFAULT '' NOT NULL,
	`warranty_en` text DEFAULT '' NOT NULL,
	`validity_days` integer DEFAULT 30 NOT NULL,
	`extra_terms_json` text DEFAULT '[]' NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`password_hash` text NOT NULL,
	`role` text DEFAULT 'sales' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`feishu_open_id` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);