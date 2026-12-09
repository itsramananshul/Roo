CREATE TABLE `conversation_summaries` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`summary` text NOT NULL,
	`topics` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `conversation_summaries_updated_at_idx` ON `conversation_summaries` (`updated_at`);--> statement-breakpoint
CREATE TABLE `memory_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`text` text NOT NULL,
	`kind` text DEFAULT 'fact' NOT NULL,
	`source` text DEFAULT 'auto' NOT NULL,
	`conversation_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`last_used_at` integer,
	`use_count` integer DEFAULT 0 NOT NULL,
	`pinned` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX `memory_notes_updated_at_idx` ON `memory_notes` (`updated_at`);--> statement-breakpoint
CREATE INDEX `memory_notes_conversation_id_idx` ON `memory_notes` (`conversation_id`);--> statement-breakpoint
CREATE TABLE `memory_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`notes_enabled` integer DEFAULT true NOT NULL,
	`history_enabled` integer DEFAULT true NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE VIRTUAL TABLE `memory_notes_fts` USING fts5(`text`, content='memory_notes', content_rowid='rowid', tokenize='unicode61');--> statement-breakpoint
CREATE VIRTUAL TABLE `conversation_summaries_fts` USING fts5(`summary`, `topics`, content='conversation_summaries', content_rowid='rowid', tokenize='unicode61');--> statement-breakpoint
CREATE TRIGGER `memory_notes_fts_ai` AFTER INSERT ON `memory_notes` BEGIN
  INSERT INTO `memory_notes_fts`(`rowid`, `text`) VALUES (new.`rowid`, new.`text`);
END;--> statement-breakpoint
CREATE TRIGGER `memory_notes_fts_ad` AFTER DELETE ON `memory_notes` BEGIN
  INSERT INTO `memory_notes_fts`(`memory_notes_fts`, `rowid`, `text`) VALUES ('delete', old.`rowid`, old.`text`);
END;--> statement-breakpoint
CREATE TRIGGER `memory_notes_fts_au` AFTER UPDATE ON `memory_notes` BEGIN
  INSERT INTO `memory_notes_fts`(`memory_notes_fts`, `rowid`, `text`) VALUES ('delete', old.`rowid`, old.`text`);
  INSERT INTO `memory_notes_fts`(`rowid`, `text`) VALUES (new.`rowid`, new.`text`);
END;--> statement-breakpoint
CREATE TRIGGER `conversation_summaries_fts_ai` AFTER INSERT ON `conversation_summaries` BEGIN
  INSERT INTO `conversation_summaries_fts`(`rowid`, `summary`, `topics`) VALUES (new.`rowid`, new.`summary`, new.`topics`);
END;--> statement-breakpoint
CREATE TRIGGER `conversation_summaries_fts_ad` AFTER DELETE ON `conversation_summaries` BEGIN
  INSERT INTO `conversation_summaries_fts`(`conversation_summaries_fts`, `rowid`, `summary`, `topics`) VALUES ('delete', old.`rowid`, old.`summary`, old.`topics`);
END;--> statement-breakpoint
CREATE TRIGGER `conversation_summaries_fts_au` AFTER UPDATE ON `conversation_summaries` BEGIN
  INSERT INTO `conversation_summaries_fts`(`conversation_summaries_fts`, `rowid`, `summary`, `topics`) VALUES ('delete', old.`rowid`, old.`summary`, old.`topics`);
  INSERT INTO `conversation_summaries_fts`(`rowid`, `summary`, `topics`) VALUES (new.`rowid`, new.`summary`, new.`topics`);
END;
