import assert from 'node:assert/strict';
import test from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { HotspotAiEnrichmentService } from '../src/modules/hotspots/hotspot-ai-enrichment.service';
import { HotspotOsmService } from '../src/modules/hotspots/hotspot-osm.service';
import { HotspotsService } from '../src/modules/hotspots/hotspots.service';
import { HotspotAiPreviewDto } from '../src/modules/hotspots/dto/hotspot-ai-preview.dto';

const operator = 'https://venue.example/visit';
const secondOperator = 'https://tourism.example/museum';
const admin = { userId: 42, roleID: 1 };
const input = { name: 'Palace Museum', cityHint: 'Mysore' };
const options = { hotspotTypes: ['museum'], locations: ['Mysore', 'Kochi'] };
const usage = { inputTokens: 50, outputTokens: 15, totalTokens: 65, webSearchCalls: 1 };
const venue = {
  name: input.name, city: 'Mysuru', identityUrl: operator,
  address: 'Palace Road, Mysuru', addressUrl: operator,
  description: 'Visit the museum in the city palace.',
  type: 'Museum', duration: '01:30', latitude: 12.3, longitude: 76.6, coordinatesUrl: operator,
  rating: 4.3, ratingScale: 5, ratingUrl: secondOperator,
  hours: [
    { day: 'monday', status: 'slots', officialUrls: [operator],
      slots: [{ start: '09:00', end: '12:00' }, { start: '16:00', end: '20:00' }] },
    { day: 'tuesday', status: 'closed', officialUrls: [operator], slots: [] },
    { day: 'sunday', status: 'all_day', officialUrls: [operator], slots: [] },
  ],
};

test('validates trimmed input without coercing non-string request fields', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, transformOptions: { enableImplicitConversion: true } });
  const transform = (body: object) => pipe.transform(body, { type: 'body', metatype: HotspotAiPreviewDto });
  const result = await transform({ name: ' Palace Museum ', cityHint: ' Mysore ', priority: 1 });
  assert.equal(result.name, input.name);
  assert.equal(result.cityHint, input.cityHint);
  assert.equal(result.priority, undefined);
  for (const invalid of [{ name: '!!' }, { name: 123 }, { name: input.name, candidateId: 'wrong' }]) {
    await assert.rejects(transform(invalid), { status: 400 });
  }
});

function fixture(venues: unknown[] = [venue], existing: object[] = [], osm = new HotspotOsmService()) {
  const calls = { searches: 0, reads: 0 };
  const provider = {
    model: 'mock',
    search: async () => {
      calls.searches++;
      return { data: { venues }, sources: [{ url: operator, title: 'Operator' }, { url: secondOperator }], usage };
    },
  };
  // Preview has no database mutation methods available in the fixture.
  const prisma = {
    dvi_hotspot_place: {
      findFirst: async ({ where }: { where: { hotspot_ID: number; deleted: number } }) =>
        (existing as Array<{ hotspot_ID: number; deleted?: number }>).find(row =>
          row.hotspot_ID === where.hotspot_ID && (row.deleted ?? 0) === where.deleted),
      findMany: async ({ where }: { where: { status: number; deleted: number; hotspot_ID?: { not: number } } }) => {
        assert.equal(where.status, 1);
        assert.equal(where.deleted, 0);
        calls.reads++;
        return (existing as Array<{ hotspot_ID: number }>).filter(row => row.hotspot_ID !== where.hotspot_ID?.not);
      },
    },
    dvi_role_access: {
      findMany: async ({ where }: { where: { role_ID: number; OR: object[] } }) => {
        return (where.role_ID === 30 && 'write_access' in where.OR[0]) ||
          (where.role_ID === 32 && 'modify_access' in where.OR[0]) ? [{ page_menu_id: 13 }] : [];
      },
    },
    dvi_pagemenu: {
      findMany: async ({ where }: { where: { page_menu_id: { in: number[] } } }) =>
        where.page_menu_id.in.includes(13) ? [{ page_name: 'newhotspot.php', page_title: 'New Hotspot' }] : [],
    },
  };
  const service = new HotspotAiEnrichmentService(prisma as never, { formOptions: async () => options } as never, provider, osm);
  return { service, calls, provider };
}

