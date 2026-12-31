CREATE TABLE `quote_approvals` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`quote_id` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`trigger_reason` text DEFAULT '' NOT NULL,
	`request_note` text DEFAULT '' NOT NULL,
	`total_amount` real NOT NULL,
	`total_cost` real NOT NULL,
	`total_profit` real NOT NULL,
	`gross_margin_pct` real,
	`requested_by` integer,
	`requested_at` text NOT NULL,
	`decided_by` integer,
	`decided_at` text,
	`decision_note` text,
	FOREIGN KEY (`quote_id`) REFERENCES `quotes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`decided_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_quote_approvals_quote` ON `quote_approvals` (`quote_id`);--> statement-breakpoint
CREATE INDEX `idx_quote_approvals_status` ON `quote_approvals` (`status`);
--> statement-breakpoint
-- 兼容迁移：把旧版打包权限展开为细粒度权限（自定义角色同样生效）
UPDATE `roles`
SET `permissions_json` = (
	SELECT json_group_array(value) FROM (
		SELECT value FROM json_each(`roles`.`permissions_json`)
		WHERE value NOT IN ('customers.manage', 'quotes.manage')
		UNION SELECT 'customers.create' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'customers.manage')
		UNION SELECT 'customers.edit' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'customers.manage')
		UNION SELECT 'customers.delete' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'customers.manage')
		UNION SELECT 'quotes.create' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
		UNION SELECT 'quotes.edit' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
		UNION SELECT 'quotes.delete' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
		UNION SELECT 'quotes.submit' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
		UNION SELECT 'quotes.issue' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
		UNION SELECT 'quotes.approve' WHERE `roles`.`code` = 'sales_manager' AND EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.manage')
	)
)
WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value IN ('customers.manage', 'quotes.manage'));
