import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canOperationAccessApi } from '../../src/auth/operation-api-access';

test('Operation can use its transport and hotel pages', () => {
  assert.equal(canOperationAccessApi('GET', '/api/v1/vehicle-availability'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vehicle-availability/assign-vehicle'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/hotels/axisrooms'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotel-amenities'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/dvi/states'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/tbo-master/bulk/import'), true);
  assert.equal(canOperationAccessApi('GET', '/api/v1/itineraries/details/DVI123'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendors/12/pricebook/one-way'), true);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendor-bank-details/requests/9/approve'), true);
});

test('Operation cannot use unrelated administrative APIs', () => {
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/sync/all'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/itineraries/confirm-quotation'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/staff'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/hotels/future-admin-job'), false);
  assert.equal(canOperationAccessApi('POST', '/api/v1/vendors/12/future-admin-job'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/vendor-bank-details/me'), false);
  assert.equal(canOperationAccessApi('GET', '/api/v1/vehicle-availability/vendor-own-chart'), false);
});
