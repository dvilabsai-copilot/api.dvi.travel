CREATE TABLE `dvi_online_hotel_checkout` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `agent_id` INTEGER NOT NULL,
  `intent_hash` CHAR(64) NOT NULL,
  `state` VARCHAR(24) NOT NULL,
  `plan_id` INTEGER NULL,
  `quote_id` VARCHAR(100) NULL,
  `stay_payload` JSON NOT NULL,
  `confirmed_plan_id` INTEGER NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL,
  UNIQUE INDEX `dvi_online_hotel_checkout_plan_id_key` (`plan_id`),
  UNIQUE INDEX `dvi_online_hotel_checkout_agent_id_intent_hash_key` (`agent_id`, `intent_hash`),
  PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
