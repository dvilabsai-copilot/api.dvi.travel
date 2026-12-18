import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { readApprovedRebuildRows } from '../engines/helpers/approved-hotspot-rebuild';
import { normaliseViaSelectedHotspotIds } from '../utils/via-selected-hotspot-mode';
import { readSightseeingCatalogue, type DailyOptimizationContextService } from './daily-optimization-context';
import { admissionUnconfirmed, arrivalPolicy } from './daily-optimization-scheduler';
import type { Candidate, SavedDay } from './daily-optimization.types';
import { cityKey, destinationJson } from './destination-intelligence.service';
import { destinationStayIndexes } from './destination-stay.service';
import { approvalHash, type protectedItineraryState, quoteVenuePrices, staySmartAddEnabled } from './itinerary-approval-state';
import { assertApprovalEndpoints, previewRows } from './itinerary-approval.service';
import { isTerminalLocation } from './same-city-cross-day-optimizer.shared';
import { commitmentConflict } from './smart-add-planner';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { arrangementsEnabled, changesPolicy, type Policy } from './smart-arrangement';
import type { TripAdvisorContextService } from './trip-advisor-context';
import { tripPoint } from './trip-advisor-road';
import { tripDay } from './whole-trip-policy';

export type StayQuery = {
  mode?: 'stay' | 'day'; sessionId?: number; search?: string; offset?: number; limit?: number;
};
type State = Awaited<ReturnType<typeof protectedItineraryState>>;
type DateRoute = { from: string; to: string; date: string | null };
const expired = () => new ConflictException('The stay changed or expired. Reopen Smart Add.');
const lifetime = 15 * 60_000;

