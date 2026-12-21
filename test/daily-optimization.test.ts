import { evaluateManualFits, ManualAiFitService } from '../src/modules/itineraries/services/manual-ai-fit.service';
import { validateMappedFit, type ItineraryApprovalService } from '../src/modules/itineraries/services/itinerary-approval.service';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { PrismaService } from '../src/prisma.service';
import type { DailyOptimizationContextService } from '../src/modules/itineraries/services/daily-optimization-context';
import { dailyOptimizationAdvice, dailyOptimizationRequest } from '../src/modules/itineraries/services/daily-optimization-luna';
import { dailyRoadEligibility, illustrateManualDetour, optimizeDailyDraft, validateDailyDraft } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import { DailyOptimizationService } from '../src/modules/itineraries/services/daily-optimization.service';
import { adaptTemplate, resolveTemplateOrder, reusableProfileKey, SightseeingTemplatesService } from '../src/modules/itineraries/services/sightseeing-templates.service';
import { findAutomaticSequence, invalidateAutomaticSequence, saveAutomaticSequence } from '../src/modules/itineraries/services/itinerary-automatic-reuse';
import { appliedAdmissionIds, parseAdmissionConfirmation, withManualFitAdmission } from '../src/modules/itineraries/services/manual-fit-admission';
import { legacyChangeDay, legacyRequestSearch, searchLegacyDay } from '../src/modules/itineraries/services/elastic-legacy-day';
import { explainLegacyGroup } from '../src/modules/itineraries/services/elastic-detour';
import type { Candidate, DraftRoads, ReuseProfile, SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';

const candidate = (id: number, extra: Partial<Candidate> = {}): Candidate => ({
  id, name: `Attraction ${id}`, membership: ['source'], type: 'temple', priority: 1, rating: 4,
  duration: 40, windows: [{ start: 540, end: 1200 }], weeklyClosures: [], hours: 'master', sources: [], preference: null, ...extra,
});
const routePoint = (ref: string, i: number) => ({ ref, name: ref, point: { lat: 9.9 + i / 100, lon: 78.1 } });
test('a manual review uses the mapped distance and drive time and still rejects a missed cutoff', () => {
  const { day, roads } = fixture(undefined, { vias: [], lunch: false });
  const context = dailyRoadEligibility(day, roads);
  const original = validateDailyDraft(context, [{ id: 1, preference: null }]);
  const prior = JSON.stringify(roads);
  const legs = original.proposed!.stops.map(s => ({ minutes: s.roadMinutes, km: s.km, coordinates: [] }));
  legs[0] = { minutes: 2, km: 0.9, coordinates: [] };
  const checked = validateMappedFit(context, original, legs);
  assert.equal(checked.proposed!.stops[0].km, 0.9);
  assert.equal(checked.proposed!.stops[0].roadMinutes, 2);
  assert.equal(JSON.stringify(roads), prior);
  legs[0].minutes = 1500;
  assert.throws(() => validateMappedFit(context, original, legs), /does not fit/);
});

test('a confirmed entry pins the visit to that exact time and still respects roads, hours, and lunch', () => {
  const park = candidate(218, { hours: 'admission-unverified', type: 'park', priority: 5, duration: 180 });
  const { day, roads } = fixture([park], { vias: [], lunch: true });
  const slot = { date: day.date, startTime: '09:42', reference: ' QA-SLOT ' };
  const input = parseAdmissionConfirmation(slot)!;
  const confirmed = withManualFitAdmission(day, park.id, input);
  const fit = (scenario: SavedDay) => evaluateManualFits(dailyRoadEligibility(scenario, roads), [], park.id, [], [])[0];
  assert.equal(input.reference, 'QA-SLOT');
  assert.equal(fit(day).fits, false);
  assert.equal(fit(confirmed).fits, true);
  assert.deepEqual(fit(confirmed).validation.proposed?.stops.slice(0, 1).map(stop => [stop.start, stop.end]), [[582, 762]]);
  assert.equal(fit({ ...confirmed, start: 580 }).fits, false);
  assert.equal(fit(withManualFitAdmission(day, park.id, { ...input, start: 780 })).fits, false);
  assert.equal(fit(withManualFitAdmission(day, park.id, { ...input, start: 1021 })).fits, false);
  assert.throws(() => withManualFitAdmission(day, park.id, { ...input, date: '2026-12-15' }), /reservation date/);
  assert.throws(() => parseAdmissionConfirmation({ ...slot, reference: '  ' }), /reservation reference/);
  assert.throws(() => parseAdmissionConfirmation({ ...slot, startTime: '24:01' }), /entry time/);
});

test('saved admission requires an applied, matching visit and survives refresh only if it was not undone', async () => {
  const admission = { hotspotId: 218, routeId: 15, date: '2026-12-14', start: 582, reference: 'QA-SLOT' };
  const fixed = [{ ref: 'h218', id: 218, name: 'Park', start: 582, end: 762 }];
  const records = [{ id: 7, kind: 'apply', request: { admission } }];
  const db = { dvi_destination_planning_runs: { findMany: async () => records } } as unknown as PrismaService;
  assert.deepEqual(await appliedAdmissionIds(db, 'DVI-TEST', 23, 15, admission.date, fixed), new Set([218]));
  assert.deepEqual(await appliedAdmissionIds(db, 'DVI-TEST', 23, 15, admission.date, [{ ...fixed[0], start: 600 }]), new Set());
  assert.deepEqual(await appliedAdmissionIds(db, 'DVI-TEST', 23, 15, '2026-12-15', fixed), new Set());
  assert.deepEqual(await appliedAdmissionIds(db, 'DVI-TEST', 23, 16, admission.date, fixed), new Set());
  const undone = { dvi_destination_planning_runs: { findMany: async () =>
    [...records, { id: 8, kind: 'apply-rollback', request: { applicationId: 7 } }] } } as unknown as PrismaService;
  assert.deepEqual(await appliedAdmissionIds(undone, 'DVI-TEST', 23, 15, admission.date, fixed), new Set());
});
function fixture(candidates: Candidate[] = [candidate(1), candidate(2)], extra: Partial<SavedDay> = {}) {
  const vias = [routePoint('via1', 1)];
  const points = [routePoint('start', 0), ...vias, ...candidates.map((stop, i) => routePoint(`h${stop.id}`, i + 2)), routePoint('end', 6)];
  const day: SavedDay = { quoteId: 'DVI-TEST', routeId: 15, day: 2, savedDate: '2026-12-14', date: '2026-12-14',
    route: { from: 'Madurai', to: 'Rameswaram' }, start: 540, deadline: 1200, arrival: null,
    departureKind: null, departure: null, lunch: true, vehicle: 'active', sightseeingAllowed: true, points, vias,
    fixed: [], candidates, blockers: [], warnings: [], approved: [],
    saved: { stops: [{ ref: 'h2', name: 'Attraction 2', kind: 'visit', start: 590, end: 630 },
      { ref: 'via1', name: 'via1', kind: 'via', start: 715, end: 715 }], arrival: 1090,
      scheduledDriveMinutes: 315, recordedDriveMinutes: 536, recordedKm: 446.73,
      discrepancies: [{ start: 885, end: 1200, recordedDriveMinutes: 536 }] },
    ...extra,
  };
  const roads: DraftRoads = { refs: points.map(point => point.ref),
    matrix: points.map((_, i) => points.map((__, j) => i === j ? [0, 0] : [12 + j, 5 + j])) };
  return { day, roads };
}

test('early preview can retime several eligible legacy visits and leave out an unconfirmed admission', () => {
  const candidates = [1, 2, 3, 4].map(id => candidate(id, { duration: 30,
    hours: id === 4 ? 'admission-unverified' : 'master', windows: [{ start: 420, end: 1180 }] }));
  const fixed = [2, 3, 4].map((id, index) => ({ id, ref: 'h' + id, name: 'Attraction ' + id,
    start: 440 + index * 30, end: 470 + index * 30 }));
  const { day, roads } = fixture(candidates, { fixed, vias: [], lunch: false });
  day.saved.stops = fixed.map(stop => ({ ...stop, kind: 'fixed' }));
  roads.matrix[0] = roads.refs.map((ref, index) => !index ? [0, 0] : ref === 'h2' || ref === 'h3' ? [80, 5] : [10, 5]);
  const visits = [2, 3, 4].map(id => ({ id, rowId: 100 + id }));
  const context = dailyRoadEligibility(day, roads);
  const args = { context, visits, manual: [1], start: 420, cutoff: 1200, maxKm: 200,
    deadline: Date.now() + 4000, maxChecks: 1000, keepAll: false, accepts: () => true, inOrder: () => true };
  const result = searchLegacyDay(args);
  assert.deepEqual(result.best?.retime.map(row => row.id), [2, 3]);
  assert.deepEqual(result.best?.remove.map(row => row.id), [4]);
  assert.ok(result.best?.part.validation.proposed?.stops.some(stop => stop.id === 1));
  assert.equal(searchLegacyDay({ ...args, keepAll: true }).best, undefined);
  assert.equal(searchLegacyDay({ ...args, visits: visits.slice(1) }).best, undefined, 'an ineligible saved visit remains fixed');
  assert.equal(legacyChangeDay({ ...context, day: { ...day, candidates: candidates.map(venue => venue.id === 4
    ? { ...venue, bookedAdmission: true } : venue) } }, visits.slice(0, 2), visits.slice(2)), undefined);
  assert.equal(day.fixed.length, 3);
  assert.equal(day.saved.stops[0].kind, 'fixed');
});

test('legacy replacement tries the lowest-priority saved visit first', () => {
  const candidates = [candidate(1), candidate(2, { priority: 9 }), candidate(3, { priority: 1 })];
  const fixed = [3, 2].map((id, index) => ({ id, ref: 'h' + id, name: 'Attraction ' + id,
    start: 630 + index * 75, end: 670 + index * 75 }));
  const { day, roads } = fixture(candidates, { fixed, vias: [], lunch: false });
  day.saved.stops = fixed.map(stop => ({ ...stop, kind: 'fixed' }));
  const context = dailyRoadEligibility(day, roads);
  const solution = searchLegacyDay({ context, visits: fixed.map(({ id }) => ({ id, rowId: id + 100 })),
    manual: [1], start: day.start, cutoff: day.deadline, maxKm: 450, deadline: Date.now() + 3000,
    maxChecks: 1500, keepAll: false, inOrder: () => true,
    accepts: part => part.validation.proposed!.stops.filter(stop => stop.id !== null).length <= 2 });
  assert.deepEqual(solution.best?.remove.map(visit => visit.id), [2]);
  assert.ok(solution.best?.part.validation.proposed?.stops.some(stop => stop.id === 3));
});

test('legacy FIFO exhausts full requests at all allowed hours and declines to guess with missing evidence', () => {
  const timings = [{ start: 540, cutoff: 1200 }, { start: 480, cutoff: 1200 }];
  const calls: string[] = [];
  const result = legacyRequestSearch([10, 20, 30], timings, false, (manual, timing) => {
    calls.push(manual.join(',') + '@' + timing.start);
    return manual.length === 2 && timing.start === 540 ? { best: manual } : {};
  });
  assert.deepEqual(calls, ['10,20,30@540', '10,20,30@480', '20,30@540', '20,30@480']);
  assert.deepEqual(result.found, [[20, 30]]);
  assert.deepEqual(result.omitted, [10]);
  for (const mode of [{ missing: true }, { limited: true }, {}]) {
    const stop = legacyRequestSearch([10, 20], timings, !Object.keys(mode).length, manual => {
      assert.deepEqual(manual, [10, 20]);
      return mode;
    });
    assert.deepEqual(stop.omitted, []);
  }
});

test('a combined route can explain a missed latest start after the protected lunch break', () => {
  const paradesi = candidate(1, { name: 'Paradesi Synagogue', duration: 60, windows: [{ start: 600, end: 1080 }] });
  const photo = candidate(2, { name: 'Photo View Point', duration: 20, windows: [{ start: 480, end: 1020 }] });
  const { day, roads } = fixture([paradesi, photo], { start: 600, vias: [], lunch: true });
  day.points = day.points.map(point => point.ref === 'h1' ? { ...point, name: paradesi.name } :
    point.ref === 'h2' ? { ...point, name: photo.name } : point);
  day.saved.stops = [];
  roads.matrix[roads.refs.indexOf('start')][roads.refs.indexOf('h1')] = [5, 3.6];
  roads.matrix[roads.refs.indexOf('start')][roads.refs.indexOf('h2')] = [145, 125.7];
  roads.matrix[roads.refs.indexOf('h1')][roads.refs.indexOf('h2')] = [150, 129.2];
  const result = explainLegacyGroup(dailyRoadEligibility(day, roads), [1, 2], id => {
    const venue = day.candidates.find(item => item.id === id)!;
    return { venueId: id, slot: { entranceId: id, requestable: true, reason: '', duration: venue.duration, windows: venue.windows } };
  });
  assert.match(result?.details.reason ?? '', /Paradesi Synagogue at 13:45 reaches Photo View Point at 17:13.*16:40 \(33 min too late\)/);
  assert.equal(result?.details.groupDrive?.minutes, 208);
  assert.equal(result?.points?.length, 2);
});

test('manual fit checks only the next saved day and reviews that day when the visit fits', async t => {
  const park = candidate(218, { name: 'Eravikulam National Park', hours: 'admission-unverified', duration: 180 });
  const first = fixture([park], { day: 1 });
  const second = fixture([{ ...park, hours: 'official', bookedAdmission: true }, candidate(2)],
    { day: 2, routeId: 16, date: '2026-12-15', savedDate: '2026-12-15' });
  const routes = [first.day, second.day].map(day => ({
    itinerary_route_ID: day.routeId, itinerary_route_date: new Date(day.date),
  }));
  const contextDays: number[] = [];
  const contexts = { load: async (_quote: string, day: number) => {
    contextDays.push(day);
    return { planId: 23, day: day === 1 ? first.day : second.day };
  } } as unknown as DailyOptimizationContextService;
  const runs: { snapshot?: unknown; result: unknown }[] = [];
  const empty = { findMany: async () => [], findUnique: async () => null };
  const db = new Proxy({
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_quote_ID: first.day.quoteId, quotation_status: 0 }) },
    dvi_itinerary_route_details: { findMany: async () => routes },
    dvi_confirmed_itinerary_plan_details: { count: async () => 0 },
    dvi_destination_planning_runs: {
      findFirst: async () => null,
      create: async ({ data }: { data: typeof runs[number] }) => ({ id: runs.push(data) }),
      findUniqueOrThrow: async ({ where }: { where: { id: number } }) => runs[where.id - 1],
    },
  }, { get: (tables, key) => Reflect.get(tables, key) ?? empty }) as unknown as PrismaService;
  const review = t.mock.fn(async (_quote, draft, _actor) => ({
    id: 42, state: 'review', after: [{ day: draft.day, timeline: [{ hotspotId: 218 }] }],
  }));
  const service = new ManualAiFitService(db, contexts, { review } as unknown as ItineraryApprovalService);
  const routing = t.mock.method(globalThis, 'fetch', async (input) => {
    assert.match(String(input), /table\/v1\//);
    const count = new URL(String(input)).pathname.split('/').at(-1)!.split(';').length;
    const matrix = (value: number) => Array.from({ length: count }, (_, from) =>
      Array.from({ length: count }, (_, to) => from === to ? 0 : value));
    return Response.json({ code: 'Ok', durations: matrix(300), distances: matrix(2000) });
  });
  const result = await service.preview(23, 15, 218, 7);
  assert.ok('nextDay' in result && 'review' in result.nextDay);
  assert.equal(result.status, 'cannot_verify');
  assert.match(result.reasons[0], /admission needs confirmation/i);
  assert.equal(result.nextDay.fits, true);
  assert.equal(result.nextDay.apiRequests, 0);
  assert.deepEqual(result.nextDay.review.after, [{ day: 2, timeline: [{ hotspotId: 218 }] }]);
  assert.deepEqual(review.mock.calls[0].arguments, [first.day.quoteId, { kind: 'manual-fit', id: 1, day: 2 }, 7]);
  assert.deepEqual(runs[0].result['removed'], []);
  assert.deepEqual(contextDays, [1, 2]);
  assert.equal(routing.mock.callCount(), 2);

  second.day.candidates[0] = park;
  const rejected = await service.preview(23, 15, 218, 7);
  assert.ok('nextDay' in rejected);
  assert.equal(rejected.nextDay.status, 'cannot_verify');
  assert.equal(review.mock.callCount(), 1);
  const lastDay = await service.preview(23, 16, 218, 7);
  assert.equal('nextDay' in lastDay, false);
  assert.ok('admissionRequired' in lastDay);
  assert.deepEqual(lastDay.admissionRequired, { routeId: 16, date: '2026-12-15' });
  const checked = await service.preview(23, 16, 218, 7, { date: '2026-12-15', startTime: '09:42', reference: 'QA-SLOT' });
  assert.equal('nextDay' in checked, false);
  assert.ok('admissionConfirmed' in checked && checked.admissionConfirmed);
  assert.equal(checked.apiRequests, 0);
  assert.deepEqual((runs.at(-1)?.snapshot as { admission: unknown }).admission,
    { date: '2026-12-15', start: 582, reference: 'QA-SLOT' });
  assert.equal(review.mock.calls.at(-1)?.arguments[1].day, 2);

  first.day.candidates[0] = { ...park, hours: 'official', bookedAdmission: true };
  first.day.deadline = first.day.start + 10;
  second.day.candidates[0] = { ...park, hours: 'official', bookedAdmission: true };
  const lateDay = await service.preview(23, 15, 218, 7);
  assert.ok('nextDay' in lateDay);
  assert.equal(lateDay.apiRequests, 0);
  assert.match(lateDay.reasons[0], /required transfer and fixed commitments/i);
  assert.equal(lateDay.nextDay.fits, true);
});

