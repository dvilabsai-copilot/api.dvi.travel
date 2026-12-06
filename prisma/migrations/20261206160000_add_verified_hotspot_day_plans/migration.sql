CREATE TABLE `dvi_hotspot_verified_hours` (
  `hotspot_id` INTEGER NOT NULL,
  `venue_key` VARCHAR(64) NOT NULL,
  `rules` JSON NOT NULL,
  `verified_at` DATETIME(3) NOT NULL,
  `recheck_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`hotspot_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `dvi_approved_hotspot_day_plans` (
  `route_key` VARCHAR(64) NOT NULL,
  `stops` JSON NOT NULL,
  `approved_by` INTEGER NOT NULL,
  `approved_at` DATETIME(3) NOT NULL,
  PRIMARY KEY (`route_key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
