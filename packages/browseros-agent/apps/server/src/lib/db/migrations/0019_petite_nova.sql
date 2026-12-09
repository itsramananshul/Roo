CREATE TABLE `page_watch_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`checked_at` integer NOT NULL,
	`changed` integer NOT NULL,
	`content_hash` text,
	`diff` text,
	`error` text,
	FOREIGN KEY (`watch_id`) REFERENCES `page_watches`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_watch_checks_watch_id_idx` ON `page_watch_checks` (`watch_id`);--> statement-breakpoint
CREATE INDEX `page_watch_checks_checked_at_idx` ON `page_watch_checks` (`checked_at`);--> statement-breakpoint
CREATE TABLE `page_watches` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`selector` text,
	`interval_minutes` integer DEFAULT 60 NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`notify` integer DEFAULT true NOT NULL,
	`last_checked_at` integer,
	`last_changed_at` integer,
	`last_content_hash` text,
	`last_content` text,
	`last_error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `page_watches_enabled_idx` ON `page_watches` (`enabled`);--> statement-breakpoint
CREATE TABLE `playbooks` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'skill' NOT NULL,
	`domain` text,
	`description` text DEFAULT '' NOT NULL,
	`steps` text NOT NULL,
	`source_conversation_id` text,
	`use_count` integer DEFAULT 0 NOT NULL,
	`last_used_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `playbooks_kind_name_idx` ON `playbooks` (`kind`,`name`);--> statement-breakpoint
CREATE INDEX `playbooks_domain_idx` ON `playbooks` (`domain`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `forked_from_conversation_id` text;--> statement-breakpoint
ALTER TABLE `conversations` ADD `forked_from_message_id` text;--> statement-breakpoint
ALTER TABLE `memory_notes` ADD `scope` text;--> statement-breakpoint
ALTER TABLE `scheduled_job_runs` ADD `attempt` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `scheduled_job_runs` ADD `diff_from_previous` text;--> statement-breakpoint
ALTER TABLE `scheduled_jobs` ADD `max_retries` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE `scheduled_jobs` ADD `notify_on_failure` integer DEFAULT true NOT NULL;