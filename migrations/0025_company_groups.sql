CREATE TABLE `company_groups` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`name_normalized` text NOT NULL,
	`main_lead_id` integer,
	`created_by` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`main_lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "company_groups_name_len" CHECK(length(trim("company_groups"."name")) between 1 and 200)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `company_groups_name_idx` ON `company_groups` (`name_normalized`);--> statement-breakpoint
ALTER TABLE `leads` ADD `account_id` integer;--> statement-breakpoint
ALTER TABLE `leads` ADD `company_group_id` integer REFERENCES company_groups(id) ON DELETE set null;--> statement-breakpoint
CREATE INDEX `leads_account_idx` ON `leads` (`account_id`);--> statement-breakpoint
CREATE INDEX `leads_company_group_idx` ON `leads` (`company_group_id`);