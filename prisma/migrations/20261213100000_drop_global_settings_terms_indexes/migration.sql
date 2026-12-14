-- Large updates to these prefix-indexed text columns can exceed the InnoDB undo record limit.
ALTER TABLE `dvi_global_settings`
  DROP INDEX `idx_cnf_global_settings_hotel_terms_condition`,
  DROP INDEX `idx_cnf_global_settings_vehicle_terms_condition`,
  DROP INDEX `idx_cnf_global_settings_hotel_voucher_terms_condition`,
  DROP INDEX `idx_cnf_global_settings_vehicle_voucher_terms_condition`,
  ALGORITHM=INPLACE,
  LOCK=NONE;
