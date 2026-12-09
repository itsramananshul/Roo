CREATE TABLE `action_cache_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`scope_version` text DEFAULT '' NOT NULL,
	`step_index` integer NOT NULL,
	`cache_key` text NOT NULL,
	`instruction` text NOT NULL,
	`action` text NOT NULL,
	`url_pattern` text DEFAULT '' NOT NULL,
	`hit_count` integer DEFAULT 0 NOT NULL,
	`heal_count` integer DEFAULT 0 NOT NULL,
	`last_status` text DEFAULT 'model' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `action_cache_scope_step_idx` ON `action_cache_entries` (`scope`,`step_index`);--> statement-breakpoint
CREATE INDEX `action_cache_key_idx` ON `action_cache_entries` (`cache_key`);