CREATE TABLE IF NOT EXISTS `dvi_osrm_route_cache` (
    `route_key` CHAR(64) NOT NULL,
    `journey` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`route_key`)
) ENGINE=InnoDB
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
