import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifiedPreviewWindows } from '../src/modules/itineraries/services/automatic-hotspot-luna';
import { readTeaMuseumOfficialHours, teaMuseumOfficialUrls } from '../src/modules/itineraries/services/automatic-hotspot-official-sources';
import { optimizeAutomaticHotspotPreview, type PreviewCandidate } from '../src/modules/itineraries/services/automatic-hotspot-preview.optimizer';
import { previewRoadMatrix } from '../src/modules/itineraries/services/automatic-hotspot-preview.service';
import { reviewSavedHotspotVisit } from '../src/modules/itineraries/services/automatic-hotspot-schedule-review';
import { approvedStops, isPreviewDate, matchingHours, validatedHoursRules, type HoursRule } from '../src/modules/itineraries/services/automatic-hotspot-reuse';

const roads = new Map([
  [0, new Map([[1, 25], [2, 190], [-1, 180]])],
  [1, new Map([[2, 160], [-1, 175]])],
  [2, new Map([[1, 165], [-1, 25]])],
]);
const tea: PreviewCandidate = { id: 1, name: 'Tea Museum', priority: 7, rating: 4, phase: 0, duration: 60,
  preference: 'morning', windows: [{ start: 600, end: 1020 }] };
const show: PreviewCandidate = { id: 2, name: 'Kathakali', priority: 5, rating: 4, phase: 2, duration: 120,
  windows: [{ start: 1020, end: 1080, lastEntry: 1005, fixed: true }] };

test('reuses verified recurring hours on a new date, honoring closures and seasonal bounds', () => {
  const open: HoursRule = { weekdays: [0, 2, 3, 4, 5, 6], date: null, from: '2026-12-01', through: '2026-12-31',
    closed: false, start: '09:00', end: '17:00', lastEntry: '16:30', source: 'https://madrascrocodilebank.org/visit_us' };
  const recurringClosure = { ...open, weekdays: [1], closed: true, start: null, end: null, lastEntry: null };
  const exception = { ...recurringClosure, weekdays: [], date: '2026-12-24', from: null, through: null };
  const rules = validatedHoursRules(453, [open, recurringClosure, exception, { ...open, source: 'https://other.example/' }]);
  assert.equal(rules.length, 3);
  assert.deepEqual(matchingHours(rules, '2026-12-17')?.windows, [{ start: 540, end: 1020, lastEntry: 990 }]);
  assert.equal(matchingHours(rules, '2026-12-21')?.closed, true);
  assert.equal(matchingHours(rules, '2026-12-24')?.closed, true);
  assert.equal(matchingHours(rules, '2027-01-07'), undefined);
  assert.equal(isPreviewDate('2026-02-30'), false);
});

test('keeps approved order and places at most one stop per slot', () => {
  const roads = new Map([0, 1, 2, 3, -1].map(id => [id, new Map([0, 1, 2, 3, -1].map(target => [target, 10]))]));
  const options = [1, 2, 3].map(id => ({ ...tea, id, duration: 30, phase: 0, preference: undefined }));
  const stops = [{ id: 3, alternateId: 2 }, { id: 1 }];
  const plan = { roads, start: 600, deadline: 1200, origin: 0, hotel: -1, approvedStops: stops };
  assert.deepEqual(optimizeAutomaticHotspotPreview({ ...plan, candidates: options })?.stops.map(stop => stop.id), [3, 1]);
  assert.deepEqual(optimizeAutomaticHotspotPreview({ ...plan, candidates: options.filter(stop => stop.id !== 3) })?.stops.map(stop => stop.id), [2, 1]);
  assert.equal(approvedStops([{ id: 1, alternateId: 2 }, { id: 2 }]), undefined);
});