export function stayIndexes(days: DateRoute[], anchor: number, mode: 'stay' | 'day') {
  const current = days[anchor];
  if (!current?.date) throw expired();
  const city = cityKey(isTerminalLocation(current.to) ? current.from : current.to);
  if (mode === 'day' || !city) return [anchor];
  const indexes = new Set(destinationStayIndexes(days, anchor));
  // A return to the same city after a missing date or a disconnected transfer is another stay.
  const connected = (a: DateRoute, b: DateRoute) => a.date && b.date &&
    Date.parse(b.date) - Date.parse(a.date) === 86400000 &&
    cityKey(a.to) === city && cityKey(b.from) === city;
  let first = anchor, last = anchor;
  while (indexes.has(first - 1) && connected(days[first - 1], days[first])) first--;
  while (indexes.has(last + 1) && connected(days[last], days[last + 1])) last++;
  if (last - first >= 12) throw new BadRequestException('Choose a stay of at most 12 travel days.');
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

type InventoryDay = { day: SavedDay; protectedBy: string[] };
type Before = ReturnType<typeof previewRows>[number];
type StayBaseline = Omit<Before, 'entry' | 'parking'> & Partial<Pick<Before, 'entry' | 'parking'>> & {
  routeId: number; start: number; spareMinutes: number | null; protectedBy: string[]; corridorWarning?: string;
  controls: (Policy['controls'][number] & { name: string })[];
};
type AvailabilityCode = 'protected' | 'closed' | 'pin' | 'admission' | 'duration' | 'hours' | 'window' | 'unchecked' | 'earlier';
export const earlierAllowed = (day: SavedDay) => day.day > 1 && day.arrival == null && !day.departureKind && !day.fixed.length &&
  day.sightseeingAllowed && day.vehicle === 'active' && day.start > 300 && !day.blockers.length;
function availability({ day, protectedBy }: InventoryDay, c: Candidate, hasPin: boolean) {
  const info = { day: day.day, routeId: day.routeId, date: day.date, entranceId: c.id,
    membership: c.membership, duration: c.duration, windows: c.windows, hours: c.hours,
    pin: c.routingHold ? 'review' : hasPin ? 'available' : 'missing' } as const;
  const result = (code: AvailabilityCode, reason: string) => ({ ...info, code, reason, requestable: code === 'unchecked' || code === 'earlier' });
  if (protectedBy.length) return result('protected', protectedBy[0]);
  if (c.hours === 'closed') return result('closed', 'Closed on this date.');
  if (info.pin !== 'available') return result('pin', 'The entrance needs a verified map pin.');
  if (admissionUnconfirmed(c)) return result('admission', 'Admission or a reservation needs confirmation.');
  if (!c.duration || c.duration < 1) return result('duration', 'Visit duration is missing.');
  if (c.hours === 'unknown' || !c.windows.length) return result('hours', 'Opening hours are unknown.');
  const target = arrivalPolicy(day).target;
  const fits = (from: number) => c.windows.some(w => {
    const start = Math.max(from, w.start);
    return start <= (w.lastEntry ?? w.end) && start + c.duration! <= Math.min(target, w.end);
  });
  if (!fits(day.start)) return earlierAllowed(day) && fits(300)
    ? result('earlier', 'An earlier departure would be required. Check pickup availability separately.')
    : result('window', 'No full visit window between departure and the arrival target.');
  return result('unchecked', 'Opening window available. Driving time and combined fit still need checking.');
}

// Keep the physical venue as the selector key and preserve the actual entrance on each date.
// Never combine one entrance's hours with a different entrance's map pin.
export function stayCatalogue(days: InventoryDay[], occupied: Set<number>, excluded: Set<number>,
  pins: ReadonlySet<number>) {
  type Slot = ReturnType<typeof availability>;
  const venues = new Map<number, { id: number; name: string; type: string; priority: number; availability: Slot[] }>();
  for (const item of days) {
    const seen = new Map<number, Slot>();
    for (const candidate of item.day.candidates) {
      const id = venueKey(candidate.id);
      if (occupied.has(id) || excluded.has(id) || candidate.venueScheduledElsewhere) continue;
      const slot = availability(item, candidate, pins.has(candidate.id));
      const prior = seen.get(id);
      if (!prior || Number(slot.requestable) > Number(prior.requestable) ||
        (prior.requestable === slot.requestable && (candidate.id === id ||
          (prior.entranceId !== id && candidate.id < prior.entranceId)))) seen.set(id, slot);
      if (!venues.has(id) || candidate.id === id) {
        venues.set(id, { id, name: candidate.name, type: candidate.type, priority: candidate.priority,
          availability: venues.get(id)?.availability ?? [] });
      }
    }
    for (const [id, slot] of seen) venues.get(id)!.availability.push(slot);
  }
  return [...venues.values()].map(v => ({ ...v, requestable: v.availability.some(a => a.requestable) }))
    .sort((a, b) => Number(b.requestable) - Number(a.requestable) ||
      (a.priority || 9999) - (b.priority || 9999) || a.id - b.id);
}

export const policyHash = (policy: Policy) => approvalHash([policy.rules.settings, policy.rules.maxKm,
  [...policy.rules.places].sort(([a],[b]) => a-b), [...policy.rules.entries].sort(([a],[b]) => a-b),
  [...policy.rules.restrictions].sort(([a],[b]) => a-b), process.env.DVI_DAILY_ADMISSION_REQUIRED_IDS,
  process.env.DVI_SIGHTSEEING_VENUE_ALIASES]);
export const routingHash = () => approvalHash([process.env.ROUTE_OPT_OSRM_TABLE_URL, process.env.OSRM_BASE_URL,
  process.env.ROUTE_OPT_OSRM_ROUTE_URL]);

export async function prepareStay(db: Prisma.TransactionClient, advisor: TripAdvisorContextService,
  contexts: DailyOptimizationContextService, scope: Scope, query: StayQuery, quote: string,
  state: State, plan: NonNullable<State['plan']>) {
  if (!staySmartAddEnabled()) throw new NotFoundException();
  const { planId, routeId, actor } = scope;
  const { mode = 'stay', offset = 0, limit = 25, sessionId } = query;
  const runs = db.dvi_destination_planning_runs;
  const key = { kind: 'smart-stay-v2', scope: quote, actor_id: actor };
  const prior = sessionId ? await runs.findFirst({ where: { ...key, id: sessionId,
    created_at: { gt: new Date(Date.now() - lifetime) } },
    select: { id: true, created_at: true, context_hash: true } }) : null;
  if (sessionId && !prior) throw expired();
  const trip = await advisor.load(quote);
  if (trip.planId !== planId) throw expired();
  const facts = trip.context.travelDays;
  const indexes = stayIndexes(facts, trip.endpointSources.findIndex(e => e.routeId === routeId), mode);
  const rows = await readApprovedRebuildRows(db, planId, state.routes.map(r => r.itinerary_route_ID));
  const baseline = approvalHash([state.hash, rows]);
  const [policy, catalogue] = await Promise.all([changesPolicy(db, state, rows.timeline), readSightseeingCatalogue(db)]);
  const occupied = new Set(policy.controls.map(c => venueKey(c.id)));
  const viaRoutes = new Set<number>();
  for (const r of state.routes.filter(r => r.status === 1 && !r.deleted)) {
    const via = normaliseViaSelectedHotspotIds(r.via_selected_hotspot_ids);
    if (via.length) viaRoutes.add(r.itinerary_route_ID);
    via.forEach(id => occupied.add(venueKey(id)));
    // Older quotes may have JSON strings in place of arrays.
    if (typeof r.excluded_hotspot_ids === 'string') {
      let ids: unknown;
      try { ids = JSON.parse(r.excluded_hotspot_ids); } catch { throw expired(); }
      if (!Array.isArray(ids)) throw expired();
      ids.forEach(id => policy.excluded.add(venueKey(Number(id))));
    }
  }
  for (const fact of facts) {
    fact.savedActivities.forEach(activity => occupied.add(venueKey(activity.hotspotId)));
    for (const row of fact.timeline) if (row.kind === 'hotspot visit' && row.hotspotId) occupied.add(venueKey(row.hotspotId));
  }
  const days: InventoryDay[] = [];
  const canSwap = arrangementsEnabled();
  const beforeDays: StayBaseline[] = [];
  for (const index of indexes) {
    const fact = facts[index], route = trip.endpointSources[index]?.routeId;
    const saved = state.routes.find(r => r.itinerary_route_ID === route && r.status === 1 && !r.deleted);
    if (!saved || saved.itinerary_route_date?.toISOString().slice(0, 10) !== fact.date || fact.day !== index + 1) throw expired();
    const input = await contexts.load(quote, index + 1, undefined, [], undefined, undefined, true, trip, [],
      { catalogue, restrictions: policy.rules.restrictions }, plan.transport_trip_type !== 'transfer');
    if (!input.inventory || input.planId !== planId || input.day.routeId !== route ||
      input.day.date !== fact.date || input.day.savedDate !== fact.date) throw expired();
    const day = tripDay({ ...input.day, candidates: input.inventory }, policy.rules);
    const protectedBy = [...day.blockers];
    if (plan.transport_trip_type === 'transfer') protectedBy.push('Transfer only. Sightseeing is protected.');
    if (viaRoutes.has(route)) protectedBy.push('This day has explicitly selected via stops.');
    if (!day.sightseeingAllowed) protectedBy.push('This day does not permit sightseeing.');
    const conflict = commitmentConflict(day, rows.timeline);
    if (conflict) protectedBy.push(conflict);
    let routeOnly = false;
    try { routeOnly = assertApprovalEndpoints(day, fact, plan.itinerary_preference, 'smart-add'); }
    catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      protectedBy.push(error.message);
    }
    days.push({ day, protectedBy });
    const names = new Map(day.candidates.map(c => [c.id, c.name]));
    const controls = policy.controls.filter(c => c.route === route).map(c => {
      const locked = !canSwap || !!protectedBy.length || c.locked || !c.auto || day.fixed.some(f => f.id === c.id);
      return { ...c, name: names.get(c.id) ?? 'Hotspot #' + c.id, locked };
    });
    const [before] = previewRows(rows, [{ day, policy: arrivalPolicy(day), routeOnly, warnings: day.warnings }],
      names, { fleet: state.fleet });
    const { entry, parking, ...publicDay } = before;
    beforeDays.push({ ...publicDay, ...(scope.costs && { entry, parking }), routeId: route, start: day.start,
      spareMinutes: day.saved.arrival === null ? null : before.target - day.saved.arrival,
      corridorWarning: day.warnings.find(w => w.startsWith('Road corridor')), protectedBy, controls });
  }
  const pins = new Set(catalogue.filter(c => tripPoint(c.hotspot_latitude, c.hotspot_longitude)).map(c => c.hotspot_ID));
  const all = stayCatalogue(days, occupied, policy.excluded, pins);
  const search = query.search?.trim().toLowerCase() ?? '';
  const filtered = all.filter(c => c.name.toLowerCase().includes(search));
  const page = filtered.slice(offset, offset + limit);
  const galleryIds = (v: typeof all[number]) => [...new Set([v.id, ...v.availability.map(a => a.entranceId)])];
  const ids = new Set(days.flatMap(d => d.day.candidates.map(c => c.id)));
  const [prices, photos] = await Promise.all([quoteVenuePrices(db, [...ids]),
    db.dvi_hotspot_gallery_details.findMany({ where: { hotspot_ID: { in: page.flatMap(galleryIds) }, status: 1, deleted: 0 },
      select: { hotspot_ID: true, hotspot_gallery_name: true }, orderBy: { hotspot_gallery_details_id: 'asc' } })]);
  const snapshot = { version: 2, planId, routeId, mode, baseline, prices, canSwap,
    corridors: days.map(({day}) => ({ route: day.routeId, ids: day.candidates.filter(c => c.membership.includes('road-corridor')).map(c => c.id) })),
    routes: beforeDays.map(d => ({ routeId: d.routeId, date: d.date, protectedBy: d.protectedBy, controls: d.controls })),
    policy: policyHash(policy), routingConfig: routingHash(),
    evidence: approvalHash([days, all, catalogue.filter(c => ids.has(c.hotspot_ID))]),
    candidates: all.filter(c => c.requestable).map(c => ({ id: c.id, routes: c.availability.filter(a => a.requestable)
      .map(a => ({ routeId: a.routeId, entranceId: a.entranceId })) })) };
  const context_hash = approvalHash([actor, quote, snapshot]);
  if (prior && (prior.context_hash !== context_hash || prior.created_at.getTime() + lifetime <= Date.now())) throw expired();
  const run = prior ?? await runs.create({ data: { ...key, context_hash, snapshot: destinationJson(snapshot) },
    select: { id: true, created_at: true } });
  const response = { version: 2, mode, anchorRouteId: routeId, sessionId: run.id, baseline,
    expiresAt: new Date(run.created_at.getTime() + lifetime).toISOString(), beforeDays,
    total: all.length, matching: filtered.length, offset, limit, requestable: snapshot.candidates.length,
    candidates: page.map(v => ({ ...v, gallery: photos.filter(p => galleryIds(v).includes(p.hotspot_ID))
      .flatMap(p => p.hotspot_gallery_name ? [p.hotspot_gallery_name] : []).slice(0, 10) })),
    selectionLimit: 5, recommendedIds: snapshot.candidates.slice(0, 5).map(c => c.id),
    source: 'rules', actions: { compare: canSwap, confirm: false } };
  return { response, snapshot, policy, trip, rows, all, days };
}

export async function discoverStay(...args: Parameters<typeof prepareStay>) {
  return (await prepareStay(...args)).response;
}