test('previews exact sourced data, preserving split windows and distinct closure/24-hour flags', async () => {
  const { service } = fixture();
  const result = await service.preview(admin, input);
  assert.equal(result.status, 'partial');
  assert.equal(result.venue?.source.title, 'Operator');
  assert.equal(result.suggestions.type, 'museum');
  assert.deepEqual(result.suggestions.locations, ['Mysore']);
  assert.equal(result.suggestions.latitude, '12.3');
  assert.equal(result.suggestions.rating, 4.3);
  assert.deepEqual(result.suggestions.openingHours?.monday?.timeSlots, venue.hours[0].slots);
  assert.equal(result.suggestions.openingHours?.tuesday?.closed24Hours, true);
  assert.equal(result.suggestions.openingHours?.sunday?.is24Hours, true);
  assert.equal(result.suggestions.openingHours?.friday, undefined);
  assert.equal(result.fieldEvidence.find(x => x.field === 'duration')?.status, 'suggested');
  assert.equal(result.fieldEvidence.find(x => x.field === 'openingHours.friday')?.status, 'unknown');
  assert.deepEqual(result.usage, usage);
});

test('suggests a disclaimer with evidence only when the returned source supports safe text', async () => {
  const disclaimer = 'Remove footwear before entering the inner courtyard.';
  const sourced = await fixture([{ ...venue, disclaimer: ` ${disclaimer} `, disclaimerUrl: operator }])
    .service.preview(admin, input);
  assert.equal(sourced.suggestions.disclaimer, disclaimer);
  const evidence = sourced.fieldEvidence.find(item => item.field === 'disclaimer');
  assert.equal(evidence?.status, 'verified');
  assert.equal(evidence?.sources[0].url, operator);

  for (const fields of [
    { disclaimer, disclaimerUrl: 'https://unverified.example/visit' },
    { disclaimer: '<b>Dress code</b>', disclaimerUrl: operator },
    { disclaimer: 'x'.repeat(501), disclaimerUrl: operator },
  ]) {
    const result = await fixture([{ ...venue, ...fields }]).service.preview(admin, input);
    assert.equal(result.suggestions.disclaimer, undefined);
    assert.equal(result.fieldEvidence.some(item => item.field === 'disclaimer'), false);
  }
});

test('detects an existing normalized name and city before any provider call', async () => {
  const { service, calls } = fixture([], [
    { hotspot_ID: 101, hotspot_name: 'PAlace–Museum ', hotspot_location: 'Mysore, Railway Station|Mysore' },
  ]);
  const result = await service.preview(admin, input);
  assert.equal(result.status, 'duplicate');
  assert.equal(result.duplicates[0].id, 101);
  assert.equal(result.usage, null);
  assert.equal(calls.searches, 0);
});

test('edit preview excludes only its own row even when create and edit share the provider cache', async () => {
  const existing = [{ hotspot_ID: 101, hotspot_name: input.name, hotspot_location: 'Mysore' }];
  const { service, calls } = fixture([venue], existing);
  const edit = await service.preview(admin, input, 101);
  assert.equal(edit.venue?.name, input.name);
  assert.equal(edit.duplicates.length, 0);
  assert.equal(calls.searches, 1);
  assert.equal((await service.preview(admin, input)).status, 'duplicate');
  existing.push({ ...existing[0], hotspot_ID: 102 });
  const duplicate = await service.preview(admin, input, 101);
  assert.deepEqual(duplicate.duplicates, [{ id: 102, name: input.name }]);
  assert.equal(calls.searches, 1);
});

test('edit checks the target and requires modify access for configurable Staff roles', async () => {
  const { service, calls } = fixture([venue], [
    { hotspot_ID: 101, hotspot_name: input.name, hotspot_location: 'Mysore' },
    { hotspot_ID: 102, deleted: 1 },
  ]);
  const staff = { userId: 11, roleID: 3, staffId: 11, permissionRoleId: 30 };
  await assert.rejects(service.preview(staff, input, 101), { status: 403 });
  await assert.rejects(service.preview(admin, input, 102), { status: 404 });
  assert.equal(calls.searches, 0);
  assert.equal((await service.preview({ ...staff, permissionRoleId: 32 }, input, 101)).venue?.name, input.name);
});

test('rejects same-name venues in a different city and only accepts a returned candidate ID', async () => {
  const { service, calls } = fixture([venue, { ...venue, city: 'Kochi', identityUrl: secondOperator }], [
    { hotspot_ID: 101, hotspot_name: input.name, hotspot_location: 'Kochi', hotspot_latitude: '9.9', hotspot_longitude: '76.2' },
  ]);
  const result = await service.preview(admin, input);
  assert.equal(result.venue?.city, 'Mysuru');
  assert.equal(result.duplicates.length, 0);
  const anotherCity = await service.preview(admin, { ...input, cityHint: 'Chennai' });
  assert.equal(anotherCity.status, 'not_found');
  const ambiguous = await service.preview(admin, { name: input.name });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(ambiguous.suggestions, {});
  const forged = await service.preview(admin, { name: input.name, candidateId: '0'.repeat(24) });
  assert.equal(forged.status, 'ambiguous');
  const city = await service.preview(admin, { name: input.name, candidateId: ambiguous.candidates[0].id });
  assert.equal(city.venue?.city, 'Mysuru');
  assert.equal(city.cached, true);
  assert.equal(calls.searches, 3);
});

