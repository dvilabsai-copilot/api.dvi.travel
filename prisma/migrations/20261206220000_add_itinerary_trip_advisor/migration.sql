CREATE TABLE `dvi_itinerary_trip_advice_runs` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `plan_id` INTEGER NOT NULL,
  `quote_id` VARCHAR(60) NOT NULL,
  `context_hash` CHAR(64) NOT NULL,
  `requested_by` INTEGER NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `completed_at` DATETIME(3) NULL,
  `status` VARCHAR(16) NOT NULL,
  `request_payload` LONGTEXT NOT NULL,
  `provider_response` LONGTEXT NULL,
  `response_markdown` LONGTEXT NULL,
  `provider_request_id` VARCHAR(128) NULL,
  `usage` JSON NULL,
  `estimated_cost_usd` DECIMAL(12, 6) NULL,
  INDEX `idx_trip_advice_cache` (`plan_id`, `context_hash`, `status`, `id`),
  INDEX `idx_trip_advice_quote` (`quote_id`, `id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
