CREATE TABLE `quote_templates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`header_style` text DEFAULT 'classic' NOT NULL,
	`layout` text DEFAULT 'standard' NOT NULL,
	`paper` text DEFAULT 'A4' NOT NULL,
	`accent_color` text DEFAULT '#2563eb' NOT NULL,
	`visible_fields_json` text DEFAULT '["sku","specs","desc","terms","bank","signatures","stamp"]' NOT NULL,
	`default_term_template_id` integer,
	`is_default` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`default_term_template_id`) REFERENCES `term_templates`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `quote_templates_code_unique` ON `quote_templates` (`code`);