-- CreateTable
CREATE TABLE `dvi_elastic_ai_budget` (
    `family_plan_id` INTEGER NOT NULL,

    PRIMARY KEY (`family_plan_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `dvi_elastic_ai_usage` (
    `id` CHAR(36) NOT NULL,
    `family_plan_id` INTEGER NOT NULL,
    `plan_id` INTEGER NOT NULL,
    `operation` VARCHAR(12) NOT NULL,
    `request_hash` CHAR(64) NOT NULL,
    `group_hash` CHAR(64) NOT NULL,
    `model` VARCHAR(100) NOT NULL,
    `mode` VARCHAR(8) NOT NULL,
    `outcome` VARCHAR(24) NOT NULL,
    `provider_id` VARCHAR(128) NULL,
    `rate_version` VARCHAR(40) NOT NULL,
    `reserved_nano_usd` BIGINT NOT NULL,
    `known_nano_usd` BIGINT NULL,
    `latency_ms` INTEGER NULL,
    `input_tokens` INTEGER NULL,
    `read_tokens` INTEGER NULL,
    `write_tokens` INTEGER NULL,
    `output_tokens` INTEGER NULL,
    `adopted` BOOLEAN NOT NULL DEFAULT false,
    `local_reuses` INTEGER NOT NULL DEFAULT 0,
    `result` JSON NULL,
    `expires_at` DATETIME(3) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `uniq_elastic_provider_attempt`(`provider_id`),
    INDEX `idx_elastic_quote_ai_usage`(`family_plan_id`, `plan_id`, `created_at`),
    UNIQUE INDEX `uniq_elastic_ai_dispatch`(`family_plan_id`, `operation`, `request_hash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `dvi_elastic_ai_usage` ADD CONSTRAINT `dvi_elastic_ai_usage_family_plan_id_fkey` FOREIGN KEY (`family_plan_id`) REFERENCES `dvi_elastic_ai_budget`(`family_plan_id`) ON DELETE RESTRICT ON UPDATE CASCADE;
