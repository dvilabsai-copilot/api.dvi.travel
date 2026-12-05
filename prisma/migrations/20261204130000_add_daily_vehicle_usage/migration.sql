-- Additive migration; all existing itineraries keep their current active behavior.
ALTER TABLE `dvi_itinerary_route_details`
  ADD COLUMN `vehicle_usage` ENUM('ACTIVE', 'STANDBY') NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN `own_transport_confirmed` BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE `dvi_confirmed_itinerary_route_details`
  ADD COLUMN `vehicle_usage` ENUM('ACTIVE', 'STANDBY') NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN `own_transport_confirmed` BOOLEAN NOT NULL DEFAULT FALSE;
