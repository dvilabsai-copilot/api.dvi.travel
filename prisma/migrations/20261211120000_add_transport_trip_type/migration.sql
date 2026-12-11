-- Reviewed migration only. DO NOT execute on any DB before approval.
-- Default makes existing plans and legacy clients compatible.
ALTER TABLE `dvi_itinerary_plan_details`
  ADD COLUMN `transport_trip_type` VARCHAR(20) NOT NULL DEFAULT 'outstation';
-- Manual rollback (not automatically executed):
-- ALTER TABLE `dvi_itinerary_plan_details` DROP COLUMN `transport_trip_type`;
