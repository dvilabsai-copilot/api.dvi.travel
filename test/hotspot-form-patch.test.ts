import assert from 'node:assert/strict';
import test from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { HotspotFormPatchDto } from '../src/modules/hotspots/dto/hotspot-update.dto';
import { HotspotsService } from '../src/modules/hotspots/hotspots.service';

function fixture() {
  const parent = { hotspot_address: null, hotspot_description: 'Original', hotspot_priority: 8 };
  const original = { hotspot_timing_ID: 27, hotspot_ID: 9, hotspot_timing_day: 6, hotspot_open_all_time: 1 };
  const timings = [{ hotspot_timing_ID: 26, hotspot_ID: 9, hotspot_timing_day: 0 }, original];
  let nextTimingId = 30;
  const tx = {
    $queryRaw: async () => [{ hotspot_ID: 9 }],
    dvi_hotspot_place: {
      update: async ({ where, data }: { where: { hotspot_ID: number }; data: object }) => {
        assert.equal(where.hotspot_ID, 9);
        Object.assign(parent, data);
      },
    },
    dvi_hotspot_timing: {
      deleteMany: async ({ where }: { where: { hotspot_ID: number; hotspot_timing_day: number } }) => {
        assert.equal(where.hotspot_ID, 9);
        const leftovers = timings.filter(row => row.hotspot_timing_day !== where.hotspot_timing_day);
        timings.splice(0, timings.length, ...leftovers);
      },
      create: async ({ data }: { data: typeof original }) => {
        timings.push({ ...data, hotspot_timing_ID: nextTimingId++ });
      },
    },
    // No gallery or parking delegates. Those tables must stay out of a selective edit.
  };
  let transactions = 0;
  const service = new HotspotsService({ $transaction: async (fn: (client: typeof tx) => unknown) => {
    transactions++;
    return fn(tx);
  } } as never);
  return { service, parent, timings, original, transactions: () => transactions };
}

test('a partial edit replaces only the selected weekday and preserves the rest of the record', async () => {
  const { service, parent, timings, original } = fixture();
  const { id } = await service.patchForm(9, {
    hotspot_description: 'Reviewed description',
    openingHours: {
      monday: { is24Hours: false, closed24Hours: false, timeSlots: [
        { start: '9:00 AM', end: '12:00' }, { start: '16:00', end: '20:00' },
      ] },
    },
  });
  assert.equal(id, 9);
  assert.deepEqual(parent, { hotspot_address: null, hotspot_description: 'Reviewed description', hotspot_priority: 8 });
  assert.equal(timings[0], original);
  assert.equal(timings.length, 3);
  assert.deepEqual(timings.slice(1).map(row => row.hotspot_timing_day), [0, 0]);
  assert.deepEqual(timings.slice(1).map(row =>
    (row as typeof row & { hotspot_start_time: Date }).hotspot_start_time.toISOString().slice(11, 16)), ['09:00', '16:00']);
});

test('master-only edits leave timings byte-for-byte intact and an explicit empty day clears only that day', async () => {
  const { service, timings, original } = fixture();
  const snapshot = [...timings];
  await service.patchForm(9, { hotspot_description: 'A new description' });
  assert.deepEqual(timings, snapshot);
  await service.patchForm(9, { openingHours: {
    monday: { is24Hours: false, closed24Hours: false, timeSlots: [] },
  } });
  assert.deepEqual(timings, [original]);
});

test('invalid selected hours fail before starting writes', async () => {
  const { service, transactions } = fixture();
  for (const openingHours of [
    { Monday: { is24Hours: false, closed24Hours: true, timeSlots: [] } },
    { monday: { is24Hours: true, closed24Hours: true, timeSlots: [] } },
    { monday: { is24Hours: false, closed24Hours: false, timeSlots: [{ start: '08:00', end: '' }] } },
  ]) {
    await assert.rejects(service.patchForm(9, { hotspot_description: 'Discard', openingHours }), { status: 400 });
  }
  assert.equal(transactions(), 0);
});

test('the patch DTO strips identity, system fields and gallery replacement', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const payload = await pipe.transform({
    hotspot_description: 'Reviewed description', id: 40, status: 0, deleted: 1, gallery: [],
  }, { type: 'body', metatype: HotspotFormPatchDto });
  assert.deepEqual(Object.fromEntries(Object.entries(payload).filter(([,v]) => v !== undefined)),
    { hotspot_description: 'Reviewed description' });
});
