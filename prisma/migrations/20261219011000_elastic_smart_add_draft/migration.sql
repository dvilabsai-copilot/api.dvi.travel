-- CreateTable
CREATE TABLE `dvi_elastic_baseline` (
    `id` CHAR(36) NOT NULL,
    `plan_id` INTEGER NOT NULL,
    `stay_key` CHAR(64) NOT NULL,
    `saved_hash` CHAR(64) NOT NULL,
    `snapshot` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `uniq_elastic_baseline`(`plan_id`, `stay_key`, `saved_hash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `dvi_elastic_draft` (
    `id` CHAR(36) NOT NULL,
    `baseline_id` CHAR(36) NOT NULL,
    `actor_id` INTEGER NOT NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `state` JSON NOT NULL,
    `saved_hash` CHAR(64) NOT NULL,
    `discarded_at` DATETIME(3) NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `idx_elastic_draft_owner`(`baseline_id`, `actor_id`, `discarded_at`, `expires_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `dvi_elastic_event` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `draft_id` CHAR(36) NOT NULL,
    `version` INTEGER NOT NULL,
    `mutation_id` CHAR(36) NOT NULL,
    `request_hash` CHAR(64) NOT NULL,
    `actions` JSON NOT NULL,
    `response` JSON NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `uniq_elastic_event_version`(`draft_id`, `version`),
    UNIQUE INDEX `uniq_elastic_event_mutation`(`draft_id`, `mutation_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `dvi_elastic_draft` ADD CONSTRAINT `dvi_elastic_draft_baseline_id_fkey` FOREIGN KEY (`baseline_id`) REFERENCES `dvi_elastic_baseline`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `dvi_elastic_event` ADD CONSTRAINT `dvi_elastic_event_draft_id_fkey` FOREIGN KEY (`draft_id`) REFERENCES `dvi_elastic_draft`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