test('finds a same-name record near confirmed coordinates when its DVi route labels differ', async () => {
  const { service, calls } = fixture([venue], [
    { hotspot_ID: 17, hotspot_name: input.name, hotspot_location: 'Palace pickup', hotspot_latitude: '12.3001', hotspot_longitude: '76.6001' },
  ]);
  const result = await service.preview(admin, input);
  assert.equal(result.status, 'duplicate');
  assert.equal(result.duplicates[0].id, 17);
  assert.equal(calls.searches, 1);
});

test('drops unsourced values, bad coordinates/times, unknown keys, date exceptions and conflicts', async t => {
  t.mock.method(HotspotOsmService.prototype, 'lookup', async () => undefined);
  const { service } = fixture([{
    ...venue, priority: 9, adultCost: 0, parkingCharges: {}, toLocations: ['Hidden route'],
    hotspot_allow_reverse_auto_route: 1, city_boundaries: 'boundary', status: 1, deleted: 0, createdby: 1,
    ratingUrl: 'https://fabricated.example', description: '<script>alert(1)</script>',
    type: 'new type', latitude: 100, longitude: 190, duration: '25:00', dateSpecificHours: true,
    hours: [
      { ...venue.hours[0], slots: [{ start: '07:60', end: '09:00' }] },
      { day: 'wednesday', status: 'slots', officialUrls: [operator], slots: [{ start: '20:00', end: '01:00' }] },
      { day: 'friday', status: 'conflicting', officialUrls: [operator, secondOperator], slots: [] },
      { day: 'badday', status: 'all_day', officialUrls: [operator], slots: [] },
      { day: 'saturday', status: 'closed', officialUrls: ['https://fabricated.example'], slots: [] },
    ],
  }]);
  const result = await service.preview(admin, input);
  assert.deepEqual(result.suggestions, { name: input.name, address: venue.address, locations: ['Mysore'] });
  assert.equal(result.fieldEvidence.find(x => x.field === 'openingHours.friday')?.status, 'conflicting');
  assert.equal(result.fieldEvidence.find(x => x.field === 'openingHours.friday')?.sources.length, 2);
  assert.ok(result.warnings.some(x => x.includes('crossed midnight')));
  assert.ok(result.warnings.some(x => x.includes('holiday')));
});

test('only a selected add venue without sourced coordinates uses OSM, without changing the shared edit cache', async t => {
  const osm = new HotspotOsmService();
  const lookup = t.mock.method(osm, 'lookup', async () => ({
    latitude: '12.31', longitude: '76.61', sources: [{ title: 'OpenStreetMap', url: operator, retrievedAt: 'now' }],
  }));
  const { service } = fixture([{ ...venue, latitude: null, longitude: null }], [{ hotspot_ID: 95 }], osm);
  const search = { name: input.name };
  const ambiguous = await service.preview(admin, search);
  assert.equal(ambiguous.status, 'ambiguous');
  await fixture([venue], [], osm).service.preview(admin, input);
  assert.equal(lookup.mock.callCount(), 0);
  const selection = { ...search, candidateId: ambiguous.candidates[0].id };
  const add = await service.preview(admin, selection);
  assert.equal(add.suggestions.latitude, '12.31');
  assert.equal(add.suggestions.longitude, '76.61');
  assert.equal(add.suggestions.duration, '01:30');
  for (const field of ['latitude', 'longitude']) {
    const evidence = add.fieldEvidence.find(e => e.field === field);
    assert.equal(evidence?.status, 'suggested');
    assert.equal(evidence?.sources[0].title, 'OpenStreetMap');
  }
  const edit = await service.preview(admin, selection, 95);
  assert.equal(edit.cached, true);
  assert.equal(edit.suggestions.latitude, undefined);
  assert.equal(lookup.mock.callCount(), 1);
});

