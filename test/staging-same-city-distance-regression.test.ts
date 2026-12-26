import { test } from "node:test";
import assert from "node:assert/strict";
import { DistanceHelper } from "../src/modules/itineraries/engines/helpers/distance.helper";

test("same-city stored distance survives coordinate rounding", async () => {
  const helper = new DistanceHelper();

  helper.setGlobalSettings({});

  const tx = {
    dvi_stored_locations: {
      findFirst: async () => ({
        location_ID: 238316,
        status: 1,
        deleted: 0,
        distance: 10,
        duration: "24 mins",
        source_location_lattitude: 13.084301,
        source_location_longitude: 80.270462,
        destination_location_lattitude: 13.084301,
        destination_location_longitude: 80.270462,
      }),
    },
  } as any;

  const coords = { lat: 13.0843007, lon: 80.2704622 };

  const result = await helper.fromSourceAndDestination(
    tx, "Chennai", "Chennai", 1, coords, coords, true
  );

  assert.equal(result.distanceKm, 10);
  assert.equal(result.travelTime, "00:24:00");
});
