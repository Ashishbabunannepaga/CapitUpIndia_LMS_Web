-- Renewal countdown without night-time and too-late steps (bug A3 in the
-- 2026-12-10 review). The due time is 10:00 on the renewal date, so T-10 Hours
-- fell at midnight and T-1 Hour, T-30 Minutes and T-5 Minutes came after the
-- old policy had already ended (Indian policies end at midnight the night
-- before the renewal date). T-24 Hours, at 10:00 the day before, stays and is
-- shown as "Policy expires tonight". Data only: no table changes.
DELETE FROM `renewal_milestone_offsets` WHERE `milestone` IN ('T-10 Hours', 'T-1 Hour', 'T-30 Minutes', 'T-5 Minutes');
--> statement-breakpoint
-- Their reminders that have not gone out yet. Sent ones keep their bell history.
DELETE FROM `events`
WHERE `is_background_reminder` = 1 AND `reminder_sent_at` IS NULL
  AND `milestone` IN ('T-10 Hours', 'T-1 Hour', 'T-30 Minutes', 'T-5 Minutes');
--> statement-breakpoint
UPDATE `events`
SET `title` = substr(replace(`title`, 'T-24 Hours renewal reminder:', 'Policy expires tonight:'), 1, 300)
WHERE `is_background_reminder` = 1 AND `reminder_sent_at` IS NULL AND `milestone` = 'T-24 Hours';
