-- Ash asked on 2026-12-10 for every new Closed Won to reach Satish (accounts)
-- on WhatsApp with the lead's details and link. Start the alert list with him;
-- the tech team changes it on Admin > WhatsApp. Does nothing where he isn't a user
-- or the list was already set.
INSERT OR IGNORE INTO `app_settings` (`key`, `value`, `description`, `updated_at`)
SELECT 'closed_won_whatsapp_to', json_array(`id`), 'People who get a WhatsApp (and bell) alert with the lead''s details when a lead becomes Closed Won.', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM `profiles`
WHERE `full_name` = 'Satish Rudra' AND `role` = 'ADMIN' AND `is_active` = 1
LIMIT 1;
