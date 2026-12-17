import type { Prisma } from '@prisma/client';
import { dailyKmLimit } from '../engines/helpers/strict-daily-km.helper';
import { findTerminalTravelAndOvernightRows } from '../engines/helpers/terminal-route-pair.helper';
import type { RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { commitmentConflict } from './smart-add-planner';
import type { SavedDay } from './daily-optimization.types';
import { loadSettings } from './whole-trip-settings';
import type { TripAdvisorContextService } from './trip-advisor-context';
import { approvedVenueRestrictions, type IntelligenceEntry, type DestinationIntelligenceService } from './destination-intelligence.service';
import { useReviewedHours } from './destination-stay.service';

export async function tripRules(db: Prisma.TransactionClient, intelligence: DestinationIntelligenceService) {
  const [settings, restrictions, versions, config] = await Promise.all([
    db.dvi_global_settings.findFirst({ where: { deleted: 0 }, orderBy: { global_settings_ID: 'asc' },
      select: { itinerary_distance_limit: true } }),
    approvedVenueRestrictions(db),
    db.dvi_destination_intelligence_versions.findMany({ where: { active_key: { not: null } },
      orderBy: { id: 'asc' }, select: { destination: true, id: true } }),
    loadSettings(db),
  ]);
  const entries = new Map<number, IntelligenceEntry>();
  for (const version of versions) for (const rule of (await intelligence.current(version.destination, db)).approved) {
    entries.set(rule.id, rule);
  }
  const maxKm = dailyKmLimit(settings?.itinerary_distance_limit);
  return { restrictions, entries, maxKm, ...config };
}

export function tripScope(trip: Awaited<ReturnType<TripAdvisorContextService['load']>>, rules: Awaited<ReturnType<typeof tripRules>>) {
  return { trip, days: new Set(trip.context.travelDays.map(f => f.day)), restrictions: rules.restrictions };
}

export function protectedDeadline(day: SavedDay) {
  if (!day.departureKind || day.departure === null) return day.deadline;
  // Same reporting rule as TimelineBuilder. A saved cutoff can already include this lead.
  const lead = day.departureKind === 'flight' ? 120 : day.departureKind === 'train' ? 60 : 0;
  return Math.min(day.deadline, day.departure - lead);
}

export function tripDay(day: SavedDay, rules: Awaited<ReturnType<typeof tripRules>>) {
  const current = useReviewedHours({ ...day, deadline: protectedDeadline(day) }, rules.entries);
  return { ...current, candidates: current.candidates.map(c => {
    const rule = rules.places.get(c.id);
    if (!rule) return c;
    return { ...c, hours: rule.bookingRequired && !c.bookedAdmission ? 'admission-unverified' as const : c.hours,
      windows: c.windows.map(w => rule.lastEntry === null ? w : { ...w, lastEntry: Math.min(w.lastEntry ?? w.end, rule.lastEntry) }) };
  }) };
}

/** Only join two halves of the same terminal drive when the exact ordered lunch and hotel timestamps agree. */
export function tripCommitment(day: SavedDay, timeline: RebuildRows['timeline']) {
  const rows = timeline.filter(r => r.itinerary_route_ID === day.routeId && r.status === 1 && !r.deleted)
    .sort((a,b) => a.hotspot_order! - b.hotspot_order!);
  const tail = rows.slice(-4);
  if (!day.departureKind && day.lunch && tail.map(r => r.item_type).join() === '5,3,5,6' &&
      rows.filter(r => r.item_type === 5).length === 2 && findTerminalTravelAndOvernightRows(rows, 0) &&
      tail.every(row => row.hotspot_start_time && row.hotspot_end_time) && tail[0].hotspot_end_time!.getTime() === tail[1].hotspot_start_time!.getTime() &&
      tail[1].hotspot_end_time!.getTime() === tail[2].hotspot_start_time!.getTime()) {
    return commitmentConflict(day, rows.filter(r => r !== tail[2]));
  }
  return commitmentConflict(day, rows);
}
