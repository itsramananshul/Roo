CREATE TABLE `remote_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `remote_devices_token_hash_unique` ON `remote_devices` (`token_hash`);--> statement-breakpoint
CREATE INDEX `remote_devices_created_at_idx` ON `remote_devices` (`created_at`);--> statement-breakpoint
CREATE TABLE `remote_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL
);
