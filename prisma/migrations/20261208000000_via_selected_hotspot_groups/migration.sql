-- Deployment-only schema change; no migration is executed by this publisher.
ALTER TABLE `dvi_itinerary_route_details` ADD COLUMN `via_selected_hotspot_groups` JSON NULL;