test('keeps required vias and fixed commitments, and compares actual ordered journeys', () => {
  const { day, roads } = fixture([candidate(1), candidate(2, { windows: [{ start: 960, end: 1200 }] }), candidate(3)], { fixed: [
    { ref: 'h3', id: 3, name: 'Saved manual visit', start: 700, end: 740 },
    { ref: 'h3', id: 3, name: 'Saved activity', start: 710, end: 750 },
  ] });
  const context = dailyRoadEligibility(day, roads);
  const result = validateDailyDraft(context, [{ id: 1, preference: 'morning' }, { id: 2, preference: 'evening' }]);
  assert.equal(result.status, 'provisional');
  assert.notEqual(result.saved.road?.minutes, result.direct?.minutes);
  assert.equal(result.saved.recordedDriveMinutes, 536);
  assert.equal(result.saved.scheduledDriveMinutes, 315);
  assert.deepEqual(result.proposed?.stops.filter(row => row.kind === 'via').map(row => row.ref), ['via1']);
  assert.deepEqual(result.proposed?.stops.filter(row => row.kind === 'fixed').map(row => [row.start, row.end]), [[700, 750]]);
  assert.deepEqual(result.proposed?.stops.filter(row => row.kind === 'visit').map(row => row.id), [1, 2]);
  assert.ok((result.proposed?.arrival ?? Infinity) <= day.deadline);
  const reordered = validateDailyDraft(context, [{ id: 2, preference: 'evening' }, { id: 1, preference: 'morning' }]);
  assert.deepEqual(reordered.proposed?.stops.filter(row => row.kind === 'visit').map(row => row.id), [2, 1]);
  assert.equal(reordered.proposed?.stops.find(row => row.id === 1)?.fallback, true);
});

