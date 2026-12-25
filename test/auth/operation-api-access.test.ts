import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canOperationAccessApi } from '../../src/auth/operation-api-access';
import { canQuickOnboardAgent, SystemRole } from '../../src/modules/auth/constants/system-role.constants';

test('Operation can onboard a partner but unrelated roles cannot', () => {
  assert.equal(canQuickOnboardAgent({ roleID: SystemRole.OPERATION }), true);
  assert.equal(canQuickOnboardAgent({ roleID: SystemRole.VENDOR }), false);
});

test('Operation can use its transport and hotel pages', () => {
  assert.equal(canOperationAccessApi('GET', '/api/v1/vehicle-availability'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vehicle-availability/assign-vehicle'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/hotels/axisrooms'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotel-amenities'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/dvi/states'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/tbo-master/bulk/import'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itineraries/details/DVI123'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotspots/form'), true);
  assert.equal(canOperationAccessApi('PATCH', '/api/v1/hotspots/7/form'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/activities/4/images/upload'), true);
  assert.equal(canOperationAccessApi('PATCH', '/api/v1/locations/3/via-routes/8'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/route-vehicle-restrictions/vehicle-options'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/route-vehicle-restrictions'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/agents/full'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/auth/partners/quick-onboard'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itineraries/hotel_details/DVI123/persisted'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itineraries/42/guides'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itinerary-dropdowns/locations'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itinerary-dropdowns/eligible-vehicle-types'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itineraries'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itineraries/?type=itineary_basic_info_with_optimized_route'), true);
  assert.equal(canOperationAccessApi('PUT', '/api/v1/itineraries/42'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itineraries/route-optimization/preview'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itinerary-via-routes/check-distance-limit'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itinerary-via-routes/form?source=Chennai'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itinerary-via-routes/optimize-preview'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendors/12/pricebook/one-way'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendor-bank-details/requests/9/approve'), true);
});

test('Operation cannot use unrelated administrative APIs', () => {
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/sync/all'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itineraries/confirm-quotation'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/staff'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/agents/full/wallet'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/future-admin-job'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendors/12/future-admin-job'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/vendor-bank-details/me'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/vehicle-availability/vendor-own-chart'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/activities/storefront/bookings'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/locations/future-admin-job'), false);
});


test('Operation can access Hotel GST metadata', () => {
  assert.equal(canOperationAccessApi('GET', '/api/v1/meta/gst/types'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/meta/gst/percentages'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/hotels/meta/gst/types'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/hotels/meta/gst/percentages'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/meta/gst/types'), false);
});

test('Operation can manage Cities through permitted endpoints', () => {
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/states?countryId=101'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/by-state/12'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/by-country?countryId=101'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/12'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/12/delete-usage'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/cities'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/cities/suggest'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/cities/check-duplicate'), true);
  assert.equal(canOperationAccessApi('PUT', '/api/v1/cities/12'), true);
  assert.equal(canOperationAccessApi('DELETE', '/api/v1/cities/12'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/cities/private-admin-report'), false);
  assert.equal(canOperationAccessApi('DELETE', '/api/v1/cities'), false);
});
