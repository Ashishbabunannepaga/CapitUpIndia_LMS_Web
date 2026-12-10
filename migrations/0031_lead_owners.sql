CREATE TABLE `lead_owners` (
	`lead_id` integer NOT NULL,
	`user_id` text NOT NULL,
	`added_by` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	PRIMARY KEY(`lead_id`, `user_id`),
	FOREIGN KEY (`lead_id`) REFERENCES `leads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`added_by`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `lead_owners_user_idx` ON `lead_owners` (`user_id`,`lead_id`);--> statement-breakpoint
-- Open tabs refresh when a lead's owners change, like leads and tags (see 0003, 0010).
CREATE TRIGGER `lead_owners_bump_change_version_insert` AFTER INSERT ON `lead_owners`
WHEN (SELECT `version` FROM `change_version` WHERE `id` = 1) < CAST(strftime('%s', 'now') AS integer) BEGIN
  UPDATE `change_version` SET `version` = CAST(strftime('%s', 'now') AS integer) WHERE `id` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `lead_owners_bump_change_version_delete` AFTER DELETE ON `lead_owners`
WHEN (SELECT `version` FROM `change_version` WHERE `id` = 1) < CAST(strftime('%s', 'now') AS integer) BEGIN
  UPDATE `change_version` SET `version` = CAST(strftime('%s', 'now') AS integer) WHERE `id` = 1;
END;
