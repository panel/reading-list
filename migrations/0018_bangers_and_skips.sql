CREATE TABLE `item_views` (
	`user_id` text NOT NULL,
	`item_kind` text NOT NULL,
	`item_id` text NOT NULL,
	`day` text NOT NULL,
	`passed` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `item_kind`, `item_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "item_views_item_kind" CHECK("item_views"."item_kind" IN ('post', 'link'))
);
--> statement-breakpoint
CREATE INDEX `item_views_user_day` ON `item_views` (`user_id`,`day`);--> statement-breakpoint
CREATE TABLE `visits` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`rows_seen` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `links` ADD `saved_by` text;--> statement-breakpoint
-- Hand-written: links an API token saved first (agents, the Shortcut) take its id
-- from the activity log, the only place that recorded it until now.
UPDATE `links` SET `saved_by` = (
	SELECT a.`token_id` FROM `activity` a
	WHERE a.`user_id` = `links`.`user_id` AND a.`target_id` = `links`.`id`
		AND a.`action` = 'link.save' AND a.`token_id` IS NOT NULL
	ORDER BY a.`created_at` LIMIT 1
)
WHERE `saved_by` IS NULL;