test('fits a whole temple visit into a later split window when morning cannot work', () => {
  const { day, roads } = fixture([candidate(1, { duration: 55, windows: [{ start: 360, end: 600 }, { start: 960, end: 1140 }] })],
    { start: 580, route: { from: 'Madurai', to: 'Madurai' }, saved: { ...fixture().day.saved, stops: [] } });
  const result = validateDailyDraft(dailyRoadEligibility(day, roads), [{ id: 1, preference: 'morning' }]);
  const visit = result.proposed?.stops.find(row => row.id === 1);
  assert.equal(visit?.start, 960);
  assert.equal(visit?.end, 1015);
  assert.equal(visit?.fallback, true);
});

test('does not convert unknown hours or published admission windows into an eligible visit', () => {
  const { day, roads } = fixture([
    candidate(1, { hours: 'unknown', windows: [] }),
    candidate(2, { hours: 'closed', windows: [] }),
    candidate(3, { hours: 'admission-unverified' }),
    candidate(4),
  ]);
  roads.matrix.forEach((row, i) => { if (i !== 5) row[5] = [111, 100]; });
  const data = dailyRoadEligibility(day, roads);
  assert.equal(data.eligible.length, 0);
  assert.deepEqual(data.ineligible.map(item => item.reason), [
    'Opening hours are unknown.', 'Closed on this date.', 'The session or admission needs separate confirmation.',
    'There is no routed insertion within the day’s detour limits.',
  ]);
});

