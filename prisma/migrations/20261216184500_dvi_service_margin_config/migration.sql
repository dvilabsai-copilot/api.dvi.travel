-- Additive only: existing settings and quotations are unchanged.
ALTER TABLE `dvi_global_settings` ADD COLUMN `dvi_service_margin_config` JSON NULL;
