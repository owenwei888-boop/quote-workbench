CREATE TABLE `ai_chat_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` integer NOT NULL,
	`role` text NOT NULL,
	`content` text NOT NULL,
	`meta_json` text DEFAULT '{}' NOT NULL,
	`created_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_ai_chat_conversation` ON `ai_chat_messages` (`conversation_id`,`id`);--> statement-breakpoint
CREATE TABLE `ai_engines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`protocol` text NOT NULL,
	`name` text NOT NULL,
	`base_url` text DEFAULT '' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`api_key_enc` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`extra_json` text DEFAULT '{}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_ai_engines_kind` ON `ai_engines` (`kind`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_ai_engines_primary` ON `ai_engines` (`kind`) WHERE "ai_engines"."is_primary" = 1;--> statement-breakpoint
CREATE TABLE `inbox_attachments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`conversation_id` integer NOT NULL,
	`kind` text DEFAULT 'audio' NOT NULL,
	`stored_name` text NOT NULL,
	`mime_type` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`duration_sec` real,
	`transcript_status` text DEFAULT 'none' NOT NULL,
	`transcript_text` text,
	`transcript_lang` text,
	`transcript_locked` integer DEFAULT false NOT NULL,
	`transcript_op_id` integer DEFAULT 0 NOT NULL,
	`transcripted_at` text,
	`uploaded_by` integer,
	`created_at` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`uploaded_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_inbox_attachments_conversation` ON `inbox_attachments` (`conversation_id`,`id`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `internal_note` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `reply_lang` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `reply_lang_locked` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `messages` ADD `lang` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `translation_text` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `translation_lang` text;--> statement-breakpoint
ALTER TABLE `messages` ADD `translation_locked` integer DEFAULT false NOT NULL;