test('explains the Fort Kochi detour against the transfer limits for the selected hotspot', () => {
  const { day, roads } = fixture([candidate(1, { name: 'Fort Kochi' })], { vias: [] });
  const [start, , fortKochi, end] = day.points;
  start.name = 'Cochin International Airport';
  fortKochi.name = 'Fort Kochi';
  end.name = 'Casa Montana';
  roads.matrix[0][3] = [130, 110.4];
  roads.matrix[0][2] = [52, 37.1];
  roads.matrix[2][3] = [145, 125.9];

  const rejected = dailyRoadEligibility(day, roads, 1);
  assert.equal(rejected.ineligible[0]?.reason,
    'The quickest measured detour adds 67 min (limit 40 min) and 52.6 km (limit 25 km).');
  assert.deepEqual(dailyRoadEligibility(day, roads, 1), rejected);

  const manual = dailyRoadEligibility(day, roads, 1, true);
  assert.deepEqual(manual.detour, { minutes: 67, km: 52.6, limitMinutes: 40, limitKm: 25 });
  assert.equal(evaluateManualFits(manual, [], 1, [], [])[0].fits, true);
  assert.deepEqual(dailyRoadEligibility(day, roads, 1), rejected);

  roads.matrix[2][3] = null;
  assert.equal(dailyRoadEligibility(day, roads, 1, true).eligible.length, 0);
  assert.equal(dailyRoadEligibility(day, roads, 1).ineligible[0]?.reason,
    'Road data is missing for the leg from Fort Kochi to Casa Montana.');
  assert.equal(dailyRoadEligibility(day, null, 1).ineligible[0]?.reason, 'Road travel is unavailable.');

  roads.matrix[2][3] = [118, 98.3];
  const eligible = dailyRoadEligibility(day, roads, 1);
  assert.deepEqual(dailyRoadEligibility(day, roads, 1, true), eligible);
  assert.deepEqual(eligible, dailyRoadEligibility(day, roads));
  assert.deepEqual(eligible.eligible.map(stop => [stop.detourMinutes, stop.detourKm]), [[40, 25]]);
});

