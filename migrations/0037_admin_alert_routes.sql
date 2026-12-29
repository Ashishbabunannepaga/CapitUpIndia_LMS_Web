ALTER TABLE `notifications` ADD `in_bell` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `notifications` ADD `via_whatsapp` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Ash asked on 2026-12-16 for the "Daily updates missed" alert to reach only
-- Ashish (tech@capitupindia.com) and Satish Rudra, on WhatsApp only. The tech
-- team changes it on Admin > Alert recipients. Does nothing where neither is a
-- user, or where the routes were already set.
INSERT OR IGNORE INTO `app_settings` (`key`, `value`, `description`, `updated_at`)
SELECT 'admin_alert_routes',
  json_object('daily_missed', json_object('to', json_group_array(`id`), 'bell', json('false'), 'whatsapp', json('true'))),
  'Who gets each admin alert, and on which channels (Admin > Alert recipients).',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM `profiles`
WHERE `is_active` = 1 AND (`email` = 'tech@capitupindia.com' OR `full_name` = 'Satish Rudra')
HAVING count(*) > 0;
