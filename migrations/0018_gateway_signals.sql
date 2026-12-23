CREATE TABLE `gateway_signals` (
	`event_id` text PRIMARY KEY NOT NULL,
	`gateway_id` text NOT NULL,
	`measured_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`rat` text NOT NULL,
	`bars` integer,
	`rssi` real,
	`rsrp` real,
	`rsrq` real,
	`sinr` real,
	FOREIGN KEY (`gateway_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `gateway_signals_gateway_idx` ON `gateway_signals` (`gateway_id`,`measured_at`);