test('illustrates a late detour without making the skipped stops or missed arrival confirmable', () => {
  const { day, roads } = fixture([candidate(1, { duration: 90 }), candidate(2, { windows: [{ start: 540, end: 640 }] })],
    { vias: [], lunch: false, deadline: 760 });
  day.candidates[0].windows = [{ start: 420, end: 1200 }];
  day.saved.stops.pop();
  roads.matrix[0][4] = [130, 110.3];
  roads.matrix[0][2] = [52, 37.1];
  roads.matrix[2][4] = [145, 125.7];
  roads.matrix[0][3] = [60, 56];
  roads.matrix[2][3] = [70, 75];
  const context = dailyRoadEligibility(day, roads, 1, true);
  assert.deepEqual(context.detour, { minutes: 67, km: 52.5, limitMinutes: 40, limitKm: 25 });
  assert.ok(evaluateManualFits(context, [2], 1, [], []).every(option => !option.fits));
  const rows = illustrateManualDetour(context, 1)!;
  assert.equal(rows.find(r => r.hotspotId === 1)?.openingWindows?.[0].start, 420);
  assert.deepEqual(rows.filter(r => r.hotspotId).map(r => r.hotspotId), [1, 2]);
  assert.equal(rows.find(r => r.hotspotId === 2)?.conflict, 'No valid visit window');
  assert.match(rows.at(-1)!.conflict!, /past target/);
  assert.deepEqual(illustrateManualDetour(context, 1), rows);
  assert.equal(day.saved.stops.length, 1);
  assert.equal(illustrateManualDetour(dailyRoadEligibility(day, roads), 1), undefined);
  day.candidates[0].hours = 'closed';
  assert.equal(dailyRoadEligibility(day, roads, 1, true).detour, undefined);
});

test('manual confirmation requires separate detour consent on the stored review', async t => {
  const apply = t.mock.fn(async () => 'applied');
  const db = { dvi_destination_planning_runs: {
    findFirst: async () => ({ scope: 'quote', request: { planId: 23, draft: { kind: 'manual-fit', id: 41 } } }),
    findUnique: async () => ({ scope: 'quote', kind: 'manual-ai-fit', snapshot: {
      planId: 23, removed: [], context: { detour: { minutes: 67, km: 52.5, limitMinutes: 40, limitKm: 25 } },
    } }),
  } } as unknown as PrismaService;
  const service = new ManualAiFitService(db, {} as DailyOptimizationContextService, { apply } as unknown as ItineraryApprovalService);
  await assert.rejects(service.confirm(23, 42, 7, true), /Acknowledge the extra driving/);
  assert.equal(apply.mock.callCount(), 0);
  assert.equal(await service.confirm(23, 42, 7, false, true), 'applied');
  assert.deepEqual(apply.mock.calls[0].arguments, ['quote', 42, 7, true]);
});

test('reports an over-limit measurement and a missing leg when both prevent an insertion', () => {
  const { day, roads } = fixture();
  const [start, via, first] = day.points;
  start.name = 'Pickup';
  via.name = 'Required stop';
  first.name = 'Attraction 1';
  roads.matrix[0][2] = [114, 7];
  roads.matrix[1][2] = null;

  const withDetails = dailyRoadEligibility(day, roads, 1);
  assert.deepEqual(dailyRoadEligibility(day, roads, 1, true), withDetails);
  assert.equal(withDetails.ineligible[0]?.reason,
    'The quickest measured detour adds 114 min (limit 70 min) and 7 km (limit 45 km). ' +
    'Road data is missing for the leg from Required stop to Attraction 1.');
  assert.equal(dailyRoadEligibility(day, roads).ineligible[0]?.reason,
    'There is no routed insertion within the day’s detour limits.');
  assert.deepEqual(withDetails.eligible.map(stop => stop.id), [2]);
});

test('does not invent a route when running late, standby, or the road estimate is unavailable', () => {
  const fixtureDay = fixture([candidate(1)], { departureKind: 'flight', departure: 1140, deadline: 1020, start: 1000, lunch: false });
  const result = validateDailyDraft(dailyRoadEligibility(fixtureDay.day, fixtureDay.roads), [{ id: 1, preference: null }]);
  assert.equal(result.proposed, null);
  assert.ok((result.direct?.arrival ?? 0) > fixtureDay.day.deadline);
  assert.equal(result.status, 'conflict');
  assert.match(result.blockers[0], /cutoff/);
  assert.equal(validateDailyDraft(dailyRoadEligibility(fixtureDay.day, null), []).proposed, null);
  assert.equal(validateDailyDraft(dailyRoadEligibility(fixtureDay.day, null), []).status, 'unavailable');
  fixtureDay.day.vehicle = 'standby';
  fixtureDay.day.blockers = ['The vehicle is on standby for this day.'];
  assert.equal(validateDailyDraft(dailyRoadEligibility(fixtureDay.day, fixtureDay.roads), []).status, 'conflict');
});

test('replaces a weaker seed stop and fills gaps from the catalogue with no Luna additions', () => {
  const { day, roads } = fixture([candidate(1, { priority: 6, duration: 180 }),
    candidate(2, { priority: 2, duration: 120 }), candidate(3, { priority: 7, duration: 30 })], { lunch: false, deadline: 840 });
  const context = dailyRoadEligibility(day, roads);
  const seed = [{ id: 1, preference: null }, { id: 2, preference: null }];
  assert.deepEqual(validateDailyDraft(context, seed).placed.map(stop => stop.id), [1]);
  const result = optimizeDailyDraft(context, seed, []);
  assert.deepEqual([...result.validation.placed.map(stop => stop.id)].sort(), [2, 3]);
  assert.deepEqual(result.autoAdded, [3]);
  assert.match(result.rejectedSuggestions[0].reason, /stronger priority/);
  assert.deepEqual(optimizeDailyDraft(context, seed, []), result);
});

test('protects terminal margins and distinguishes a required tight transfer from unavailable admission', () => {
  const { day, roads } = fixture([candidate(1, { hours: 'official' }), candidate(2, { hours: 'admission-unverified' })],
    { deadline: 670, departureKind: 'flight', lunch: false });
  day.points.find(point => point.ref === 'end')!.name = 'Domestic airport';
  const context = dailyRoadEligibility(day, roads);
  const result = optimizeDailyDraft(context, [{ id: 1, preference: null }], []);
  assert.deepEqual(result.validation.placed, []);
  assert.equal(result.validation.status, 'verified');
  assert.equal(result.validation.policy.minutes, 30);
  assert.match(result.rejectedSuggestions[0].reason, /arrival margin/);
  assert.equal(result.validation.admission[0].id, 2);
  const manual = validateDailyDraft(context, [{ id: 1, preference: null }]);
  assert.equal(manual.status, 'tight');
  day.deadline = 610;
  assert.equal(validateDailyDraft(context, []).status, 'tight');
});

