import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { LUNCH_LABEL } from '../engines/helpers/timeline-lunch-policy';
import type { IntelligenceEntry } from './destination-intelligence.service';
import { sightseeingOperatingWindows } from './sightseeing-operating-windows';

type ClockPair = { start: number; end: number };
type Segment = ClockPair & { type: number; id: number; label: string; meal: boolean; via: boolean; manual: boolean };
type PreviewRow = {
  item_type?: number; type?: string; hotspot_ID?: number; locationId?: number; hotspotId?: number;
  via_location_name?: string | null; text?: string; name?: string; allow_via_route?: number;
  allow_break_hours?: number; hotspot_plan_own_way?: number;
  hotspot_start_time?: Date | string | null; hotspot_end_time?: Date | string | null;
  timeRange?: string; time?: string; removed?: boolean; isRemoved?: boolean;
};
type ParseRange = (value: string) => { start: Date | null; end: Date | null };
type OpeningHours = Pick<ReturnType<typeof sightseeingOperatingWindows>, 'windows' | 'closed'>;

const active = { deleted: 0, status: 1 };
const dayMinutes = 1440;
const clock = (value?: Date | string | null) => {
  if (!value) return NaN;
  const date = new Date(value);
  return (date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60);
};
const sameTime = (a: ClockPair, b: ClockPair) => a.start === b.start && a.end === b.end;
const overlaps = (a: ClockPair, b: ClockPair) => a.start < b.end && b.start < a.end;
const timeLabel = (minutes: number) => {
  if (!Number.isFinite(minutes)) return 'unknown time';
  const minute = Math.floor(minutes) % dayMinutes;
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
};
const rangeLabel = (period: ClockPair) => `${timeLabel(period.start)}â€“${timeLabel(period.end)}`;
const labels: Record<number, string> = { 1: 'Start or rest', 2: 'Transfer or rest', 3: 'Travel', 4: 'Visit', 5: 'Hotel transfer', 6: 'Hotel check-in', 7: 'Departure transfer' };
const rowTypes: Record<string, number> = { refreshment: 1, travel: 3, attraction: 4, checkin: 6, hotel: 6, break: 3, waiting: 3 };
export const isFitHereMeal = (row: PreviewRow) =>
  [LUNCH_LABEL.toLowerCase(), 'dinner break'].includes(String(row.via_location_name || row.text || row.name || '').trim().toLowerCase());

function segment(row: PreviewRow, parseRange?: ParseRange, startOfDay = 0, overnight = false): Segment {
  const range = row.timeRange || row.time;
  const parsed = range && parseRange ? parseRange(range) : null;
  const localStart = clock(parsed?.start ?? row.hotspot_start_time), localEnd = clock(parsed?.end ?? row.hotspot_end_time);
  const start = overnight && localStart < startOfDay ? localStart + dayMinutes : localStart;
  const end = localEnd + (start >= dayMinutes || localEnd < localStart ? dayMinutes : 0);
  const type = Number(row.item_type) || rowTypes[(row.type ?? '').toLowerCase()] || 0;
  return { type, id: Number(row.hotspot_ID || row.locationId || row.hotspotId) || 0,
    label: (row.via_location_name || row.text || row.name || labels[type] || 'Timeline item').trim(),
    meal: isFitHereMeal(row), via: row.allow_via_route === 1, manual: row.hotspot_plan_own_way === 1, start, end };
}

export function restoreFitHereMeals<T extends PreviewRow>(proposed: T[], saved: PreviewRow[], parse: ParseRange): T[] {
  const additions: T[] = [];
  const occupied = proposed.filter(row => !row.removed && !row.isRemoved).map(row => segment(row, parse));
  for (const row of saved.filter(isFitHereMeal)) {
    const meal = segment(row);
    if (!Number.isFinite(meal.start) || meal.end <= meal.start ||
      occupied.some(item => item.meal && item.label === meal.label && sameTime(meal, item)) ||
      occupied.some(item => item.end > item.start && overlaps(item, meal))) continue;
    additions.push({ ...row, type: 'break', text: meal.label,
      timeRange: `${timeLabel(meal.start)} - ${timeLabel(meal.end)}` } as T);
  }
  return additions.length ? [...proposed, ...additions].sort((a, b) => segment(a, parse).start - segment(b, parse).start) : proposed;
}

