CREATE TABLE `user_roles` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`role_id` integer NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_user_roles_user_role` ON `user_roles` (`user_id`,`role_id`);--> statement-breakpoint
CREATE INDEX `idx_user_roles_user` ON `user_roles` (`user_id`);--> statement-breakpoint
ALTER TABLE `departments` ADD `leader_id` integer;
--> statement-breakpoint
-- 兼容回填：现有主角色写入 user_roles
INSERT OR IGNORE INTO `user_roles` (`user_id`, `role_id`, `created_at`)
SELECT `id`, `role_id`, CURRENT_TIMESTAMP FROM `users` WHERE `role_id` IS NOT NULL;
--> statement-breakpoint
-- 拆分 quotes.cost 为查看成本与调整价格两项；外贸主管示例角色获得转交负责人权限
UPDATE `roles`
SET `permissions_json` = (
	SELECT json_group_array(value) FROM (
		SELECT value FROM json_each(`roles`.`permissions_json`) WHERE value <> 'quotes.cost'
		UNION SELECT 'quotes.cost.view' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.cost')
		UNION SELECT 'quotes.price.edit' WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.cost')
		UNION SELECT 'quotes.transfer' WHERE `roles`.`code` = 'sales_manager'
	)
)
WHERE EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.cost')
   OR (`roles`.`code` = 'sales_manager' AND NOT EXISTS (SELECT 1 FROM json_each(`roles`.`permissions_json`) WHERE value = 'quotes.transfer'));
