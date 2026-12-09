CREATE TABLE `conversation_run_states` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`user_request` text NOT NULL,
	`request_json` text NOT NULL,
	`resume_count` integer DEFAULT 0 NOT NULL,
	`abandoned_reason` text,
	`started_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `conversation_run_states_status_idx` ON `conversation_run_states` (`status`);