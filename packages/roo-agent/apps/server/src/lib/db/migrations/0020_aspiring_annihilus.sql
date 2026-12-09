CREATE TABLE `browsing_memory_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`retention_days` integer DEFAULT 90 NOT NULL,
	`excluded_domains` text NOT NULL,
	`paused_hosts` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `browsing_pages` (
	`id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`host` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`content` text NOT NULL,
	`visited_at` integer NOT NULL,
	`visit_count` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `browsing_pages_url_unique` ON `browsing_pages` (`url`);--> statement-breakpoint
CREATE INDEX `browsing_pages_visited_at_idx` ON `browsing_pages` (`visited_at`);--> statement-breakpoint
CREATE INDEX `browsing_pages_host_idx` ON `browsing_pages` (`host`);--> statement-breakpoint
CREATE VIRTUAL TABLE `browsing_pages_fts` USING fts5(`title`, `url`, `content`, content='browsing_pages', content_rowid='rowid', tokenize='unicode61');--> statement-breakpoint
CREATE TRIGGER `browsing_pages_fts_ai` AFTER INSERT ON `browsing_pages` BEGIN
  INSERT INTO `browsing_pages_fts`(`rowid`, `title`, `url`, `content`) VALUES (new.`rowid`, new.`title`, new.`url`, new.`content`);
END;--> statement-breakpoint
CREATE TRIGGER `browsing_pages_fts_ad` AFTER DELETE ON `browsing_pages` BEGIN
  INSERT INTO `browsing_pages_fts`(`browsing_pages_fts`, `rowid`, `title`, `url`, `content`) VALUES ('delete', old.`rowid`, old.`title`, old.`url`, old.`content`);
END;--> statement-breakpoint
CREATE TRIGGER `browsing_pages_fts_au` AFTER UPDATE OF `title`, `url`, `content` ON `browsing_pages` BEGIN
  INSERT INTO `browsing_pages_fts`(`browsing_pages_fts`, `rowid`, `title`, `url`, `content`) VALUES ('delete', old.`rowid`, old.`title`, old.`url`, old.`content`);
  INSERT INTO `browsing_pages_fts`(`rowid`, `title`, `url`, `content`) VALUES (new.`rowid`, new.`title`, new.`url`, new.`content`);
END;