test('OSM coordinates participate in nearby duplicate checks before offering suggestions', async t => {
  const osm = new HotspotOsmService();
  t.mock.method(osm, 'lookup', async () => ({ latitude: '12.3', longitude: '76.6', sources: [] }));
  const { service } = fixture([{ ...venue, coordinatesUrl: null }], [
    { hotspot_ID: 57, hotspot_name: venue.name, hotspot_location: 'Old route',
      hotspot_latitude: '12.3001', hotspot_longitude: '76.6001' },
  ], osm);
  const result = await service.preview(admin, input);
  assert.equal(result.status, 'duplicate');
  assert.deepEqual(result.suggestions, {});
  assert.equal(result.duplicates[0].id, 57);
});

test('coalesces concurrent identical searches and rechecks for duplicates on a cache hit', async () => {
  const existing: object[] = [];
  const { service, calls } = fixture([venue], existing);
  const [one, two] = await Promise.all([service.preview(admin, input), service.preview(admin, input)]);
  assert.equal(calls.searches, 1);
  assert.notEqual(one.requestId, two.requestId);
  assert.equal([one, two].filter(r => r.usage).length, 1);
  const repeat = await service.preview(admin, input);
  assert.equal(repeat.cached, true);
  assert.equal(repeat.usage, null);
  existing.push({ hotspot_ID: 43, hotspot_name: input.name, hotspot_location: 'Mysore' });
  assert.equal((await service.preview(admin, input)).status, 'duplicate');
  assert.equal(calls.searches, 1);
});

test('manual entry remains possible when the provider fails', async () => {
  const { service, provider } = fixture();
  provider.search = async () => { throw new Error('provider failure'); };
  const result = await service.preview(admin, input);
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.suggestions, {});
  assert.match(result.warnings[0], /continue entering.*manually/);
});

test('requires hotspot creation permission and throttles previews by authenticated user', async () => {
  const { service, calls } = fixture();
  for (const user of [undefined, { userId: 9, roleID: 4 }, { userId: 8, roleID: 3, staffId: 8, permissionRoleId: 31 }]) {
    await assert.rejects(service.preview(user, input), { status: 403 });
  }
  assert.equal(calls.reads, 0);
  for (const user of [
    { userId: 8, roleID: 8 }, { userId: 10, roleID: 3, permissionRoleId: 3, staffId: 10 },
    { userId: 11, roleID: 3, permissionRoleId: 30, staffId: 11 }, { userId: 12, roleID: 6 },
    { userId: 13, roleID: -11 },
  ]) {
    assert.equal((await service.preview(user, input)).status, 'partial');
  }
  for (let i = 0; i < 12; i++) await service.preview(admin, input);
  await assert.rejects(service.preview(admin, input), { status: 429 });
  assert.equal(calls.searches, 1);
});

test('only the existing Save creates a parent and the reviewed day-indexed child rows', async () => {
  const { service } = fixture();
  const preview = await service.preview(admin, input);
  const parents: Record<string, unknown>[] = [];
  const timing: Record<string, unknown>[] = [];
  const tx = {
    dvi_hotspot_place: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const parent = { hotspot_ID: 27, ...data };
        parents.push(parent);
        return parent;
      },
      findUnique: async () => parents[0],
    },
    dvi_hotspot_timing: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { hotspot_timing_ID: timing.length + 1, ...data };
        timing.push(row);
        return row;
      },
      findMany: async () => timing,
    },
    dvi_hotspot_gallery_details: { findMany: async () => [] },
    dvi_hotspot_vehicle_parking_charges: { findMany: async () => [] },
  };
  const master = new HotspotsService({ ...tx, $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) } as never);
  master.formOptions = async () => ({ ...options, toLocations: options.locations, vehicleTypes: [] });
  const operatingHours = Object.fromEntries(Object.entries(preview.suggestions.openingHours ?? {}).map(([day, def]) => [
    day, { open24hrs: def.is24Hours, closed24hrs: def.closed24Hours, slots: def.timeSlots },
  ]));
  const { id } = await master.saveForm({
    hotspot_name: input.name, hotspot_location_list: ['Mysore'], hotspot_priority: 7, operatingHours,
  } as never, admin.userId);
  assert.equal(id, 27);
  assert.equal(parents.length, 1);
  assert.equal(parents[0].createdby, 42);
  assert.equal(parents[0].hotspot_priority, 7);
  assert.deepEqual(timing.map(row => [row.hotspot_timing_day, row.hotspot_closed, row.hotspot_open_all_time]), [
    [0, 0, 0], [0, 0, 0], [1, 1, 0], [6, 0, 1],
  ]);
  const { payload } = await master.getForm(id);
  assert.deepEqual(payload.operatingHours.monday.slots.map(({ start, end }) => ({ start, end })), venue.hours[0].slots);
  assert.equal(payload.operatingHours.sunday.open24hrs, true);
  assert.equal(payload.operatingHours.friday, undefined);
});
