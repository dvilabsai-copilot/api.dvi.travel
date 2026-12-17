-- Existing visits have no recorded decision. Keep their values NULL.
ALTER TABLE `dvi_itinerary_route_hotspot_details`
  ADD COLUMN `selection_reason` TEXT NULL,
  ADD COLUMN `selection_source` VARCHAR(64) NULL,
  ADD COLUMN `selection_evidence` LONGTEXT NULL,
  ADD COLUMN `selection_run_id` INT NULL,
  ADD COLUMN `optimizer_version` VARCHAR(64) NULL,
  ADD COLUMN `selection_score` DOUBLE NULL,
  ADD COLUMN `selection_locked` TINYINT(1) NULL;
