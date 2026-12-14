import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateSync } from 'class-validator';
import { CreatePlanDto } from '../src/modules/itineraries/dto/create-itinerary.dto';
import {
  TRANSPORT_TRIP_TYPES,
  buildTransportTripTypeWriteData,
  readTransportTripType,
} from '../src/modules/itineraries/transport-trip-type';

test('every supported Trip Type is accepted, saved and rehydrated', () => {
  for (const mode of TRANSPORT_TRIP_TYPES) {
    const dto = new CreatePlanDto();
    dto.transport_trip_type = mode;
    const validation = validateSync(dto).filter((issue) => issue.property === 'transport_trip_type');
    assert.deepEqual(validation, [], mode);
    assert.deepEqual(buildTransportTripTypeWriteData(mode), { transport_trip_type: mode });
    assert.equal(readTransportTripType(mode), mode);
  }
});

test('old client updates leave stored Trip Type unchanged', () => {
  assert.deepEqual(buildTransportTripTypeWriteData(undefined), {});
  assert.deepEqual(buildTransportTripTypeWriteData(null), {});
  const existing = { transport_trip_type: 'local', other_field: 2 };
  assert.equal({ ...existing, ...buildTransportTripTypeWriteData(undefined) }.transport_trip_type, 'local');
});

test('older plans default to Out Station on read', () => {
  assert.equal(readTransportTripType(undefined), 'outstation');
  assert.equal(readTransportTripType(null), 'outstation');
  assert.equal(readTransportTripType('bogus'), 'outstation');
});

test('unknown Trip Type rejected by DTO and write helper', () => {
  const dto = new CreatePlanDto();
  (dto as any).transport_trip_type = 'unsupported';
  assert.ok(validateSync(dto).some((issue) => issue.property === 'transport_trip_type'));
  assert.throws(() => buildTransportTripTypeWriteData('unsupported'));
});