test('validates structured Luna recommendations against the eligible catalogue', () => {
  const { day, roads } = fixture();
  const context = dailyRoadEligibility(day, roads);
  const request = dailyOptimizationRequest(context, 'gpt-5.6-luna');
  assert.equal(request.text.format.strict, true);
  assert.equal(JSON.parse(request.input).requiredVia[0].ref, 'via1');
  const reply = (id: number) => ({ status: 'completed', output: [{ type: 'message', content: [{
    type: 'output_text', text: JSON.stringify({ sequence: [{ id, preference: 'morning', reason: 'Priority visit' }],
      additional: [], alternatives: [] }),
  }] }] });
  assert.equal(dailyOptimizationAdvice(reply(1), new Set([1, 2])).sequence[0].id, 1);
  assert.throws(() => dailyOptimizationAdvice(reply(1000), new Set([1, 2])), /Invalid suggested hotspot/);
});

test('keeps template weekdays, required via order, travel settings and route direction distinct', () => {
  const profile: ReuseProfile = { routeKey: 'route', storedLocationId: '1', from: { id: 'a', name: 'A' }, to: { id: 'b', name: 'B' },
    vias: [{ id: 'p', name: 'P' }, { id: 'q', name: 'Q' }], weekday: 1, dayType: 'transfer', exploreDestination: true,
    vehicle: 'active', sightseeingAllowed: true, departureKind: null, lunch: true };
  const key = reusableProfileKey(profile);
  assert.equal(reusableProfileKey({ ...profile, lunch: false }), key);
  for (const change of [{ weekday: 2 }, { vias: profile.vias.toReversed() }, { vehicle: 'own' as const },
    { dayType: 'departure' as const, departureKind: 'flight' as const }, { exploreDestination: false }, { from: profile.to, to: profile.from }]) {
    assert.notEqual(reusableProfileKey({ ...profile, ...change }), key);
  }
});

test('uses an approved substitute for updated hours and adapts an impossible order without changing the version', () => {
  const { day, roads } = fixture([candidate(1, { hours: 'closed', windows: [] }), candidate(2), candidate(3)]);
  const context = dailyRoadEligibility(day, roads);
  const steps = [{ id: 1, alternateId: 2, preference: 'morning' as const }, { id: 3 }];
  const original = JSON.stringify(steps);
  assert.deepEqual(resolveTemplateOrder(context, steps)?.placed.map(stop => stop.id), [2, 3]);
  const adapted = adaptTemplate(context, [{ id: 1 }, { id: 3 }]);
  assert.equal(adapted?.mode, 'adapted');
  assert.ok(adapted?.validation.placed.every(stop => stop.id !== 1));
  assert.equal(JSON.stringify(steps), original);
});

test('saves validated drafts, inserts a feasible addition, and recalculates revisions without OpenAI', async t => {
  const { day, roads } = fixture();
  const storage: Record<string, any>[] = [];
  const db = { dvi_daily_optimization_drafts: {
    findFirst: async ({ where }: any) => storage.toReversed().find(row =>
      Object.entries(where).every(([key, value]) => key === 'created_at' ? row[key] > (value as { gt: Date }).gt : row[key] === value)),
    findUnique: async ({ where }: any) => storage.find(row => Object.entries(where).every(([key, value]) => row[key] === value)),
    create: async ({ data }: any) => {
      const row = { id: storage.length + 1, created_at: new Date(), root_id: null, ...data };
      storage.push(row);
      return row;
    },
    update: async ({ where, data }: any) => Object.assign(storage[where.id - 1], data),
  } } as unknown as PrismaService;
  const contexts = { load: async (_quote: string, _number: number, date?: string) =>
    ({ planId: 100, day: { ...day, date: date ?? day.savedDate } }),
  } as unknown as DailyOptimizationContextService;
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-key';
  t.after(() => { if (previous === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous; });
  let paid = 0;
  const output = { sequence: [{ id: 1, preference: null, reason: 'Nearby' }],
    additional: [{ id: 2, preference: null, reason: 'Another eligible stop' }], alternatives: [] };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('https://api.openai.com/')) {
      paid++;
      return Response.json({ status: 'completed', usage: { input_tokens: 1200, output_tokens: 150 }, output: [
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(output) }] },
      ] });
    }
    return Response.json({ code: 'Ok', durations: roads.matrix.map(row => row.map(leg => leg ? leg[0] * 60 : null)),
      distances: roads.matrix.map(row => row.map(leg => leg ? leg[1] * 1000 : null)) });
  });
  const service = new DailyOptimizationService(db, contexts);
  const created = await service.generate(day.quoteId, 2, undefined, false, 1);
  assert.equal(created.apiRequests, 1);
  assert.deepEqual(created.autoAdded, [2]);
  const edit = await service.revise(day.quoteId, 2, created.id, [{ id: 2, preference: 'evening' }], 1);
  assert.equal(edit.apiRequests, 0);
  assert.deepEqual(edit.validation.requested, [{ id: 2, preference: 'evening' }]);
  const cached = await service.generate(day.quoteId, 2, undefined, false, 1);
  assert.equal(cached.id, edit.id);
  assert.equal(cached.reused, true);
  assert.equal(paid, 1);
  const recalculated = await service.recalculate(day.quoteId, 2, edit.id, 1);
  assert.equal(recalculated.recalculated, true);
  assert.equal(recalculated.apiRequests, 0);
  assert.deepEqual(recalculated.validation.placed.map(stop => stop.id).toSorted(), [1, 2]);
  assert.equal((await service.recalculate(day.quoteId, 2, edit.id, 1)).id, recalculated.id);
  assert.equal((await service.saved(day.quoteId, 2)).id, recalculated.id);
  assert.equal(paid, 1);
  const weekday = await service.generate(day.quoteId, 2, '2026-12-17', false, 1);
  assert.equal(weekday.date, '2026-12-17');
  assert.equal(paid, 2);
  day.approved = [{ id: 1 }];
  const approved = await service.generate(day.quoteId, 2, undefined, false, 1);
  assert.equal(approved.source, 'approved');
  assert.equal(paid, 2);
});

