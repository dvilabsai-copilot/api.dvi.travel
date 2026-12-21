import assert from 'node:assert/strict';
import test from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { HotspotFormPatchDto } from '../src/modules/hotspots/dto/hotspot-update.dto';
import { HotspotCreateDto } from '../src/modules/hotspots/dto/hotspot-create.dto';
import { HotspotsService } from '../src/modules/hotspots/hotspots.service';
import { HotspotsController } from '../src/modules/hotspots/hotspots.controller';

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

test('disclaimer updates and clearing preserve unrelated master and child data', async () => {
  const { service, parent, timings } = fixture();
  const snapshot = [...timings];
  const original = { ...parent };
  await service.patchForm(9, { hotspot_disclaimer: '  Remove footwear  ' });
  assert.deepEqual(parent, { ...original, hotspot_disclaimer: 'Remove footwear' });
  await service.patchForm(9, { hotspot_address: 'New address' });
  assert.deepEqual(parent, { ...original, hotspot_address: 'New address', hotspot_disclaimer: 'Remove footwear' });
  await service.patchForm(9, { hotspot_disclaimer: '   ' });
  assert.deepEqual(parent, { ...original, hotspot_address: 'New address', hotspot_disclaimer: null });
  assert.deepEqual(timings, snapshot);
});

test('create and patch DTOs accept text and null and reject invalid disclaimers', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  for (const metatype of [HotspotCreateDto, HotspotFormPatchDto]) {
    for (const hotspot_disclaimer of ['Dress code applies', null]) {
      const result = await pipe.transform({ hotspot_name: 'Temple', hotspot_disclaimer }, { type: 'body', metatype });
      assert.equal(result.hotspot_disclaimer, hotspot_disclaimer);
    }
    for (const hotspot_disclaimer of [42, 'x'.repeat(2001)]) {
      await assert.rejects(pipe.transform({ hotspot_name: 'Temple', hotspot_disclaimer }, { type: 'body', metatype }), { status: 400 });
    }
  }
});

test('only admin can submit disclaimer changes through either master form endpoint', async () => {
  const writes: unknown[] = [];
  const controller = new HotspotsController({
    saveForm: (payload: unknown) => { writes.push(payload); return Promise.resolve({ id: 9 }); },
    patchForm: (_id: number, payload: unknown) => { writes.push(payload); return Promise.resolve({ id: 9 }); },
  } as never, { requireAccess: async () => 42 } as never);
  const admin = { user: { userId: 42, roleID: 1 } };
  const other = { user: { userId: 8, roleID: 8 } };
  assert.throws(() => controller.saveForm({ hotspot_name: 'Temple', hotspot_disclaimer: 'Note' }, other), { status: 403 });
  await assert.rejects(controller.patchForm(9, other, { hotspot_disclaimer: null }), { status: 403 });
  assert.equal(writes.length, 0);
  await controller.saveForm({ hotspot_name: 'Temple', hotspot_disclaimer: 'Note' }, admin);
  await controller.patchForm(9, admin, { hotspot_disclaimer: null });
  await controller.patchForm(9, other, { hotspot_description: 'Permitted edit' });
  assert.equal(writes.length, 3);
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
