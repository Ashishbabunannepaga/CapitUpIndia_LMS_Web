-- Ash, 2026-12-12: one working calendar for the office. WhatsApp messages to
-- the team go out Monday to Friday, 09:30-18:30 India time, and wait for the
-- next opening otherwise. Days and hours live here (Admin > Task rules edits
-- them); holidays stay in business_holidays. Does nothing where already set.
INSERT OR IGNORE INTO `app_settings` (`key`, `value`, `description`, `updated_at`)
VALUES (
  'working_calendar',
  '{"days":[1,2,3,4,5],"start":"09:30","end":"18:30","timezone":"Asia/Kolkata"}',
  'Working days (0 = Sunday) and office hours (India time) for the whole office. WhatsApp messages to the team wait for these; holidays are in business_holidays.',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);
--> statement-breakpoint
-- The national holidays every office keeps; the tech team adds the rest
-- (Holi, Diwali and so on) on Admin > Task rules. Existing dates are left alone.
INSERT OR IGNORE INTO `business_holidays` (`date`, `name`, `created_at`) VALUES
  ('2027-01-26', 'Republic Day', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2027-08-15', 'Independence Day', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2027-10-02', 'Gandhi Jayanti', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