test('publishes an approved AI day as a weekday template and rechecks opening hours on reuse', async () => {
  const { day, roads } = fixture();
  const context = dailyRoadEligibility(day, roads);
  const validation = validateDailyDraft(context, [{ id: 1, preference: null }]);
  const profile: ReuseProfile = {
    routeKey: 'test-route', storedLocationId: '1', from: { id: 'madurai', name: 'Madurai' }, to: { id: 'rameswaram', name: 'Rameswaram' },
    vias: [{ id: 'via1', name: 'via1' }], weekday: 1, dayType: 'transfer', exploreDestination: true,
    vehicle: 'active', sightseeingAllowed: true, departureKind: null, lunch: true,
  };
  const versions: any[] = [];
  const templatesDb = {
    $queryRaw: async () => [],
    dvi_hotspot_place: { findMany: async () => [] },
    dvi_hotspot_timing: { findMany: async () => [] },
    dvi_hotspot_verified_hours: { findMany: async () => [] },
    dvi_destination_intelligence_versions: { findMany: async () => [] },
    dvi_approved_hotspot_day_plans: { upsert: async () => {} },
    dvi_hotspot_day_plan_versions: {
      findFirst: async ({ where }: any) => versions.findLast(row => row.template_key === where.template_key),
      findMany: async ({ where }: any) => versions.filter(row => row.profile_key === where.profile_key && row.active_key),
      updateMany: async () => {},
      create: async ({ data }: any) => { const saved = { id: versions.length + 1, ...data }; versions.push(saved); return saved; },
    },
  };
  const templates = new SightseeingTemplatesService(templatesDb as unknown as PrismaService, {} as DailyOptimizationContextService);
  const input = { applicationId: 87, actor: 9, draft: { kind: 'stay' as const, id: 34 }, days: [{ profile, roads: context, validation }] };
  assert.deepEqual(await templates.saveApprovedAi(templatesDb as any, input), [1]);
  assert.deepEqual(await templates.saveApprovedAi(templatesDb as any, input), [1]);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].definition.profile.weekday, 1);
  assert.equal(versions[0].verification.applicationId, 87);

  const nextMonday = { ...day, date: '2026-12-21' };
  assert.equal((await templates.matches(profile, nextMonday)).length, 1);
  assert.deepEqual(await templates.matches({ ...profile, weekday: 0 }, { ...day, date: '2026-12-20' }), []);
  const closedMonday = { ...nextMonday, candidates: [candidate(1, { hours: 'closed', windows: [] }), candidate(2)] };
  const [matched] = await templates.matches(profile, closedMonday);
  assert.equal(resolveTemplateOrder(dailyRoadEligibility(closedMonday, roads), matched.stops), null);

  versions[0].disabled_at = new Date();
  versions[0].active_key = null;
  assert.deepEqual(await templates.saveApprovedAi(templatesDb as any, input), []);
  assert.equal(versions.length, 1);
});

test('the automatic cache separates weekdays even when the opening windows are identical', async () => {
  const { day, roads } = fixture();
  let row: any;
  const db = { dvi_destination_planning_runs: {
    create: async ({ data }: any) => { row = data; return row; },
    findFirst: async ({ where }: any) => row?.context_hash === where.context_hash && !row?.snapshot ? row : null,
    updateMany: async ({ where, data }: any) => {
      if (where.request.equals === row.request.runId) row.snapshot = data.snapshot;
    },
  } } as any;
  const monday = dailyRoadEligibility(day, roads);
  const nextMonday = dailyRoadEligibility({ ...day, date: '2026-12-21' }, roads);
  const sunday = dailyRoadEligibility({ ...day, date: '2026-12-20' }, roads);
  const order = [[{ id: 1, preference: null }]];
  await saveAutomaticSequence(db, 'stay', [monday], [], order, 'ai', 25, 9);
  assert.deepEqual(await findAutomaticSequence(db, 'stay', [nextMonday], []), order);
  assert.equal(await findAutomaticSequence(db, 'stay', [sunday], []), null);
  await invalidateAutomaticSequence(db, 25, 87);
  assert.equal(await findAutomaticSequence(db, 'stay', [nextMonday], []), null);
});

test('manual AI fit rejects invented, duplicate, missing and unapproved removed stops and checks every insertion gap', () => {
  const { day, roads } = fixture();
  const context = dailyRoadEligibility(day, roads);
  const plans = evaluateManualFits(context, [2], 1, [[2, 1], [1, 99], [1, 1], [1]].map(order => ({ order, reason: 'proposal' })), []);
  assert.deepEqual(plans.map(plan => plan.order), [[2, 1], [1, 2]]);
  assert.equal(plans[0].aiProposed, true);
  assert.equal(plans[1].aiProposed, false);
  assert.equal(plans[0].fits, true);
  assert.equal(plans[1].fits, true);
  const blocked = evaluateManualFits(dailyRoadEligibility(day, null), [2], 1, [], []);
  assert.ok(blocked.every(plan => !plan.fits && plan.validation.blockers.length));
});

