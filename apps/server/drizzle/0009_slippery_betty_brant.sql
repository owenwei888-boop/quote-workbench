CREATE TABLE `bank_accounts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`company_profile_id` integer NOT NULL,
	`name` text NOT NULL,
	`currency` text DEFAULT 'USD' NOT NULL,
	`beneficiary` text DEFAULT '' NOT NULL,
	`bank_name` text DEFAULT '' NOT NULL,
	`bank_address` text DEFAULT '' NOT NULL,
	`account_no` text DEFAULT '' NOT NULL,
	`swift_code` text DEFAULT '' NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text DEFAULT (CURRENT_TIMESTAMP) NOT NULL,
	FOREIGN KEY (`company_profile_id`) REFERENCES `company_profiles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_bank_accounts_company` ON `bank_accounts` (`company_profile_id`);--> statement-breakpoint
ALTER TABLE `company_profiles` ADD `tax_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `company_profiles` ADD `customs_code` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `quotes` ADD `bank_account_id` integer;
--> statement-breakpoint
-- 兼容回填：把各公司抬头原有银行信息迁为默认收款账户，并回填已有报价
INSERT INTO `bank_accounts` (`company_profile_id`, `name`, `currency`, `beneficiary`, `bank_name`, `bank_address`, `account_no`, `swift_code`, `is_default`, `active`, `created_at`, `updated_at`)
SELECT `id`, '默认收款账户', 'USD',
  COALESCE(json_extract(`bank_info_json`, '$.beneficiary'), ''),
  COALESCE(json_extract(`bank_info_json`, '$.bankName'), ''),
  COALESCE(json_extract(`bank_info_json`, '$.bankAddress'), ''),
  COALESCE(json_extract(`bank_info_json`, '$.accountNo'), ''),
  COALESCE(json_extract(`bank_info_json`, '$.swiftCode'), ''),
  1, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM `company_profiles`
WHERE COALESCE(json_extract(`bank_info_json`, '$.bankName'), '') <> ''
  AND NOT EXISTS (SELECT 1 FROM `bank_accounts` b WHERE b.`company_profile_id` = `company_profiles`.`id`);
--> statement-breakpoint
UPDATE `quotes`
SET `bank_account_id` = (
  SELECT b.`id` FROM `bank_accounts` b
  WHERE b.`company_profile_id` = `quotes`.`company_profile_id`
  ORDER BY b.`is_default` DESC, b.`id` ASC LIMIT 1
)
WHERE `bank_account_id` IS NULL AND `company_profile_id` IS NOT NULL;
