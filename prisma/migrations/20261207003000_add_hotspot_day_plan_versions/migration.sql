CREATE TABLE `dvi_hotspot_day_plan_versions` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `route_key` VARCHAR(64) NOT NULL,
  `profile_key` CHAR(64) NOT NULL,
  `template_key` CHAR(64) NOT NULL,
  `version` INTEGER NOT NULL,
  `active_key` CHAR(64) NULL,
  `definition` JSON NOT NULL,
  `stops` JSON NOT NULL,
  `source_quote` VARCHAR(60) NOT NULL,
  `source_day` INTEGER NOT NULL,
  `source_date` CHAR(10) NOT NULL,
  `source_draft` INTEGER NULL,
  `created_by` INTEGER NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `approved_by` INTEGER NULL,
  `approved_at` DATETIME(3) NULL,
  `disabled_at` DATETIME(3) NULL,
  `verification` JSON NULL,
  `dependency_hash` CHAR(64) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `uq_hotspot_template_active` (`active_key`),
  UNIQUE INDEX `uq_hotspot_template_version` (`template_key`, `version`),
  INDEX `idx_hotspot_template_match` (`route_key`, `profile_key`, `active_key`),
  CONSTRAINT `fk_hotspot_template_route` FOREIGN KEY (`route_key`) REFERENCES `dvi_approved_hotspot_day_plans` (`route_key`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `dvi_hotspot_day_plan_uses` (
  `version_id` INTEGER NOT NULL,
  `plan_id` INTEGER NOT NULL,
  `route_id` INTEGER NOT NULL,
  `visit_date` CHAR(10) NOT NULL,
  `draft_id` INTEGER NOT NULL,
  `cache_hits` INTEGER NOT NULL DEFAULT 0,
  `avoided_cost_usd` DECIMAL(12, 6) NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`version_id`, `plan_id`, `route_id`, `visit_date`),
  CONSTRAINT `fk_hotspot_template_use` FOREIGN KEY (`version_id`) REFERENCES `dvi_hotspot_day_plan_versions` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