function manualPreview(t: TestContext, reply: () => Response, savedPriority = 1) {
  const { day } = fixture([candidate(1), candidate(2, { priority: savedPriority })], { day: 1, vias: [], lunch: false });
  day.saved.stops = day.saved.stops.filter(stop => stop.kind === 'visit');
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'secret-for-test';
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  const provider = t.mock.fn(reply);
  t.mock.method(globalThis, 'fetch', async input => {
    if (String(input).includes('api.openai.com')) return provider();
    const size = new URL(String(input)).pathname.split('/').at(-1)!.split(';').length;
    const matrix = (n: number) => Array.from({ length: size }, (_, i) =>
      Array.from({ length: size }, (_, j) => i === j ? 0 : n));
    return Response.json({ code: 'Ok', durations: matrix(300), distances: matrix(2000) });
  });
  const runs = [];
  const empty = { findMany: async () => [], findUnique: async () => null };
  const db = new Proxy({
    dvi_itinerary_plan_details: { findUnique: async () => ({ itinerary_quote_ID: day.quoteId, quotation_status: 0 }) },
    dvi_itinerary_route_details: { findMany: async () => [{ itinerary_route_ID: day.routeId }] },
    dvi_confirmed_itinerary_plan_details: { count: async () => 0 },
    dvi_destination_planning_runs: {
      findFirst: async ({ where }) => runs.find(row => row.context_hash === where.context_hash),
      create: async ({ data }) => ({ id: runs.push({ ...data, id: runs.length + 1 }) }),
      findUniqueOrThrow: async ({ where }) => runs[where.id - 1],
    },
  }, { get: (tables, key) => Reflect.get(tables, key) ?? empty }) as unknown as PrismaService;
  const review = t.mock.fn(async () => ({ id: 42 }));
  const service = new ManualAiFitService(db, { load: async () => ({ day, planId: 23 }) } as unknown as DailyOptimizationContextService,
    { review } as unknown as ItineraryApprovalService);
  const logs: string[] = [];
  t.mock.method(service['logger'], 'warn', message => logs.push(message));
  return { preview: () => service.preview(23, 15, 1, 7), day, runs, provider, logs, review };
}

const healthyRoutes = () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{
  type: 'output_text', text: JSON.stringify({ routes: [{ order: [2, 1], reason: 'Keep both visits.' }] }),
}] }] });

test('one shared retry recovers a 503, records the actual attempts and reuses the verified draft', async t => {
  let failed = false;
  const run = manualPreview(t, () => {
    if (failed) return healthyRoutes();
    failed = true;
    return new Response('private provider response', { status: 503, headers: { 'x-request-id': 'req_123' } });
  });
  const previews = await Promise.all([run.preview(), run.preview()]);
  assert.deepEqual(previews.map(r => r.apiRequests).sort(), [0, 2]);
  assert.equal(run.runs.length, 1);
  assert.equal(run.runs[0].snapshot.apiRequests, 2);
  assert.equal(run.runs[0].snapshot.aiProposed, true);
  assert.equal((await run.preview()).apiRequests, 0);
  assert.equal(run.provider.mock.callCount(), 2);
  assert.equal(JSON.parse(run.logs[0]).requestId, 'req_123');
  assert.match(run.logs[0], /"httpStatus":503.*"action":"retry"/);
  assert.doesNotMatch(run.logs.join(), /secret-for-test|private provider|Attraction/);
});

test('timeout then malformed output uses a verified local insertion, and recovery is not cached out', async t => {
  let count = 0;
  const run = manualPreview(t, () => {
    if (++count === 1) throw new DOMException('secret-for-test', 'TimeoutError');
    if (count === 2) return Response.json({ status: 'completed', output: [] });
    return healthyRoutes();
  });
  const result = await run.preview();
  assert.equal(result.fits, true);
  assert.equal(result.apiRequests, 2);
  assert.deepEqual(run.logs.map(line => JSON.parse(line).failure), ['timeout', 'invalid_routes']);
  assert.doesNotMatch(run.logs.join(), /secret-for-test/);
  assert.deepEqual(run.runs[0].snapshot.removed, []);
  assert.equal(run.runs[0].snapshot.aiProposed, false);
  assert.ok(run.runs[0].snapshot.validation.placed.some(stop => stop.id === 1));
  assert.equal(run.review.mock.callCount(), 1);
  assert.equal((await run.preview()).apiRequests, 1);
  assert.equal(run.runs[1].snapshot.aiProposed, true);
});

test('a non-retryable provider error allows one lower priority replacement for review only', async t => {
  const run = manualPreview(t, () => new Response(null, { status: 401 }), 4);
  run.day.deadline = 640;
  const result = await run.preview();
  assert.equal(result.apiRequests, 1);
  assert.equal(result.fits, true);
  assert.deepEqual(run.runs[0].snapshot.removed, [2]);
  assert.deepEqual(run.runs[0].result.removed, ['Attraction 2']);
  assert.equal(run.review.mock.callCount(), 1);
});

test('without a key, fallback never drops an equal priority visit or reviews an unsafe schedule', async t => {
  const run = manualPreview(t, healthyRoutes);
  delete process.env.OPENAI_API_KEY;
  run.day.deadline = 640;
  const result = await run.preview();
  assert.equal(result.fits, false);
  assert.equal(result.apiRequests, 0);
  assert.equal(result.status, 'does_not_fit');
  assert.ok(result.reasons.length);
  assert.equal(run.provider.mock.callCount(), 0);
  assert.equal(run.review.mock.callCount(), 0);
});

test('a long rate-limit delay goes straight to local reordering before replacing visits', async t => {
  const run = manualPreview(t, () => new Response(null, { status: 429, headers: { 'retry-after': '120' } }), 4);
  run.day.candidates[1].windows = [{ start: 720, end: 1080 }];
  run.day.candidates.push(candidate(3, { windows: [{ start: 540, end: 650 }] }));
  run.day.points.push(routePoint('h3', 4));
  run.day.saved.stops.push({ ref: 'h3', name: 'Attraction 3', kind: 'visit', start: 590, end: 630 });
  const result = await run.preview();
  assert.equal(result.fits, true);
  assert.equal(run.provider.mock.callCount(), 1);
  const { removed, order } = run.runs[0].result;
  assert.deepEqual(removed, []);
  assert.deepEqual(order.filter(stop => stop.id !== 1).map(stop => stop.id), [3, 2]);
});

test('two incomplete responses end in a local preview and log the output limit', async t => {
  const run = manualPreview(t, () => Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }));
  const result = await run.preview();
  assert.equal(result.fits, true);
  assert.equal(run.provider.mock.callCount(), 2);
  assert.deepEqual(run.logs.map(line => JSON.parse(line).action), ['retry', 'local_schedule']);
  assert.equal(JSON.parse(run.logs[1]).failure, 'output_limit');
  assert.equal(run.runs[0].snapshot.aiProposed, false);
});
