CREATE TABLE IF NOT EXISTS `dvi_itinerary_vsr_quote_sequence` (
    `quote_month` CHAR(6) NOT NULL,
    `last_sequence` SMALLINT UNSIGNED NOT NULL,
    PRIMARY KEY (`quote_month`)
) ENGINE=InnoDB
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