test('preserves date-scoped IST times and extracts reusable hours from disambiguated fields', () => {
  const source = 'https://dakshinachitra.net/visit/';
  const exact = { start: '2026-12-21T10:00:00+05:30', end: '2026-12-21T18:00:00+05:30', lastEntry: null,
    scope: 'general' as const, date: '2026-12-21', availableSeats: null, source };
  const rule = { weekdays: [1, 3, 4, 5], exceptionDate: null, firstApplicableDate: null, lastApplicableDate: null,
    closed: false, openingTimeIST: '10:00', closingTimeIST: '18:00', lastEntryTimeIST: null, source };
  const row = { id: 454, venueMatched: true, summary: '', windows: [exact] };
  assert.deepEqual(verifiedPreviewWindows(row, exact.date, 2).windows, [{ start: 600, end: 1080, lastEntry: undefined }]);
  assert.deepEqual(verifiedPreviewWindows({ ...row, windows: [{ ...exact, start: '2026-12-20T10:00:00+05:30' }] }, exact.date, 2).windows, []);
  const recurring = verifiedPreviewWindows({ ...row, windows: [], hoursRules: [rule] }, exact.date, 2);
  assert.deepEqual(matchingHours(recurring.rules ?? [], '2026-12-23')?.windows, [{ start: 600, end: 1080, lastEntry: undefined }]);
});

test('orders feasible stops, uses the fixed session duration and reserves the hotel leg', () => {
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [show, tea], roads, start: 540, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops.map(stop => [stop.id, stop.start, stop.end, stop.fallback]), [
    [1, 600, 660, false], [2, 1020, 1080, false],
  ]);
  assert.equal(outcome?.hotelArrival, 1105);
});

test('uses a feasible time after the morning preference and rejects a show missing the hotel cutoff', () => {
  const lateShow = { ...show, windows: [{ start: 1140, end: 1200, fixed: true }] };
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [lateShow, tea], roads, start: 720, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops.map(stop => [stop.id, stop.start, stop.end, stop.fallback]), [[1, 745, 805, true]]);
  assert.equal(outcome?.hotelArrival, 980);
});

test('rejects an early show when arrival misses its earlier reporting time', () => {
  const outcome = optimizeAutomaticHotspotPreview({ candidates: [show], roads, start: 820, deadline: 1200, origin: 0, hotel: -1 });
  assert.deepEqual(outcome?.stops, []);
});

test('checks source, exact date and number of remaining seats before using a fixed session', () => {
  const session = { start: '17:00', end: '18:00', lastEntry: '16:45', scope: 'session' as const,
    date: '2026-12-08', availableSeats: 2, source: 'https://www.periyartourism.org/show/kathakali' };
  const row = { id: 755, venueMatched: true, summary: '', windows: [
    { ...session, start: '09:00', availableSeats: null },
    { ...session, start: '10:00', availableSeats: 1 },
    { ...session, start: '11:00', date: '2026-12-09' },
    { ...session, start: '12:00', source: 'javascript:alert(1)' },
    { ...session, start: '13:00', source: 'https://periyartourism.org.example.net/show' },
    { ...session, start: '14:00', source: 'https://elephantjunction.in/show' },
    session,
  ] };
  assert.deepEqual(verifiedPreviewWindows(row, '2026-12-08', 2).windows,
    [{ start: 1020, end: 1080, lastEntry: 1005, fixed: true }]);
});

test('only official source hours can affect the shared museum visiting window', () => {
  const general = { start: '09:00', end: '17:00', lastEntry: null, scope: 'general' as const,
    date: '2026-12-08', availableSeats: null };
  const row = { id: 221, venueMatched: true, summary: '', windows: [
    { ...general, start: '08:00', end: '11:00', source: 'https://kdhpteatest.aabasoft.info/tea-museum/' },
    { ...general, start: '10:00', source: teaMuseumOfficialUrls[0] },
    { ...general, source: teaMuseumOfficialUrls[1] },
  ] };
  const evidence = verifiedPreviewWindows(row, '2026-12-08', 2);
  assert.deepEqual(evidence.windows, [{ start: 600, end: 1020 }]);
  assert.deepEqual(evidence.sources, [...teaMuseumOfficialUrls]);
});

