CREATE TABLE `daily_labels` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_id` text,
	`name` text NOT NULL,
	`stage` text,
	`color` text DEFAULT 'slate' NOT NULL,
	`hidden` integer DEFAULT false NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "daily_labels_name_len" CHECK(length("daily_labels"."name") between 1 and 40),
	CONSTRAINT "daily_labels_stage" CHECK("daily_labels"."stage" is null or "daily_labels"."stage" in ('quote', 'docs', 'underwriting', 'payment', 'issued', 'hold', 'lost')),
	CONSTRAINT "daily_labels_color" CHECK("daily_labels"."color" in ('teal', 'sky', 'violet', 'amber', 'rose', 'emerald', 'slate'))
);
--> statement-breakpoint
CREATE INDEX `daily_labels_owner_idx` ON `daily_labels` (`owner_id`);--> statement-breakpoint
CREATE TABLE `daily_update_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`update_id` integer NOT NULL,
	`label_id` integer,
	`label` text NOT NULL,
	`stage` text,
	`lead_id` integer,
	`client` text DEFAULT '' NOT NULL,
	`amount` real,
	`note` text DEFAULT '' NOT NULL,
	`source` text DEFAULT 'typed' NOT NULL,
	`auto_key` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`update_id`) REFERENCES `daily_updates`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`label_id`) REFERENCES `daily_labels`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "daily_update_items_source" CHECK("daily_update_items"."source" in ('auto', 'typed')),
	CONSTRAINT "daily_update_items_stage" CHECK("daily_update_items"."stage" is null or "daily_update_items"."stage" in ('quote', 'docs', 'underwriting', 'payment', 'issued', 'hold', 'lost')),
	CONSTRAINT "daily_update_items_amount" CHECK("daily_update_items"."amount" is null or "daily_update_items"."amount" >= 0),
	CONSTRAINT "daily_update_items_label_len" CHECK(length("daily_update_items"."label") between 1 and 40),
	CONSTRAINT "daily_update_items_note_len" CHECK(length("daily_update_items"."note") <= 1000),
	CONSTRAINT "daily_update_items_client_len" CHECK(length("daily_update_items"."client") <= 200)
);
--> statement-breakpoint
CREATE INDEX `daily_update_items_update_idx` ON `daily_update_items` (`update_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `daily_update_items_auto_key` ON `daily_update_items` (`update_id`,`auto_key`);--> statement-breakpoint
CREATE TABLE `daily_updates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`date` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`submitted_at` text,
	`late` integer DEFAULT false NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`mood` text,
	`leave_by` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`leave_by`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "daily_updates_status" CHECK("daily_updates"."status" in ('draft', 'submitted', 'leave')),
	CONSTRAINT "daily_updates_mood" CHECK("daily_updates"."mood" is null or "daily_updates"."mood" in ('tired', 'okay', 'great')),
	CONSTRAINT "daily_updates_summary_len" CHECK(length("daily_updates"."summary") <= 1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `daily_updates_user_date_key` ON `daily_updates` (`user_id`,`date`);--> statement-breakpoint
CREATE INDEX `daily_updates_date_idx` ON `daily_updates` (`date`);--> statement-breakpoint
-- Starter team labels: the seven work-cycle stages of the old Excel Daily Register, then everyday work.
INSERT INTO `daily_labels` (`owner_id`, `name`, `stage`, `color`) VALUES
	(NULL, 'Quote / Lead shared', 'quote', 'sky'),
	(NULL, 'Docs & CKYC collected', 'docs', 'violet'),
	(NULL, 'Proposal punched / UW', 'underwriting', 'violet'),
	(NULL, 'Payment link sent', 'payment', 'amber'),
	(NULL, 'Policy issued', 'issued', 'emerald'),
	(NULL, 'Query / On hold', 'hold', 'amber'),
	(NULL, 'Lost / Cancelled', 'lost', 'rose'),
	(NULL, 'Client meeting', NULL, 'teal'),
	(NULL, 'Calls made', NULL, 'teal'),
	(NULL, 'Follow-up', NULL, 'slate'),
	(NULL, 'New lead added', NULL, 'sky');
