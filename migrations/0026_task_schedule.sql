ALTER TABLE `work_tasks` ADD `repeat_days` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `work_tasks` ADD `repeat_month_day` integer;--> statement-breakpoint
ALTER TABLE `work_tasks` ADD `remind_at` text;--> statement-breakpoint
ALTER TABLE `work_tasks` ADD `remind_message` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `work_tasks` ADD `remind_sent_for` text;--> statement-breakpoint
CREATE INDEX `work_tasks_remind_idx` ON `work_tasks` (`remind_at`);