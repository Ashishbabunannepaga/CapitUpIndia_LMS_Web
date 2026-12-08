CREATE TABLE `work_requests` (
	`task_id` integer PRIMARY KEY NOT NULL,
	`category` text DEFAULT 'other' NOT NULL,
	`urgency` text DEFAULT 'whenever' NOT NULL,
	`impact` text DEFAULT 'me' NOT NULL,
	`source` text DEFAULT 'qr' NOT NULL,
	`decision` text DEFAULT 'pending' NOT NULL,
	`boss_rank` integer,
	`decision_note` text DEFAULT '' NOT NULL,
	`decided_by` text,
	`decided_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `work_tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "work_requests_category" CHECK("work_requests"."category" in ('bug', 'feature', 'access', 'data', 'report', 'idea', 'other')),
	CONSTRAINT "work_requests_urgency" CHECK("work_requests"."urgency" in ('blocked', 'this_week', 'whenever')),
	CONSTRAINT "work_requests_impact" CHECK("work_requests"."impact" in ('me', 'team', 'company', 'clients')),
	CONSTRAINT "work_requests_source" CHECK("work_requests"."source" in ('qr', 'app', 'idea')),
	CONSTRAINT "work_requests_decision" CHECK("work_requests"."decision" in ('pending', 'approved', 'on_hold', 'declined')),
	CONSTRAINT "work_requests_rank" CHECK("work_requests"."boss_rank" is null or "work_requests"."boss_rank" >= 1),
	CONSTRAINT "work_requests_note_len" CHECK(length("work_requests"."decision_note") <= 500)
);
--> statement-breakpoint
CREATE INDEX `work_requests_decision_idx` ON `work_requests` (`decision`,`boss_rank`);