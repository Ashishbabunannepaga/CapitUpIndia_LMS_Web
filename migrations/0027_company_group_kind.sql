ALTER TABLE `company_groups` ADD `kind` text DEFAULT 'company' NOT NULL;--> statement-breakpoint
-- Groups named "... family" (the retail families grouped from the policy files, 2026-12-03) are families.
UPDATE `company_groups` SET `kind` = 'family' WHERE lower(`name`) LIKE '% family';
