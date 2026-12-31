CREATE TABLE `proforma_invoices` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`pi_no` text NOT NULL,
	`quote_id` integer NOT NULL,
	`quote_version_id` integer,
	`version_no` integer NOT NULL,
	`snapshot_json` text NOT NULL,
	`language` text DEFAULT 'en' NOT NULL,
	`template_code` text DEFAULT 'classic' NOT NULL,
	`currency` text NOT NULL,
	`total_amount` real NOT NULL,
	`customer_id` integer,
	`customer_name` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'issued' NOT NULL,
	`issued_by` integer,
	`issued_at` text NOT NULL,
	`won_at` text,
	`won_note` text,
	`cancelled_at` text,
	`cancel_reason` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`quote_id`) REFERENCES `quotes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`quote_version_id`) REFERENCES `quote_versions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`issued_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `proforma_invoices_pi_no_unique` ON `proforma_invoices` (`pi_no`);--> statement-breakpoint
CREATE INDEX `idx_pi_quote` ON `proforma_invoices` (`quote_id`);--> statement-breakpoint
CREATE INDEX `idx_pi_status` ON `proforma_invoices` (`status`);