export function fitHereViolations(saved: Segment[], proposed: Segment[], options: {
  selected: number; deadline: number; mandatory: ReadonlySet<number>; activities: (ClockPair & { id: number })[];
  hours: ReadonlyMap<number, OpeningHours>; names: ReadonlyMap<number, string>;
}) {
  const errors = new Set<string>();
  const name = (row: Segment) => row.type === 4 ? options.names.get(row.id) || row.label : row.label;
  const visits = proposed.filter(row => row.type === 4);
  if (visits.filter(row => row.id === options.selected).length !== 1) errors.add('The requested visit must appear exactly once in the proposed schedule.');
  for (const row of saved.filter(item => item.meal || item.via || (item.type === 4 && (item.manual || options.mandatory.has(item.id))))) {
    const present = row.meal ? proposed.some(item => item.meal && item.label === row.label && sameTime(item, row)) :
      row.via ? proposed.some(item => item.via && item.label === row.label && item.id === row.id) :
        visits.some(item => item.id === row.id && (!row.manual || sameTime(item, row)));
    if (!present) errors.add(row.meal ? `This position does not preserve ${row.label} (${rangeLabel(row)}).` :
      `This position does not preserve the saved commitment at ${name(row)}.`);
  }
  for (const row of saved.filter(item => [5, 6, 7].includes(item.type))) {
    if (!proposed.some(item => item.type === row.type)) errors.add(`The proposed schedule is missing the ${labels[row.type].toLowerCase()}.`);
  }
  for (const activity of options.activities) {
    if (!visits.some(item => item.id === activity.id && item.start <= activity.start && item.end >= activity.end)) {
      errors.add(`This position conflicts with the saved activity at ${options.names.get(activity.id) ?? 'a scheduled hotspot'} (${rangeLabel(activity)}).`);
    }
  }
  for (const row of proposed) {
    if (!Number.isFinite(row.start) || !Number.isFinite(row.end) || (row.type === 4 && row.end <= row.start)) {
      errors.add(`${name(row)} has an incomplete time in the proposed schedule.`);
      continue;
    }
    if (row.end > options.deadline) errors.add(`The proposed schedule exceeds the ${timeLabel(options.deadline)} route cutoff.`);
    if (row.type !== 4) continue;
    const hours = options.hours.get(row.id);
    if (hours?.closed || (hours?.windows.length && !hours.windows.some(window =>
      row.start >= window.start && row.end <= window.end && row.start <= (window.lastEntry ?? window.end)))) {
      errors.add(`${name(row)} (${rangeLabel(row)}) is outside its permitted opening hours.`);
    } else if (!hours?.windows.length && !saved.some(item => item.type === 4 && item.id === row.id && sameTime(row, item))) {
      errors.add(`Opening hours for ${name(row)} could not be confirmed for this visit.`);
    }
  }
  let previous: Segment | undefined;
  for (const row of proposed.filter(item => item.end > item.start).sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (previous && row.start < previous.end) errors.add(`${name(row)} (${rangeLabel(row)}) overlaps ${name(previous)} (${rangeLabel(previous)}).`);
    if (!previous || row.end > previous.end) previous = row;
  }
  return [...errors];
}

export async function readFitHereSchedule(tx: Prisma.TransactionClient, planId: number, routeId: number) {
  const where = { itinerary_plan_ID: planId, itinerary_route_ID: routeId, ...active };
  return tx.dvi_itinerary_route_hotspot_details.findMany({ where });
}

export async function assertFitHereSchedule(tx: Prisma.TransactionClient, input: {
  planId: number; routeId: number; selected: number; saved: PreviewRow[]; proposed: PreviewRow[]; parse?: ParseRange;
}) {
  const { planId, routeId, selected, saved, proposed, parse } = input;
  const ids = [...new Set([...saved, ...proposed].map(row => segment(row)).filter(row => row.type === 4 && row.id > 0).map(row => row.id))];
  const filter = { hotspot_ID: { in: ids }, ...active };
  const [route, activities, venues, hours, verified, intelligence] = await Promise.all([
    tx.dvi_itinerary_route_details.findFirst({ where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, ...active } }),
    tx.dvi_itinerary_route_activity_details.findMany({ where: { itinerary_plan_ID: planId, itinerary_route_ID: routeId, ...active } }),
    tx.dvi_hotspot_place.findMany({ where: filter, select: { hotspot_ID: true, hotspot_name: true, hotspot_location: true, hotspot_address: true } }),
    tx.dvi_hotspot_timing.findMany({ where: filter }),
    tx.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: ids }, recheck_at: { gt: new Date() } } }),
    tx.dvi_destination_intelligence_versions.findMany({ where: { active_key: { not: null } }, select: { entries: true } }),
  ]);
  const start = clock(route?.route_start_time), end = clock(route?.route_end_time), date = route?.itinerary_route_date?.toISOString().slice(0, 10);
  const overnight = end < start;
  const violations = date && Number.isFinite(start) && Number.isFinite(end) ?
    fitHereViolations(saved.map(row => segment(row, undefined, start, overnight)),
      proposed.filter(row => !row.removed && !row.isRemoved).map(row => segment(row, parse, start, overnight)), {
        selected, deadline: overnight ? end + dayMinutes : end,
        activities: activities.map(row => ({ id: row.hotspot_ID, start: clock(row.activity_start_time), end: clock(row.activity_end_time) })),
        mandatory: new Set(intelligence.flatMap(row => (row.entries as unknown as IntelligenceEntry[]).filter(entry => entry.mustVisit === true).map(entry => entry.id))),
        hours: new Map(venues.map(venue => [venue.hotspot_ID, sightseeingOperatingWindows(venue,
          hours.filter(row => row.hotspot_ID === venue.hotspot_ID), date, verified.find(row => row.hotspot_id === venue.hotspot_ID))])),
        names: new Map(venues.map(venue => [venue.hotspot_ID, venue.hotspot_name ?? `Hotspot ${venue.hotspot_ID}`])),
      }) : ['The saved route has no valid date or travel cutoff.'];
  if (violations.length) throw new ConflictException({ code: 'FIT_HERE_SCHEDULE_CONFLICT', message: violations.join(' '), violations });
}
