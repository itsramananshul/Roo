CREATE TABLE `site_recipes` (
	`id` text PRIMARY KEY NOT NULL,
	`origin` text NOT NULL,
	`request_key` text NOT NULL,
	`summary` text NOT NULL,
	`step_count` integer NOT NULL,
	`success_count` integer DEFAULT 0 NOT NULL,
	`failure_count` integer DEFAULT 0 NOT NULL,
	`failure_streak` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_used_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `site_recipes_origin_key_idx` ON `site_recipes` (`origin`,`request_key`);--> statement-breakpoint
CREATE INDEX `site_recipes_origin_idx` ON `site_recipes` (`origin`);