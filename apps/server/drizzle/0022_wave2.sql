CREATE TABLE `conversation_user_flags` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`conversation_id` integer NOT NULL,
	`pinned` integer DEFAULT false NOT NULL,
	`starred` integer DEFAULT false NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_conversation_user_flags` ON `conversation_user_flags` (`user_id`,`conversation_id`);--> statement-breakpoint
CREATE TABLE `inquiry_sites` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`domains_json` text DEFAULT '[]' NOT NULL,
	`probe_url` text DEFAULT '' NOT NULL,
	`token` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`probe_status` text DEFAULT 'gray' NOT NULL,
	`probed_at` text,
	`probe_message` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inquiry_sites_token_unique` ON `inquiry_sites` (`token`);--> statement-breakpoint
CREATE TABLE `user_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`sid` text NOT NULL,
	`token_hash` text NOT NULL,
	`user_agent` text DEFAULT '' NOT NULL,
	`ip` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`revoked_at` text,
	`revoke_reason` text DEFAULT '' NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `user_sessions_sid_unique` ON `user_sessions` (`sid`);--> statement-breakpoint
CREATE INDEX `idx_user_sessions_user_revoked` ON `user_sessions` (`user_id`,`revoked_at`);--> statement-breakpoint
ALTER TABLE `company_profiles` ADD `active` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `spam_state` text DEFAULT 'normal' NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `labels_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `drive_files` ADD `note` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `attachments_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `quote_templates` ADD `created_by` integer;--> statement-breakpoint
ALTER TABLE `quotes` ADD `template_code` text;--> statement-breakpoint
ALTER TABLE `quotes` ADD `salesperson_json` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `job_title` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `mobile` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `whatsapp` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `wechat` text DEFAULT '' NOT NULL;--> statement-breakpoint
INSERT INTO `inquiry_sites` (`name`, `domains_json`, `token`, `active`, `probe_status`, `probe_message`, `created_at`, `updated_at`)
SELECT '默认站点', '[]', `value`, 1, 'gray', '', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM `app_settings`
WHERE `key` = 'inquiry_web_token'
  AND NOT EXISTS (SELECT 1 FROM `inquiry_sites` WHERE `token` = `app_settings`.`value`);
