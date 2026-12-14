-- Reviewed deployment migration only. Never executed by this publisher.
ALTER TABLE `dvi_itinerary_route_details` ADD COLUMN `via_selected_hotspot_ids` JSON NULL;
