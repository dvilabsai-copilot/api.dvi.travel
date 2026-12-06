import { createHash } from 'node:crypto';
import { officialHotspotSource, overlapOpeningWindows } from './automatic-hotspot-official-sources';
import type { PreviewWindow, VisitPreference } from './automatic-hotspot-preview.optimizer';

export type ApprovedStop = { id: number; alternateId?: number; preference?: VisitPreference };

export type HoursRule = {
  weekdays: number[];
  date: string | null;
  from: string | null;
  through: string | null;
  closed: boolean;
  start: string | null;
  end: string | null;
  lastEntry: string | null;
  source: string;
};

export type TimingEvidence = {
  windows: PreviewWindow[];
  publishedWindows: PreviewWindow[];
  sources: string[];
  note: string;
  closed?: boolean;
  rules?: HoursRule[];
};

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalized(value?: string | null) {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function hotspotRouteKey(origin?: string | null, destination?: string | null) {
  return hash([normalized(origin), normalized(destination)]);
}

export function hotspotVenueKey(venue: { name: string; location: string; address: string }) {
  return hash([normalized(venue.name), normalized(venue.location), normalized(venue.address)]);
}

export function isPreviewDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

export function previewMinutes(value: string | null | undefined): number | undefined {
  if (!value || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}

export function validatedHoursRules(id: number, values: unknown): HoursRule[] {
  if (!Array.isArray(values)) return [];
  return values.slice(0, 40).flatMap((value: HoursRule) => {
    if (!value || typeof value !== 'object' || typeof value.closed !== 'boolean') return [];
    const { date, from, through, weekdays, closed } = value;
    const source = officialHotspotSource(id, value.source);
    const start = previewMinutes(value.start);
    const end = previewMinutes(value.end);
    const lastEntry = previewMinutes(value.lastEntry);
    if (!source || !Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6) ||
        (date !== null && (!isPreviewDate(date) || weekdays.length > 0 || from !== null || through !== null)) ||
        (date === null && weekdays.length === 0) || (from !== null && !isPreviewDate(from)) ||
        (through !== null && !isPreviewDate(through)) || (from && through && from > through) ||
        (!closed && (start == null || end == null || start >= end ||
          (value.lastEntry !== null && (lastEntry == null || lastEntry < start || lastEntry > end))))) return [];
    return [{ date, from, through, weekdays: [...new Set(weekdays)], closed, source,
      start: closed ? null : value.start, end: closed ? null : value.end, lastEntry: closed ? null : value.lastEntry }];
  });
}

export function matchingHours(rules: HoursRule[], date: string): TimingEvidence | undefined {
  const weekday = new Date(date).getUTCDay();
  const exact = rules.filter(rule => rule.date === date);
  const recurring = rules.filter(rule => !rule.date && rule.weekdays.includes(weekday) &&
    (!rule.from || rule.from <= date) && (!rule.through || date <= rule.through));
  const active = exact.length ? exact : recurring;
  if (!active.length) return;
  const sources = [...new Set(active.map(rule => rule.source))];
  if (active.some(rule => rule.closed)) {
    return { windows: [], publishedWindows: [], sources, closed: true,
      note: exact.length ? 'The official venue schedule marks this date closed.' : 'The official venue schedule marks this weekday closed.' };
  }
  const bySource = new Map<string, PreviewWindow[]>();
  for (const rule of active) {
    const window = { start: previewMinutes(rule.start)!, end: previewMinutes(rule.end)!, lastEntry: previewMinutes(rule.lastEntry) };
    bySource.set(rule.source, [...(bySource.get(rule.source) ?? []), window]);
  }
  const [first, ...others] = bySource.values();
  const windows = others.reduce(overlapOpeningWindows, first);
  return { windows, publishedWindows: windows, sources,
    note: windows.length ? 'The verified official opening hours apply on this date.' : 'The official opening windows do not overlap.' };
}

export function approvedStops(value: unknown): ApprovedStop[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 14) return;
  const ids = new Set<number>();
  const steps: ApprovedStop[] = [];
  for (const step of value as ApprovedStop[]) {
    if (!step || typeof step !== 'object' || (step.preference && !['morning', 'evening'].includes(step.preference))) return;
    for (const id of [step.id, ...(step.alternateId === undefined ? [] : [step.alternateId])]) {
      if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 || ids.has(id)) return;
      ids.add(id);
    }
    steps.push({ id: step.id, ...(step.alternateId !== undefined ? { alternateId: step.alternateId } : {}),
      ...(step.preference ? { preference: step.preference } : {}) });
  }
  return steps;
}
