import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { buildTransportTripTypeWriteData } from '../src/modules/itineraries/transport-trip-type';

const url = process.env.DVI_TRIPTYPE_TEST_DATABASE_URL;
const enabled = Boolean(url && process.env.DVI_TRIPTYPE_ALLOW_TEST_WRITE === 'YES');

// This test is opt-in: its transaction rolls back and it REFUSES non-test DB names.
test('real MySQL Prisma Trip Type roundtrip, legacy update, and default', { skip: !enabled }, async () => {
  const parsed = new URL(url!);
  const dbName = decodeURIComponent(parsed.pathname.slice(1));
  assert.match(dbName, /(?:^|_)(?:test|ci)(?:_|$)/i, 'Refusing a database not explicitly named test/ci');
  assert.equal(parsed.protocol, 'mysql:');
  const client = new PrismaClient({ datasources: { db: { url } } });
  class Rollback extends Error {}
  try {
    await assert.rejects(client.$transaction(async (tx) => {
      const required = { hotel_facilities: '[]', preferred_hotel_category: '[]' };
      const plan = await tx.dvi_itinerary_plan_details.create({ data: { ...required, transport_trip_type: 'local' } });
      const where = { itinerary_plan_ID: plan.itinerary_plan_ID };
      assert.equal((await tx.dvi_itinerary_plan_details.findUniqueOrThrow({ where })).transport_trip_type, 'local');
      await tx.dvi_itinerary_plan_details.update({ where, data: buildTransportTripTypeWriteData('transfer') });
      assert.equal((await tx.dvi_itinerary_plan_details.findUniqueOrThrow({ where })).transport_trip_type, 'transfer');
      await tx.dvi_itinerary_plan_details.update({ where, data: { ...buildTransportTripTypeWriteData(undefined), special_instructions: 'legacy edit' } });
      assert.equal((await tx.dvi_itinerary_plan_details.findUniqueOrThrow({ where })).transport_trip_type, 'transfer');
      const legacyPlan = await tx.dvi_itinerary_plan_details.create({ data: required });
      assert.equal(legacyPlan.transport_trip_type, 'outstation');
      throw new Rollback('Expected transaction rollback');
    }), Rollback);
  } finally { await client.$disconnect(); }
});
