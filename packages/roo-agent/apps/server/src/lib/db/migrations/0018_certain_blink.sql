CREATE TABLE `conversation_goals` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`goal_text` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`message` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
