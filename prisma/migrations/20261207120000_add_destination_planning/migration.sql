CREATE TABLE `dvi_destination_intelligence_versions` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `destination` VARCHAR(120) NOT NULL,
  `version` INTEGER NOT NULL,
  `active_key` VARCHAR(120) NULL,
  `master_hash` CHAR(64) NOT NULL,
  `entries` JSON NOT NULL,
  `source_run_id` INTEGER NULL,
  `created_by` INTEGER NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `approved_by` INTEGER NULL,
  `approved_at` DATETIME(3) NULL,
  UNIQUE INDEX `uq_destination_intel_active` (`active_key`),
  UNIQUE INDEX `uq_destination_intel_version` (`destination`, `version`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `dvi_destination_planning_runs` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `kind` VARCHAR(16) NOT NULL,
  `scope` VARCHAR(120) NOT NULL,
  `context_hash` CHAR(64) NOT NULL,
  `actor_id` INTEGER NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `request` JSON NULL,
  `response` JSON NULL,
  `usage` JSON NULL,
  `snapshot` JSON NULL,
  `result` JSON NULL,
  INDEX `idx_destination_planning_lookup` (`kind`, `scope`, `context_hash`, `id`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
