CREATE TABLE `missing_pages` (
	`day` text NOT NULL,
	`path` text NOT NULL,
	`bot` integer DEFAULT false NOT NULL,
	`hits` integer DEFAULT 1 NOT NULL,
	`signed_in` integer DEFAULT 0 NOT NULL,
	`referrer` text,
	`first_at` text NOT NULL,
	`last_at` text NOT NULL,
	PRIMARY KEY(`day`, `path`),
	CONSTRAINT "missing_pages_path_len" CHECK(length("missing_pages"."path") <= 300),
	CONSTRAINT "missing_pages_referrer_len" CHECK(length("missing_pages"."referrer") <= 300)
);
--> statement-breakpoint
CREATE INDEX `missing_pages_last_idx` ON `missing_pages` (`last_at`);