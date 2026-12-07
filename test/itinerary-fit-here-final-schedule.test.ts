import { strict as assert } from 'node:assert';
import test from 'node:test';
import { fitHereViolations, restoreFitHereMeals } from '../src/modules/itineraries/services/itinerary-fit-here-validation';

const at = (minute: number) => new Date(Date.UTC(1970, 0, 1, Math.floor(minute / 60), minute % 60));
const row = (type: number, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  item_type: type, hotspot_start_time: at(start), hotspot_end_time: at(end), ...extra,
});
const meal = row(3, 780, 825, { allow_break_hours: 1, via_location_name: 'Lunch Break' });
const parse = (range: string) => {
  const [start, end] = range.split(' - ').map(time => {
    const [hour, minute] = time.split(':').map(Number);
    return at(hour * 60 + minute);
  });
  return { start, end };
};
const slot = (type: number, start: number, end: number, id = 0, label = '', extra = {}) =>
  ({ type, start, end, id, label, meal: false, via: false, manual: false, ...extra });
const lunch = slot(3, 780, 825, 0, 'Lunch Break', { meal: true });
const selected = slot(4, 825, 870, 483);
const fixed = slot(4, 720, 748, 484, '', { manual: true });
const via = slot(3, 700, 710, 101, 'Required via', { via: true });
const saved = [via, fixed, lunch, slot(4, 917, 1007, 742), slot(5, 1060, 1080), slot(6, 1080, 1080)];
const valid = [via, fixed, lunch, selected, slot(4, 920, 1010, 742), slot(5, 1070, 1090), slot(6, 1090, 1090)];
const options = {
  selected: 483, deadline: 1200, mandatory: new Set([742]),
  activities: [{ start: 727, end: 746, id: 484 }],
  hours: new Map([
    [483, { closed: false, windows: [{ start: 540, end: 1020 }] }],
    [742, { closed: false, windows: [{ start: 540, end: 1020 }] }],
  ]),
  names: new Map([[483, 'Echo Point'], [484, 'Photo view point'], [742, 'Botanical Garden Munnar']]),
};

test('rejects the Munnar schedule that misses lunch and pushes an existing visit beyond closing', () => {
  const proposal = [...valid.filter(item => item !== lunch && item !== selected && item.id !== 742),
    slot(4, 787, 832, 483), slot(4, 942, 1032, 742)];
  assert.deepEqual(fitHereViolations(saved, proposal, options), [
    'This position does not preserve Lunch Break (13:00â€“13:45).',
    'Botanical Garden Munnar (15:42â€“17:12) is outside its permitted opening hours.',
  ]);
});

test('accepts a feasible exact insertion with the saved meal, fixed commitment, vias and hotel transfer', () => {
  assert.deepEqual(fitHereViolations(saved, valid, options), []);
  const withGap = [row(4, 748, 780), row(4, 825, 870)];
  assert.equal(restoreFitHereMeals(withGap, [meal], parse)[1].via_location_name, 'Lunch Break');
  const crossesLunch = [row(3, 769, 798), row(4, 798, 825)];
  assert.deepEqual(restoreFitHereMeals(crossesLunch, [meal], parse), crossesLunch);
});

test('rejects travel overlaps, duplicate insertion, dropped protected stops and missed reporting', () => {
  const unsafe = [lunch, slot(3, 810, 836), selected, selected, slot(5, 1190, 1210), slot(6, 1210, 1210)];
  const issues = fitHereViolations(saved, unsafe, options).join(' ');
  for (const part of ['exactly once', 'Required via', 'saved commitment at Photo view point', 'Botanical Garden Munnar',
    'saved activity at Photo view point', 'exceeds the 20:00 route cutoff', 'overlaps Lunch Break']) assert.ok(issues.includes(part), part);
});

test('enforces individual windows and last entry for the whole visit', () => {
  const morningAndEvening = new Map(options.hours).set(742, { closed: false, windows: [
    { start: 420, end: 720, lastEntry: 700 }, { start: 960, end: 1080, lastEntry: 1020 },
  ] });
  assert.match(fitHereViolations(saved, valid, { ...options, hours: morningAndEvening }).join(' '), /Botanical Garden.*outside/);
  const evening = valid.map(item => item.id === 742 ? { ...item, start: 960, end: 1050 } : item);
  assert.deepEqual(fitHereViolations(saved, evening, { ...options, hours: morningAndEvening }), []);
});
