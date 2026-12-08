ALTER TABLE `profiles` ADD `is_tech` integer DEFAULT false NOT NULL;
--> statement-breakpoint
-- Ash (tech lead) asked on 2026-12-08 for tech@capitupindia.com to be the Tech team.
-- Only Tech team can grant Tech team, so the first one is set here.
UPDATE `profiles` SET `is_tech` = 1 WHERE `email` = 'tech@capitupindia.com' AND `role` = 'ADMIN';
