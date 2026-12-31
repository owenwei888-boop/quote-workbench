ALTER TABLE `customers` ADD `stage` text DEFAULT 'new_inquiry' NOT NULL;--> statement-breakpoint
ALTER TABLE `customers` ADD `stage_updated_at` text;