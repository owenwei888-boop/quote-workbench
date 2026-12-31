CREATE TABLE `whatsapp_templates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`waba_id` text NOT NULL,
	`name` text NOT NULL,
	`language` text NOT NULL,
	`category` text DEFAULT '' NOT NULL,
	`status` text DEFAULT 'APPROVED' NOT NULL,
	`components_json` text DEFAULT '[]' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_whatsapp_templates` ON `whatsapp_templates` (`waba_id`,`name`,`language`);--> statement-breakpoint
ALTER TABLE `messages` ADD `external_message_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `delivery_status` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `delivery_error` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_conversations_channel_external` ON `conversations` (`channel`,`external_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `uq_messages_external_id` ON `messages` (`external_message_id`) WHERE `external_message_id` != '';
