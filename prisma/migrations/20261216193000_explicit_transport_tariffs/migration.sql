-- REVIEW ONLY: this script does not execute migrations.
ALTER TABLE `dvi_itinerary_plan_details`
  ADD COLUMN `transport_local_package_hours` INT NULL,
  ADD COLUMN `transport_local_package_km` INT NULL;

CREATE TABLE `dvi_vehicle_one_way_tariff` (
  `one_way_tariff_id` INT NOT NULL AUTO_INCREMENT,
  `vendor_id` INT NOT NULL,
  `vendor_branch_id` INT NOT NULL,
  `vendor_vehicle_type_id` INT NOT NULL,
  `pickup_city_id` INT NOT NULL,
  `drop_city_id` INT NOT NULL,
  `valid_from` DATE NOT NULL,
  `valid_to` DATE NOT NULL,
  `fixed_fare` DECIMAL(12,2) NOT NULL,
  `status` TINYINT NOT NULL DEFAULT 1,
  `deleted` TINYINT NOT NULL DEFAULT 0,
  `createdon` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),
  `updatedon` DATETIME(0) NULL,
  PRIMARY KEY (`one_way_tariff_id`),
  INDEX `idx_one_way_tariff_scope` (`vendor_id`, `vendor_branch_id`, `vendor_vehicle_type_id`, `pickup_city_id`, `drop_city_id`, `status`, `deleted`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
