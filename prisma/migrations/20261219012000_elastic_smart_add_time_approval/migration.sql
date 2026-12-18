-- CreateTable
CREATE TABLE `dvi_elastic_time_approval` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `plan_id` INTEGER NOT NULL,
    `route_id` INTEGER NOT NULL,
    `application_id` INTEGER NOT NULL,
    `travel_date` DATE NOT NULL,
    `actor_id` INTEGER NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `prior_start` INTEGER NOT NULL,
    `approved_start` INTEGER NOT NULL,
    `prior_cutoff` INTEGER NOT NULL,
    `approved_cutoff` INTEGER NOT NULL,
    `actual_arrival` INTEGER NOT NULL,
    `status` VARCHAR(12) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_elastic_time_approval`(`plan_id`, `route_id`, `status`),
    UNIQUE INDEX `uniq_elastic_approved_route`(`application_id`, `route_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