test('reads both official government pages and uses their later opening time', async () => {
  const request: typeof fetch = async url => String(url) === teaMuseumOfficialUrls[0]
    ? new Response('<p>The museum is open from 10.00 a.m. to 5.00 p.m. on all days.</p>')
    : new Response('<p>Opening time - 09:00 AM</p><p>Closing time - 05:00 PM</p>');
  assert.deepEqual(await readTeaMuseumOfficialHours(request), [{ start: 600, end: 1020 }]);
  const unavailable: typeof fetch = async (url, options) => String(url) === teaMuseumOfficialUrls[1]
    ? new Response(null, { status: 503 }) : request(url, options);
  await assert.rejects(readTeaMuseumOfficialHours(unavailable), /Official Tea Museum hours are unavailable/);
});

test('uses a reachable road provider when the configured table fails', async () => {
  let requests = 0;
  const request: typeof fetch = async () => ++requests === 1 ? new Response(null, { status: 404 }) :
    Response.json({ code: 'Ok', durations: [[0, 3600], [3600, 0]], distances: [[0, 40000], [40000, 0]] });
  const result = await previewRoadMatrix([{ id: 0, point: { lat: 10, lon: 77 } }, { id: -1, point: { lat: 9.6, lon: 77.2 } }], request);
  assert.equal(requests, 2);
  assert.equal(result.roads.get(0)?.get(-1), 96);
});

test('reviews the exact saved slot separately from a feasible proposed schedule', () => {
  const source = 'https://www.periyartourism.org/show/kathakali';
  const evidence = verifiedPreviewWindows({ id: 755, venueMatched: true, summary: 'Seat inventory is unavailable.',
    sources: [source, 'https://example.org/catalogue'], windows: [{ start: '17:00', end: '18:00', lastEntry: '16:45',
      scope: 'session', date: '2026-12-08', availableSeats: null, source }] }, '2026-12-08', 2);
  assert.deepEqual(evidence.windows, []);
  assert.deepEqual(evidence.sources, [source]);
  assert.equal(reviewSavedHotspotVisit({ start: 1036, end: 1096, arrival: 1036, closed: false }, evidence).status, 'conflict');
  const exact = reviewSavedHotspotVisit({ start: 1020, end: 1080, arrival: 1005, closed: false }, evidence);
  assert.equal(exact.status, 'unverified');
  assert.match(exact.reason, /seats for the party are unconfirmed/);
  const missing = reviewSavedHotspotVisit({ start: 1020, end: 1080, closed: false }, evidence);
  assert.equal(missing.status, 'unverified');
  assert.match(missing.reason, /reporting deadline/);
});

test('keeps saved fit, closed and missing-evidence findings distinct', () => {
  const window = { start: 600, end: 1020 };
  const evidence = { note: 'Official hours', windows: [window], publishedWindows: [window], sources: [] };
  const saved = { start: 600, end: 660, closed: false };
  assert.equal(reviewSavedHotspotVisit(saved, evidence).status, 'fits');
  assert.equal(reviewSavedHotspotVisit({ ...saved, closed: true }, evidence).status, 'conflict');
  assert.equal(reviewSavedHotspotVisit(saved).status, 'unverified');
});

test('reserves DVi lunch for both visits and the final transfer', () => {
  const day = { roads, start: 540, deadline: 1200, origin: 0, hotel: -1, reserveLunch: true };
  const schedule = optimizeAutomaticHotspotPreview({ ...day, candidates: [tea] });
  assert.equal(schedule?.stops[0].start, 600);
  assert.equal(schedule?.hotelArrival, 1000);
  const midday = { ...tea, windows: [{ start: 750, end: 1020 }] };
  assert.equal(optimizeAutomaticHotspotPreview({ ...day, candidates: [midday] })?.stops[0].start, 825);
  const finding = reviewSavedHotspotVisit({ start: 727, end: 967, closed: false, reserveLunch: true });
  assert.equal(finding.status, 'conflict');
  assert.match(finding.reason, /1:00 PM–1:45 PM lunch break/);
});
