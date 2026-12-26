import { mandatoryLunch, timelineLunch } from './elastic-timeline';
import { randomUUID } from 'node:crypto';
import { elasticComparisonCards } from './elastic-comparison';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { admissionUnconfirmed, arrivalPolicy, loadDailyRoadContext } from './daily-optimization-scheduler';
import { bufferedRoadMinutes, sightseeingDriveMinutes } from './arrival-time-policy';
import { END, START, MAX_DRAFT_STOPS, venueRef, type DraftRoadContext } from './daily-optimization.types';
import { destinationJson } from './destination-intelligence.service';
import type { ElasticBoundary, ElasticDraft, ElasticPlanBlocker, ElasticPreviewDay, ElasticPreviewInput, ElasticPreviewResponse, ElasticQuickPickInput, ElasticQuickPickResponse, ElasticRetiming, ElasticSavedVisit } from './elastic-contract';
import { timingBounds, elasticBatchLimit, elasticContext, elasticDraftView, elasticOnly, elasticRequestInScope, readElasticDraft, type ElasticDraftState } from './elastic-draft';
import { elasticAtBounds, type ElasticBounds, type ElasticPart } from './elastic-policy';
import { legacyRequestSearch, searchLegacyDay } from './elastic-legacy-day';
import { solveElasticStay, type ElasticSequence, type ElasticVisit } from './elastic-stay-search';
import { approvalHash } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { policyHash, routingHash, type prepareStay } from './smart-stay';
import { tripDay } from './whole-trip-policy';
import { capacityBlocker, fixedOpeningGapReason, omissionReasons } from './elastic-option-evidence';
import type { SavedDay } from './daily-optimization.types';
import { explainElasticDetour, explainLegacyGroup, type StoredElasticDetour } from './elastic-detour';
import { canCheckRetainedLunch, retainedLunch } from './elastic-retained-lunch';

type Stay = Awaited<ReturnType<typeof prepareStay>>;
type InitialDay = { routeId: number; start: number; deadline: number };
export function elasticInitialDays(snapshot: unknown): InitialDay[] {
  return (snapshot as { routes?: InitialDay[] } | null)?.routes ?? [];
}
const duration = 15 * 60_000;
export const elasticPreviewKind = 'elastic-preview';
export const elasticStale = () => new ConflictException('The saved route or Smart Add draft changed. Check the selection again.');
export const elasticHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function parseElasticPreview(body: unknown): ElasticPreviewInput {
  if (!elasticOnly(body, ['version', 'stateHash', 'mode', 'alternatives', 'deeper', 'lunchOnly']) ||
      !Number.isSafeInteger(body.version) || Number(body.version) < 0 || !elasticHash(body.stateHash) ||
      (body.mode !== 'stay' && body.mode !== 'day') ||
      (body.alternatives !== undefined && typeof body.alternatives !== 'boolean') ||
      (body.deeper !== undefined && typeof body.deeper !== 'boolean') ||
      (body.lunchOnly !== undefined && typeof body.lunchOnly !== 'boolean') ||
      (body.lunchOnly === true && body.mode !== 'day')) throw new BadRequestException('Invalid Smart Add preview request.');
  return body as ElasticPreviewInput;
}

export function parseElasticQuickPick(body: unknown): ElasticQuickPickInput {
  if (!elasticOnly(body, ['version', 'stateHash', 'mode', 'count', 'search']) ||
      !Number.isSafeInteger(body.count) || Number(body.count) < 1 || Number(body.count) > 5 ||
      (body.search !== undefined && (typeof body.search !== 'string' || body.search.length > 80)))
    throw new BadRequestException('Invalid Smart Add quick pick.');
  const { count, search, ...proof } = body;
  return { ...parseElasticPreview(proof), count: count as number, ...(typeof search === 'string' && { search }) };
}

type PreviewResponse = ElasticPreviewResponse;
export type StoredOption = { option: PreviewResponse['options'][number]; parts: ElasticPart[] };
export type PreviewSnapshot = {
  response: PreviewResponse;
  planId: number;
  anchorRouteId: number;
  savedHash: string;
  contextHash: string;
  options: StoredOption[];
  detours?: StoredElasticDetour[];
};

export function retimableLegacyVisits(stay: Stay, routeId: number) {
  const route = stay.days.find(({ day }) => day.routeId === routeId);
  if (!route || route.protectedBy.length) return [];
  return stay.policy.controls.filter(control => {
    if (control.route !== routeId || control.locked || control.source !== 'unknown' ||
        stay.policy.excluded.has(venueKey(control.id))) return false;
    const venue = route.day.candidates.find(item => item.id === control.id);
    return venue && !venue.bookedAdmission && !venue.routingHold && !route.day.fixed.some(item => item.id === control.id) &&
      route.day.saved.stops.some(stop => stop.ref === venueRef(control.id) && stop.kind === 'visit' &&
        stop.start !== null && stop.end !== null && stop.end > stop.start);
  });
}

export function measuredLegacyRetiming(part: ElasticPart, visit: ElasticSavedVisit, entranceId: number): ElasticRetiming | undefined {
  const ref = venueRef(entranceId);
  const day = part.context.day;
  if (day.routeId !== visit.routeId) return;
  const saved = day.saved.stops.find(item => item.ref === ref && item.kind === 'visit');
  const stop = part.validation.proposed!.stops.find(item => item.ref === ref && item.kind === 'visit');
  if (!stop || !saved || saved.start === null || saved.end === null || saved.start === stop.start ||
      saved.end - saved.start !== stop.end - stop.start) return;
  return { rowId: visit.rowId, routeId: visit.routeId, name: stop.name,
    oldStart: saved.start, oldEnd: saved.end, start: stop.start, end: stop.end };
}

export function respectsRest(parts: (ElasticPart | null)[], savedDays: SavedDay[]) {
  const minimum = Number(process.env.ELASTIC_HOTEL_MIN_REST_MINUTES);
  if (!Number.isInteger(minimum) || minimum < 480 || minimum > 900) return true; // extensions disabled
  const changed = new Map(parts.flatMap(part => part ? [[part.context.day.day, part] as const] : []));
  return savedDays.every(day => {
    const previous = savedDays.find(saved => saved.day === day.day - 1);
    if (!previous || (!changed.has(day.day) && !changed.has(previous.day))) return true;
    const start = changed.get(day.day)?.context.day.start ?? day.start;
    const arrival = changed.get(previous.day)?.validation.proposed?.arrival ?? previous.saved.arrival;
    if (start === day.start && arrival === previous.saved.arrival) return true;
    return arrival === null || 1440 + start - arrival >= minimum;
  });
}

export async function prepareElasticSchedule(contexts: DailyOptimizationContextService, scope: Scope, quote: string, stay: Stay,
  draft: ElasticDraft, input: ElasticPreviewInput, deadline: number, fresh = false, ledger?: ElasticDraftState,
  baseline: InitialDay[] = [], retiming?: ElasticSavedVisit) {
  const legacy = retiming && retiming.routeId === scope.routeId
    ? retimableLegacyVisits(stay, scope.routeId).find(item => item.rowId === retiming.rowId)
    : undefined;
  if (retiming && !legacy) throw elasticStale();
  const scoped = stay.days.filter(({ day, protectedBy }) =>
    !protectedBy.length && ((!legacy && input.mode === 'stay') || day.routeId === scope.routeId));
  const wanted = new Set(draft.requests.map(item => item.venueId));
  const links = !legacy && !draft.keepAll ? (stay.replacementHistory ?? []).flatMap(group => {
    if (!scoped.some(({ day }) => day.routeId === group.routeId) ||
        !group.displaced.some(stop => wanted.has(stop.venueId) && !draft.confirmed?.includes(stop.venueId))) return [];
    return group.added.flatMap(stop => {
      if (wanted.has(stop.venueId) && !draft.confirmed?.includes(stop.venueId)) return [];
      const incumbent = stay.policy.controls.find(control => !control.locked && control.route === group.routeId &&
        venueKey(control.id) === stop.venueId);
      return incumbent ? [{ incumbent, group }] : [];
    });
  }) : [];
  const linkedRows = new Set(links.map(link => link.incumbent.rowId));
  const isManaged = (control: Stay['policy']['controls'][number]) =>
    control.source === 'elastic-manual' && draft.confirmed?.includes(venueKey(control.id));
  const movable = stay.policy.controls.filter(c => !c.locked && (c.auto || isManaged(c) || linkedRows.has(c.rowId)) &&
    scoped.some(({ day }) => day.routeId === c.route));
  if (legacy) movable.push(legacy);
  const linkedDisplaced = links.flatMap(({ group }) => group.displaced);
  const linkedDisplacedIds = new Set(linkedDisplaced.map(stop => stop.venueId));
  const displaced = (ledger?.displaced ?? []).filter(item => !wanted.has(item.venueId) && !stay.policy.excluded.has(item.venueId) &&
    !stay.policy.controls.some(control => venueKey(control.id) === item.venueId) &&
    scoped.some(({ day }) => day.routeId === item.routeId));
  const preferred = [...new Set([...movable.map(item => item.id), ...displaced.map(item => item.entranceId),
    ...linkedDisplaced.map(item => item.entranceId),
    ...stay.all.filter(item => wanted.has(item.id)).flatMap(item => item.availability.map(slot => slot.entranceId))])];
  const contextsByRoute = new Map<number, { context: DraftRoadContext; bounds: ElasticBounds }>();
  let incomplete = false;
  for (const { day: original, graph } of scoped) {
    if (Date.now() >= deadline) { incomplete = true; break; }
    const corridor = stay.snapshot.corridors.find(value => value.route === original.routeId)?.ids;
    const loaded = await contexts.load(quote, original.day, undefined, preferred, undefined, undefined, true,
      stay.trip, preferred, undefined, corridor);
    if (loaded.planId !== scope.planId || loaded.day.routeId !== original.routeId || loaded.day.date !== original.date) throw elasticStale();
    const raw = tripDay(loaded.day, stay.policy.rules);
    const timelineEdits = draft.timeline?.filter(edit => edit.routeId === raw.routeId);
    const base = timelineEdits?.length ? { ...raw, timelineEdits } : raw;
    const legacyStop = legacy && base.saved.stops.find(stop => stop.kind === 'visit' && stop.ref === venueRef(legacy.id));
    if (legacy && (!legacyStop || legacyStop.start === null || legacyStop.end === null || legacyStop.end <= legacyStop.start ||
        base.fixed.some(item => item.id === legacy.id) || !base.candidates.some(item => item.id === legacy.id &&
          !item.bookedAdmission && !item.routingHold))) throw elasticStale();
    if (legacy && legacyStop?.start != null && legacyStop.end != null) {
      const duration = legacyStop.end - legacyStop.start;
      base.candidates = base.candidates.map(item => item.id === legacy.id ? { ...item, duration } : item);
    }
    const locked = stay.policy.controls.filter(control => control.route === base.routeId && control.rowId !== legacy?.rowId &&
      (control.locked || (!control.auto && !isManaged(control) && !linkedRows.has(control.rowId))));
    const fixed = locked.flatMap(row => {
      const originalStop = base.saved.stops.find(stop => stop.ref === 'h' + row.id && stop.kind === 'visit');
      if (!originalStop || originalStop.start === null || originalStop.end === null) return [];
      return [{ ...originalStop, start: originalStop.start, end: originalStop.end, id: row.id }];
    });
    const fixedRefs = new Set(fixed.map(stop => stop.ref));
    const day = { ...base, fixed: [...base.fixed, ...fixed].sort((a,b) => a.start - b.start),
      saved: { ...base.saved, stops: base.saved.stops.map(stop => fixedRefs.has(stop.ref) ? { ...stop, kind: 'fixed' as const } : stop) } };
    const context = await loadDailyRoadContext(timelineLunch(day, day.start, day.deadline), fresh, { stayGraph: graph ?? 'auto', smartAdd: true, explainAll: true, deadlineMs: deadline });
    contextsByRoute.set(day.routeId, { context, bounds: legacy ? { earliest: day.start, latest: day.deadline } : timingBounds(stay, day, draft) });
  }
  const routeIds = [...contextsByRoute.keys()];
  const scheduled: ElasticVisit[] = movable.flatMap(control => {
    const original = contextsByRoute.get(control.route)?.context.day;
    const saved = original?.saved.stops.some(stop => stop.kind === 'visit' && stop.ref === 'h' + control.id);
    if (!original || !saved) return [];
    const venueId = venueKey(control.id);
    const entrances = new Map<number, number>([[control.route, control.id]]);
    for (const [routeId, target] of contextsByRoute) {
      if (linkedRows.has(control.rowId)) break;
      if (routeId === control.route || stay.policy.excluded.has(venueId)) continue;
      const candidate = target.context.day.candidates.find(visit => venueKey(visit.id) === venueId &&
        visit.membership.length && !visit.routingHold);
      if (candidate) entrances.set(routeId, candidate.id);
    }
    const source = control.rowId === legacy?.rowId || (linkedRows.has(control.rowId) && !isManaged(control))
      ? 'protected' as const : control.auto ? 'auto' as const : 'manual' as const;
    return [{ venueId, routeId: control.route, rowId: control.rowId, source,
      priority: original.candidates.find(item => item.id === control.id)?.priority ?? 0, entrances }];
  });
  const withdrawn = scheduled.filter(item => item.source === 'manual' && !wanted.has(item.venueId) && !draft.keepAll);
  const existingRequested = scheduled.filter(item => item.source === 'manual' && wanted.has(item.venueId));
  const restore = displaced.filter(item => !linkedDisplacedIds.has(item.venueId)).flatMap<ElasticVisit>(item => {
    const target = contextsByRoute.get(item.routeId)?.context;
    if (!target?.eligible.some(venue => venue.id === item.entranceId)) return [];
    return [{ ...item, source: 'auto' as const, entrances: new Map([[item.routeId, item.entranceId]]) }];
  });
  const preserved = stay.policy.controls.filter(c => draft.confirmed?.includes(venueKey(c.id)) &&
    !movable.includes(c)).map(c => venueKey(c.id));
  const requested: ElasticVisit[] = draft.requests.filter(({ venueId }) => !preserved.includes(venueId) && (
    input.mode === 'stay' || existingRequested.some(visit => visit.venueId === venueId) ||
    elasticRequestInScope(stay, draft, scope.routeId, venueId)
  )).map(item => {
    const existing = existingRequested.find(visit => visit.venueId === item.venueId);
    if (existing) return { ...existing, manualSequence: item.sequence };
    const candidate = stay.all.find(venue => venue.id === item.venueId);
    return { venueId: item.venueId, source: 'manual', manualSequence: item.sequence, priority: candidate?.priority ?? 0,
      entrances: new Map(candidate?.availability.filter(slot => slot.requestable && contextsByRoute.has(slot.routeId))
        .map(slot => [slot.routeId, slot.entranceId])) };
  });
  for (const visit of requested) {
    const route = draft.placements?.[visit.venueId];
    if (route) visit.entrances = new Map([...visit.entrances].filter(([id]) => id === route));
  }
  const replacements = links.flatMap(({ incumbent, group }) => {
    const saved = scheduled.find(stop => stop.rowId === incumbent.rowId);
    const target = contextsByRoute.get(group.routeId)?.context;
    if (!saved || !target || !requested.some(visit => visit.entrances.has(group.routeId) &&
      group.displaced.some(stop => stop.venueId === visit.venueId))) return [];
    const extras = group.displaced.flatMap(stop => {
      const venue = stay.all.find(item => item.id === stop.venueId);
      const slot = venue?.availability.find(item => item.routeId === group.routeId);
      if (wanted.has(stop.venueId) || !venue || !slot) return [];
      const eligible = slot.requestable && target.eligible.some(item => item.id === slot.entranceId);
      return [{ venueId: stop.venueId, name: venue.name, priority: venue.priority,
        reason: !slot.requestable ? slot.reason : target.ineligible.find(item => item.id === slot.entranceId)?.reason,
        entrances: new Map(eligible ? [[group.routeId, slot.entranceId]] : []) }];
    });
    const candidates = extras.filter(item => item.entrances.size).map(item => ({ ...item, source: 'auto' as const }));
    return [{ incumbent: saved, candidates, extras }];
  });
  const isUnchanged = (day: SavedDay, chosen: number[]) => !legacy && !day.timelineEdits?.length &&
    !draft.hours?.some(hours => hours.routeId === day.routeId) &&
    !baseline.some(initial => initial.routeId === day.routeId && (initial.start > day.start || initial.deadline < day.deadline)) &&
    day.saved.stops.filter(stop => stop.kind === 'visit').map(stop => stop.ref).join() === chosen.map(venueRef).join();
  const evaluate = (sequence: ElasticSequence, normalOnly: boolean, differentHours = false) => {
    const target = contextsByRoute.get(sequence.routeId)!;
    const ranks = sequence.stops.map(v => draft.order?.indexOf(v.venueId) ?? -1).filter(rank => rank >= 0);
    if (ranks.some((rank, i) => i > 0 && rank < ranks[i-1])) return { status: 'no_fit' as const };
    const chosen = sequence.stops.map(visit => visit.entrances.get(sequence.routeId)!);
    const manual = chosen.filter((_, index) => sequence.stops[index].source === 'manual');
    const selected = chosen.filter((_, index) => sequence.stops[index].source === 'manual' ||
      sequence.stops[index].routeId !== sequence.routeId);
    const saved = target.context.day;
    // Unchanged days keep the saved timeline. They must never be rebuilt from a new road calculation.
    if (isUnchanged(saved, chosen)) return { status: 'fit' as const, value: {
      data: null, extraMinutes: 0, earlyMinutes: 0, lateMinutes: 0, waiting: 0,
      driving: saved.saved.recordedDriveMinutes ?? saved.saved.scheduledDriveMinutes ?? 0, km: saved.saved.recordedKm ?? 0,
    } };
    const initial = baseline.find(day => day.routeId === sequence.routeId);
    const hours = draft.hours?.find(h => h.routeId === sequence.routeId);
    if (differentHours) {
      if (legacy || hours) return { status: 'no_fit' as const };
      const bounds = target.bounds;
      const starts = [...new Set([
        Math.max(bounds.earliest, saved.start - 60),
        Math.max(bounds.earliest, saved.start - 30),
        Math.min(bounds.latestStart ?? saved.start, saved.start + 30),
      ])].filter(start => start !== saved.start);
      const compare = draft.preference === 'avoid-early' ? starts.reverse() : starts;
      if (!compare.length) return { status: 'no_fit' as const };
      const normal = elasticAtBounds(target.context, saved, chosen, selected, manual,
        bounds, stay.policy.rules.maxKm, true, deadline);
      if (normal.status !== 'fit') return normal;
      for (const start of compare) {
        const candidate = elasticAtBounds(target.context, saved, chosen, selected, manual,
          { ...bounds, earliest: start, exactStart: start }, stay.policy.rules.maxKm, false, deadline);
        if (candidate.status === 'limited') return candidate;
        if (candidate.status === 'fit') {
          if (
            candidate.value.data.validation.proposed!.arrival < normal.value.data.validation.proposed!.arrival ||
            candidate.value.waiting < normal.value.waiting || (draft.preference === 'avoid-early' && start > saved.start)
          ) return candidate;
        }
      }
      return { status: 'no_fit' as const };
    }
    if (hours) {
      const start = hours.start ?? saved.start;
      const cutoff = hours.cutoff ?? target.bounds.latest;
      if (start < target.bounds.earliest || start > (target.bounds.latestStart ?? saved.start) || cutoff < saved.deadline ||
          cutoff > target.bounds.latest || (normalOnly && start !== saved.start)) return { status: 'no_fit' as const };
      return elasticAtBounds(target.context, saved, chosen, selected, manual,
        { earliest: hours.start ?? target.bounds.earliest, latest: cutoff, exactStart: hours.start ?? undefined },
        stay.policy.rules.maxKm, normalOnly, deadline);
    }
    if (!legacy && initial && (initial.start > saved.start || initial.deadline < saved.deadline)) {
      const ordinary = { ...saved, start: Math.max(saved.start, initial.start), deadline: Math.min(saved.deadline, initial.deadline) };
      const contracted = elasticAtBounds(target.context, ordinary, chosen, selected, manual,
        { earliest: ordinary.start, latest: ordinary.deadline }, stay.policy.rules.maxKm, true, deadline);
      if (contracted.status === 'fit') {
        contracted.value.data.originalStart = saved.start;
        contracted.value.data.originalCutoff = saved.deadline;
        return contracted;
      }
    }
    return elasticAtBounds(target.context, target.context.day, chosen, selected, manual, target.bounds,
      stay.policy.rules.maxKm, normalOnly, deadline);
  };
  const inboundByRoute = new Map([...contextsByRoute].map(([routeId, target]) => {
    const table = target.context.roads;
    return [routeId, new Map(table?.refs.map((ref, index) => {
      const values = table.matrix.flatMap((row, from) => from === index ? [] : [row[index] ?
        (ref === END ? bufferedRoadMinutes(row[index][0], true) : sightseeingDriveMinutes(row[index][0], row[index][1])) : 0]);
      return [ref, values.length ? Math.min(...values) : 0];
    }))];
  }));
  const travelFloors = new Map([...contextsByRoute].flatMap(([routeId, { context: { roads } }]) => {
    if (!roads) return [];
    // Use the shortest possible travel via any point and ignore buffers and
    // lunch. A later insertion can never make this optimistic bound shorter.
    const floors = roads.matrix.map(row => row.map(leg => leg?.[0] ?? 0));
    for (let via = 0; via < floors.length; via++) {
      for (let from = 0; from < floors.length; from++) {
        for (let to = 0; to < floors.length; to++) {
          floors[from][to] = Math.min(floors[from][to], floors[from][via] + floors[via][to]);
        }
      }
    }
    return [[routeId, { index: new Map(roads.refs.map((ref, i) => [ref, i])), floors }] as const];
  }));
  const canAllocate = (routeId: number, stops: readonly ElasticVisit[]) => {
    const target = contextsByRoute.get(routeId)!;
    const day = target.context.day;
    const ranks = stops.map(v => draft.order?.indexOf(v.venueId) ?? -1).filter(rank => rank >= 0);
    if (ranks.some((rank, i) => i > 0 && rank < ranks[i-1])) return false;
    if (isUnchanged(day, stops.map(visit => visit.entrances.get(routeId)!))) return true;
    if (day.timelineEdits?.length) return stops.length + day.fixed.length <= MAX_DRAFT_STOPS;
    const dwell = stops.reduce((minutes, visit) => minutes +
      (day.candidates.find(candidate => candidate.id === visit.entrances.get(routeId))?.duration ?? 0), 0);
    const fixed = day.fixed.reduce((minutes, stop) => minutes + stop.end - stop.start, 0);
    if (stops.length + day.fixed.length > MAX_DRAFT_STOPS) return false;
    const inbound = (ref: string) => inboundByRoute.get(routeId)?.get(ref) ?? 0;
    const driving = inbound(END) + stops.reduce((minutes, visit) => minutes + inbound(venueRef(visit.entrances.get(routeId)!)), 0);
    const targetTime = arrivalPolicy({ ...day, deadline: target.bounds.latest }).target;
    if (dwell + fixed + driving > targetTime - target.bounds.earliest) return false;
    const travel = travelFloors.get(routeId);
    const minutes = (from: string, to: string) =>
      travel?.floors[travel.index.get(from) ?? -1]?.[travel.index.get(to) ?? -1] ?? 0;
    let time = target.bounds.earliest;
    let from = START;
    for (const stop of stops) {
      const id = stop.entrances.get(routeId)!;
      const candidate = day.candidates.find(venue => venue.id === id);
      if (!candidate?.duration || !candidate.windows.length) return true;
      const to = venueRef(id);
      const arrival = time + minutes(from, to);
      time = Math.min(...candidate.windows.flatMap(window => {
        const start = Math.max(arrival, window.start);
        return start <= (window.lastEntry ?? window.end) && start + candidate.duration! <= window.end
          ? [start + candidate.duration!] : [];
      }));
      if (time > targetTime) return false;
      from = to;
    }
    return time + minutes(from, END) <= targetTime;
  };
  return { requested, scheduled: [...scheduled.filter(item => item.source !== 'manual'), ...existingRequested, ...restore],
    withdrawn, replacements, routeIds, accept: (parts: (ElasticPart | null)[]) => respectsRest(parts, stay.days.map(({ day }) => day)),
    evaluate, canAllocate, incomplete, contextsByRoute, legacy };
}

export const showElasticDay = ({ context: { day }, validation }: ElasticPart): ElasticPreviewDay => ({
  date: day.date, pickup: day.points.find(p => p.ref === 'start')?.name ?? day.route.from,
  destination: day.points.find(p => p.ref === END)?.name ?? day.route.to,
  previousArrival: day.saved.arrival, warnings: validation.warnings,
  visitMinutes: validation.proposed!.stops.reduce((sum, stop) => sum + (stop.id === null ? 0 : stop.end - stop.start), 0),
  lunchRequired: mandatoryLunch(day), timelineEditable: true,
  ...(validation.proposed!.lunch && { lunch: validation.proposed!.lunch }),
  routeId: day.routeId, day: day.day, start: day.start, arrival: validation.proposed!.arrival, target: validation.policy.target,
  cutoff: day.deadline, waiting: validation.proposed!.waitingMinutes, roadKm: validation.proposed!.road!.km,
  roadMinutes: validation.proposed!.road!.minutes, previousKm: day.saved.recordedKm, previousMinutes: day.saved.recordedDriveMinutes,
  stops: validation.proposed!.stops.map(({ id, ref, name, kind, start, end, departPrevious, arrive, km, roadMinutes, bufferedDriveMinutes }) =>
    ({ id, ref, editableVisit: kind === 'visit' && !day.candidates.some(c => c.id === id &&
       (c.bookedAdmission || c.admissionStart !== undefined || c.routingHold)), ...(id !== null && { venueId: venueKey(id) }), roadMinutes, bufferedDriveMinutes, name, kind, start, end, departPrevious, arrive, km })),
});

export const elasticContextHash = (stay: Stay) => approvalHash([
  stay.snapshot.baseline, stay.snapshot.evidence, stay.snapshot.prices, policyHash(stay.policy), routingHash(),
  ...(stay.replacementHistory?.length ? [stay.replacementHistory] : []),
  process.env.ELASTIC_HOTEL_EARLIEST_MINUTE, process.env.ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE,
  process.env.ELASTIC_HOTEL_MIN_REST_MINUTES,
]);

export async function quickPickElastic(db: Prisma.TransactionClient, contexts: DailyOptimizationContextService, scope: Scope,
  quote: string, stay: Stay, draftId: string, input: ElasticQuickPickInput): Promise<ElasticQuickPickResponse> {
  const context = elasticContext(stay);
  const row = await readElasticDraft(db, scope, context, draftId);
  const draft = elasticDraftView(row);
  if (row.discarded_at || row.expires_at <= new Date() || row.saved_hash !== context.savedHash ||
      draft.version !== input.version || draft.stateHash !== input.stateHash) throw elasticStale();
  const reply = { version: draft.version, stateHash: draft.stateHash };
  const selected = new Set(draft.requests.map(item => item.venueId));
  const search = input.search?.trim().toLowerCase() ?? '';
  const available = stay.visibleCatalogue.filter(venue => !selected.has(venue.id) && venue.name.toLowerCase().includes(search) &&
    venue.availability.some(slot => slot.requestable && (input.mode === 'stay' || slot.routeId === scope.routeId)));
  const limit = Math.min(input.count, elasticBatchLimit() - draft.requests.filter(item => !draft.confirmed?.includes(item.venueId)).length);
  if (limit <= 0 || !available.length) return { ...reply, venueIds: [], reason: 'No more places can be requested in this scope.' };
  const ledger = row.state as unknown as ElasticDraftState;
  const deadline = Date.now() + 8500;
  // Pick from the unpaged catalogue within a fixed road-evidence and search budget.
  const pool = available.slice(0, 32);
  const prepared = await prepareElasticSchedule(contexts, scope, quote, stay, {
    ...draft, requests: [...draft.requests, ...pool.map(({ id }, index) => ({ venueId: id, sequence: ledger.nextSequence + index }))],
  }, input, deadline, false, ledger, elasticInitialDays(row.baseline.snapshot));
  const existing = prepared.requested.filter(item => selected.has(item.venueId));
  const candidates = prepared.requested.filter(item => !selected.has(item.venueId) && item.entrances.size);
  const fits = (group: ElasticVisit[]) => solveElasticStay({
    ...prepared, saved: prepared.scheduled, requested: [...existing, ...group], preference: draft.preference,
    deadline: Math.min(deadline, Date.now() + 320), maxChecks: 220, keepAllOnly: true,
  }).options.some(solution => !solution.removed.length && !solution.omitted.length);
  let kept: ElasticVisit[] = [];
  if (!prepared.incomplete && !prepared.withdrawn.length) {
    for (const first of candidates.slice(0, 4)) {
      const group: ElasticVisit[] = [];
      for (const candidate of [first, ...candidates.filter(item => item !== first)]) {
        if (Date.now() >= deadline || group.length >= limit) break;
        if (fits([...group, candidate])) group.push(candidate);
      }
      if (group.length > kept.length) kept = group;
      if (kept.length === limit || Date.now() >= deadline) break;
    }
  }
  const latest = await readElasticDraft(db, scope, context, draftId);
  if (latest.version !== draft.version || latest.discarded_at) throw elasticStale();
  return { ...reply, venueIds: kept.map(item => item.venueId),
    ...(kept.length < input.count && { reason: kept.length
      ? 'Only this smaller group could be verified in the bounded check. You can still request other places manually.'
      : 'No group was verified in this check. Select places manually to see route-specific reasons.' }) };
}

export async function createElasticPreview(db: Prisma.TransactionClient, contexts: DailyOptimizationContextService, scope: Scope,
  quote: string, stay: Stay, draftId: string, input: ElasticPreviewInput) {
  const context = elasticContext(stay);
  const row = await readElasticDraft(db, scope, context, draftId);
  const draft = elasticDraftView(row);
  if (row.discarded_at || row.expires_at <= new Date() || row.saved_hash !== context.savedHash ||
      draft.version !== input.version || draft.stateHash !== input.stateHash) throw elasticStale();
  async function savePreview(response: PreviewResponse, options: StoredOption[], detours: StoredElasticDetour[] = []) {
    const snapshot: PreviewSnapshot = { response, savedHash: row.saved_hash, contextHash: elasticContextHash(stay),
      planId: scope.planId, anchorRouteId: scope.routeId, options, ...(detours.length && { detours }) };
    const latest = await readElasticDraft(db, scope, context, draftId);
    if (latest.version !== draft.version || latest.discarded_at) throw elasticStale();
    await db.dvi_destination_planning_runs.create({ data: {
      kind: elasticPreviewKind, scope: quote, actor_id: scope.actor, context_hash: approvalHash(response.previewId),
      snapshot: destinationJson(snapshot),
    } });
    return response;
  }
  if (input.lunchOnly) {
    if (!canCheckRetainedLunch(draft, input, scope.routeId)) throw new BadRequestException('Clear pending Smart Add edits before checking flexible lunch.');
    const proposal = await retainedLunch(stay, scope.routeId);
    const options: StoredOption[] = proposal && respectsRest([proposal.part], stay.days.map(({ day }) => day)) ? [{
      option: { optionId: randomUUID(), status: 'verified', included: [], omitted: [], removed: [], moves: [],
        timeChanges: [], evidenceCodes: ['FLEXIBLE_LUNCH'], days: [showElasticDay(proposal.part)] },
      parts: [proposal.part],
    }] : [];
    const response: PreviewResponse = {
      ...input, draftId, previewId: randomUUID(), requestedIds: draft.requests.map(visit => visit.venueId),
      source: 'rules', coverage: 'complete', options: options.map(option => option.option),
      recommendedOptionId: options[0]?.option.optionId ?? null, expiresAt: new Date(Date.now() + duration).toISOString(),
      reasons: [], checks: { states: 1, evaluated: 1, cached: 0 },
    };
    response.comparisonCards = elasticComparisonCards(response);
    return savePreview(response, options);
  }
  const deadline = Date.now() + (input.deeper ? 19_000 : 8_000);
  const baseline = elasticInitialDays(row.baseline.snapshot);
  const ledger = row.state as unknown as ElasticDraftState;
  const maxChecks = input.deeper ? 12_000 : 1500;
  const prepared = await prepareElasticSchedule(contexts, scope, quote, stay, draft, input, deadline, false,
    ledger, baseline);
  const { requested, scheduled, routeIds } = prepared;
  const readFailure = prepared.incomplete || !routeIds.length;
  const canExtend = [...prepared.contextsByRoute.values()].some(({ bounds, context: { day } }) =>
    bounds.earliest < day.start || bounds.latest > day.deadline);
  // Reserve a bounded search for individual requests before the batch consumes the budget.
  const targeted = !readFailure && input.deeper && input.alternatives && requested.length > 1
    && !draft.keepAll && !draft.timeline?.length
    ? requested.filter(visit => !scheduled.some(saved => saved.venueId === visit.venueId)).flatMap(visit => {
      if (Date.now() >= deadline - 2500) return [];
      const fixed = requested.filter(item => scheduled.some(saved => saved.venueId === item.venueId));
      const single = solveElasticStay({ ...prepared, requested: [...fixed, visit], saved: scheduled,
        preference: draft.preference, alternatives: false, keepAllOnly: false,
        deadline: Math.min(deadline - 2000, Date.now() + 700), maxChecks: 800, compareTiming: canExtend });
      if (single.coverage !== 'complete') return [];
      return single.options.filter(solution => !solution.omitted.length && solution.removed.length === 1)
        .slice(0, 2).map(solution => ({ ...solution,
          omitted: requested.filter(item => !solution.order.some(day => day.stops.some(stop => stop.venueId === item.venueId))).map(item => item.venueId) }));
    }) : [];
  const targetedSet = new Set(targeted);
  const result = readFailure ? { coverage: 'limited' as const, checks: { states: 0, evaluated: 0, cached: 0 }, options: [] }
    : solveElasticStay({ ...prepared, saved: scheduled, preference: draft.preference, alternatives: input.alternatives, keepAllOnly: draft.keepAll,
      deadline, maxChecks, compareTiming: canExtend && requested.length > 0 });
  const options = [...targeted, ...result.options.slice(0, 64)].map<StoredOption>(solution => {
    const parts = solution.days.flatMap(day => day.data ? [day.data] : []);
    const timeChanges = parts.flatMap(({ context: { day }, validation, originalStart, originalCutoff }) => {
      const required: ElasticBoundary[] = [];
      if (day.start < originalStart) required.push('EARLY_START');
      if (day.start > originalStart) {
        required.push('LATE_START');
      }
      if (day.deadline > originalCutoff) required.push('LATE_RETURN');
      if (day.start === originalStart && day.deadline === originalCutoff) return [];
      return [{ routeId: day.routeId, oldStart: originalStart, newStart: day.start,
        oldArrival: day.saved.arrival, newArrival: validation.proposed!.arrival, oldCutoff: originalCutoff, newCutoff: day.deadline, required }];
    });
    const moves = solution.order.flatMap(day => day.stops.filter(stop => stop.rowId && stop.routeId && stop.routeId !== day.routeId)
      .map(stop => ({ venueId: stop.venueId, rowId: stop.rowId!, fromRouteId: stop.routeId!, toRouteId: day.routeId })));
    const removed = [...solution.removed, ...prepared.withdrawn].flatMap(stop => {
      if (!stop.rowId || !stop.routeId) return [];
      const day = prepared.contextsByRoute.get(stop.routeId)?.context.day;
      const visit = day?.saved.stops.find(item => item.ref === venueRef(stop.entrances.get(stop.routeId) ?? 0));
      const linked = prepared.replacements.some(link => link.incumbent.rowId === stop.rowId);
      const reason = linked ? 'Reverses the earlier replacement to make room for the requested visit.' :
        prepared.withdrawn.includes(stop) ? 'Deselected in this draft.' :
        stop.source === 'auto' ? 'Lowest-priority automatic visit at this replacement stage.' : 'Oldest eligible manual selection.';
      return [{
        rowId: stop.rowId, venueId: stop.venueId, routeId: stop.routeId,
        source: stop.source === 'auto' ? 'auto' as const : 'manual' as const, reason,
        ...(visit && { name: visit.name, oldStart: visit.start ?? undefined, oldEnd: visit.end ?? undefined }),
      }];
    });
    const omitted = solution.omitted;
    const links = prepared.replacements.filter(link => removed.some(stop => stop.rowId === link.incumbent.rowId));
    const extras = [...new Map(links.flatMap(link => link.extras).map(item => [item.venueId, item])).values()];
    const placed = new Set(solution.order.flatMap(day => day.stops.map(visit => visit.venueId)));
    const restored = extras.filter(item => placed.has(item.venueId)).map(item => item.venueId);
    const days = parts.map(showElasticDay);
    const restorationOmissions = extras.filter(item => !placed.has(item.venueId)).map(item => ({
      venueId: item.venueId, name: item.name,
      reason: item.reason ?? omissionReasons(stay, days, [item.venueId])[0].reason,
    }));
    const status = !targetedSet.has(solution) && result.coverage !== 'complete' && (removed.length || omitted.length) ? 'provisional' :
      timeChanges.length || moves.length || removed.length || omitted.length || parts.some(p => p.context.day.timelineEdits?.length) ? 'needs_consent' : 'verified';
    const evidenceCodes = [omitted.length ? 'PARTIAL_REQUEST' : 'KEEP_ALL_MANUAL'];
    if (targetedSet.has(solution)) evidenceCodes.push('INDIVIDUAL_REPLACEMENT_CHECK');
    if (timeChanges.length) evidenceCodes.push('BOUNDARY_CHANGE');
    if (moves.length) evidenceCodes.push('MOVED_VISIT');
    if (removed.length) evidenceCodes.push('REPLACED_VISIT');
    if (links.length) evidenceCodes.push('REPLACEMENT_HISTORY');
    if (solution.tier === 2) evidenceCodes.push('FIFO');
    return { option: {
      optionId: randomUUID(), status, included: requested.filter(item => placed.has(item.venueId)).map(item => item.venueId),
      ...(restored.length && { restored }),
      ...(restorationOmissions.length && { restorationOmissions }),
      omitted, removed, moves, timeChanges, evidenceCodes, days,
    }, parts };
  }).filter(option => option.parts.length);
  const blockers: ElasticPlanBlocker[] = [];
  if (draft.timeline?.length && !options.length) blockers.push({
    code: 'DAY_CAPACITY', day: stay.days.find(d => d.day.routeId === scope.routeId)?.day.day ?? 1,
    date: stay.days.find(d => d.day.routeId === scope.routeId)?.day.date ?? '',
    reason: 'The edited timings cannot fit the verified route, opening hours, travel buffers or protected breaks. Reset the timing edits or change the selections.',
  });
  const includesEveryone = () => options.some(({ option }) => !option.omitted.length && !option.removed.length);
  type LegacyControl = ReturnType<typeof retimableLegacyVisits>[number];
  async function searchRetimed(control: LegacyControl) {
    const remaining = maxChecks - result.checks.states;
    if (Date.now() >= deadline || remaining <= 0) return { complete: false, proposals: [] as StoredOption[] };
    const target = { routeId: control.route, rowId: control.rowId };
    const candidate = await prepareElasticSchedule(contexts, scope, quote, stay, draft, input, deadline, false, ledger, baseline, target);
    if (candidate.incomplete) return { complete: false, proposals: [] as StoredOption[] };
    if (candidate.withdrawn.length || candidate.routeIds.length !== 1 ||
        candidate.requested.length !== requested.length || !candidate.requested.some(visit => visit.entrances.size)) {
      return { complete: true, proposals: [] as StoredOption[] };
    }
    const conditional = solveElasticStay({
      ...candidate, saved: candidate.scheduled, preference: draft.preference, deadline, maxChecks: remaining, keepSavedOnly: true,
      accept: parts => candidate.accept(parts) && Boolean(parts[0] && measuredLegacyRetiming(parts[0], target, control.id)),
    });
    result.checks.states += conditional.checks.states;
    result.checks.evaluated += conditional.checks.evaluated;
    result.checks.cached += conditional.checks.cached;
    const distinctOmissions = new Set<string>();
    const proposals = conditional.options.flatMap<StoredOption>(solution => {
      const part = solution.days[0].data;
      if (!part) return [];
      const legacyRetiming = measuredLegacyRetiming(part, target, control.id);
      const key = solution.omitted.join(',');
      if (!legacyRetiming || distinctOmissions.has(key) || distinctOmissions.size >= 5) return [];
      distinctOmissions.add(key);
      return [{
        option: {
          optionId: randomUUID(), status: 'needs_consent',
          included: requested.filter(visit => !solution.omitted.includes(visit.venueId)).map(visit => visit.venueId),
          omitted: solution.omitted, removed: [], moves: [], timeChanges: [], legacyRetiming,
          evidenceCodes: [solution.omitted.length ? 'PARTIAL_REQUEST' : 'KEEP_ALL_MANUAL', 'RETIME_LEGACY'],
          days: [showElasticDay(part)],
        },
        parts: [part],
      }];
    });
    return { complete: conditional.coverage === 'complete', proposals };
  }

  if (!draft.timeline?.length && requested.length && result.coverage === 'complete' && !prepared.withdrawn.length && !includesEveryone() &&
    !options.some(({ option }) => option.evidenceCodes.includes('REPLACEMENT_HISTORY') && option.status !== 'provisional')) {
    // A saved legacy visit is unlocked only for the named, same-day review. Keep it in every result.
    for (const control of retimableLegacyVisits(stay, scope.routeId)) {
      const { complete, proposals } = await searchRetimed(control);
      options.push(...proposals);
      const full = proposals.find(value => !value.option.omitted.length);
      if (full) {
        options.splice(options.indexOf(full), 1);
        options.unshift(full);
        break;
      }
      if (!complete) { result.coverage = 'limited'; break; }
    }
  }

  const anchor = prepared.contextsByRoute.get(scope.routeId);
  let groupConflict: StoredElasticDetour | undefined;
  const hasVerifiedFullOption = () => options.some(({ option }) => !option.omitted.length && option.status !== 'provisional');
  if (!draft.timeline?.length && anchor && result.coverage === 'complete' && !prepared.withdrawn.length && requested.length) {
    const { day } = anchor.context;
    const hours = draft.hours?.find(item => item.routeId === scope.routeId);
    const cutoff = hours?.cutoff ?? day.deadline;
    const alreadyFitsAtSavedHours = options.some(({ option }) => !option.omitted.length &&
      option.status !== 'provisional' && !option.timeChanges.length && !option.legacyRetiming);
    const starts = hours?.start != null ? [hours.start] : [...new Set([
      day.start, Math.max(anchor.bounds.earliest, day.start - 60),
      anchor.bounds.earliest, Math.max(anchor.bounds.earliest, day.start - 30),
    ])];
    const cutoffs = hours?.cutoff != null ? [cutoff] : [...new Set([day.deadline, anchor.bounds.latest])];
    const timings = starts.flatMap(start => cutoffs.flatMap(end =>
      start >= anchor.bounds.earliest && start <= (anchor.bounds.latestStart ?? day.start) &&
      end >= day.deadline && end <= anchor.bounds.latest &&
      (start === day.start && end === day.deadline ? !alreadyFitsAtSavedHours : !includesEveryone())
        ? [{ start, cutoff: end }] : []));
    const requests = [...requested].sort((a, b) => (a.manualSequence ?? Infinity) - (b.manualSequence ?? Infinity));
    const available = requests.flatMap(visit => visit.entrances.has(day.routeId) ? [visit.entrances.get(day.routeId)!] : []);
    const visits = retimableLegacyVisits(stay, day.routeId).filter(control =>
      !draft.declinedRetimings?.some(item => item.routeId === day.routeId && item.rowId === control.rowId));
    // The fallback rebuilds only the selected day. Leave any independently managed visit to the regular solver.
    if (timings.length && visits.length && available.length === requested.length && day.saved.stops.every(stop => stop.kind !== 'visit')) {
      let remaining = input.deeper ? 25_000 : 12_000;
      const search = legacyRequestSearch(available, timings, !!draft.keepAll || hasVerifiedFullOption(), (manual, timing): ReturnType<typeof searchLegacyDay> => {
        if (remaining <= 0 || Date.now() >= deadline) return { checks: 0, limited: true };
        const resultForTiming = searchLegacyDay({ context: anchor.context, visits, manual, ...timing,
          maxKm: stay.policy.rules.maxKm, deadline, maxChecks: remaining, keepAll: !!draft.keepAll,
          accepts: part => prepared.accept([part]), inOrder: order => {
            const ranks = order.map(id => draft.order?.indexOf(venueKey(id)) ?? -1).filter(rank => rank >= 0);
            return ranks.every((rank, index) => !index || rank >= ranks[index - 1]);
          },
        });
        result.checks.states += resultForTiming.checks;
        remaining -= resultForTiming.checks;
        return resultForTiming;
      });
      for (const { part, retime, remove, arrival } of search.found) {
        const { start, deadline: cutoff } = part.context.day;
        const omitted = search.omitted.map(venueKey);
        const legacyRetimings = retime.map(row => measuredLegacyRetiming(part, { routeId: day.routeId, rowId: row.rowId }, row.id)!);
        const removed = remove.map(row => {
          const stop = day.fixed.find(visit => visit.id === row.id)!;
          const venue = day.candidates.find(candidate => candidate.id === row.id)!;
          return { rowId: row.rowId, venueId: venueKey(row.id), routeId: day.routeId, source: 'legacy' as const,
            name: stop.name, oldStart: stop.start, oldEnd: stop.end,
            reason: admissionUnconfirmed(venue) ? 'Admission needs separate confirmation.' :
              `Priority ${venue.priority || 'unassigned'}. Leaving this saved visit out allows the scheduled requests to fit.`,
          };
        });
        const required: ElasticBoundary[] = [];
        if (start < day.start) required.push('EARLY_START');
        if (start > day.start) required.push('LATE_START');
        if (cutoff > day.deadline) required.push('LATE_RETURN');
        options.push({ option: { optionId: randomUUID(), status: 'needs_consent',
          included: requested.filter(visit => !omitted.includes(visit.venueId)).map(visit => visit.venueId),
          omitted, moves: [], removed, legacyRetimings, evidenceCodes: [
            ...(omitted.length ? ['PARTIAL_REQUEST', 'FIFO'] : ['KEEP_ALL_MANUAL']),
            'LEGACY_DAY_CHANGE', ...(required.length ? ['BOUNDARY_CHANGE'] : [])],
          timeChanges: required.length ? [{ routeId: day.routeId, oldStart: day.start, newStart: start, oldArrival: day.saved.arrival,
            newArrival: arrival, oldCutoff: day.deadline, newCutoff: cutoff, required }] : [], days: [showElasticDay(part)],
        }, parts: [part] });
      }
      if (!search.found.length && !hasVerifiedFullOption()) {
        if (search.missing) result.coverage = 'missing_data';
        else if (search.limited) result.coverage = 'limited';
      }
      if (!hasVerifiedFullOption() && result.coverage === 'complete' && !draft.keepAll &&
        day.fixed.every(stop => visits.some(visit => visit.id === stop.id))) {
        groupConflict = explainLegacyGroup(anchor.context, available, entranceId => {
          const request = requests.find(visit => visit.entrances.get(day.routeId) === entranceId);
          const slot = stay.all.find(item => item.id === request?.venueId)?.availability.find(item => item.routeId === day.routeId);
          return request && slot ? { venueId: request.venueId, slot } : undefined;
        });
      }
    }
  }

  if (!options.some(({ option }) => !option.omitted.length) && requested.length) {
    if (prepared.routeIds.length === 1) {
      const target = prepared.contextsByRoute.get(prepared.routeIds[0]);
      const capacity = target && capacityBlocker(target.context.day, target.bounds, requested.map(visit => visit.venueId));
      if (capacity) blockers.push(capacity);
    }
    for (const { day, protectedBy } of stay.days) {
      if ((input.mode === 'day' && day.routeId !== scope.routeId) || !protectedBy.length) continue;
      blockers.push({ code: 'PROTECTED_DAY', day: day.day, date: day.date, reason: protectedBy.join(' ') });
    }
  }
  for (const { option } of options) {
    if (!option.evidenceCodes.includes('INDIVIDUAL_REPLACEMENT_CHECK') && result.coverage !== 'complete' && (option.removed.length || option.omitted.length)) option.status = 'provisional';
    if (option.omitted.length) {
      option.omissionReasons = option.evidenceCodes.includes('FIFO') && option.evidenceCodes.includes('LEGACY_DAY_CHANGE')
        ? option.omitted.map(venueId => ({ venueId, name: stay.all.find(item => item.id === venueId)?.name ?? 'Hotspot #' + venueId,
          reason: 'The full request did not fit after checking eligible saved-visit removals. This option leaves out the oldest requested visit first.' }))
        : omissionReasons(stay, option.days, option.omitted);
    }
  }
  // Never promote a tentative option over a reviewable plan. At equal coverage prefer retaining saved visits.
  const legacyFifo = (option: StoredOption['option']) => option.evidenceCodes.includes('LEGACY_DAY_CHANGE') &&
    option.evidenceCodes.includes('FIFO');
  options.sort((a, b) => Number(a.option.status === 'provisional') - Number(b.option.status === 'provisional') ||
    a.option.omitted.length - b.option.omitted.length ||
    Number(legacyFifo(b.option)) - Number(legacyFifo(a.option)) ||
    a.option.removed.length - b.option.removed.length ||
    (b.option.restored?.length ?? 0) - (a.option.restored?.length ?? 0));
  const reasons = requested.flatMap<PreviewResponse['reasons'][number]>(visit => {
    if (groupConflict?.details.venueId === visit.venueId) return [{
      venueId: visit.venueId, code: 'GROUP_CONFLICT', reason: groupConflict.details.reason,
    }];
    if (groupConflict) return [];
    if (options.some(value => value.option.included.includes(visit.venueId))) return [];
    const known = stay.all.find(value => value.id === visit.venueId);
    const placement = draft.placements?.[visit.venueId];
    const explanations = known?.availability.flatMap(slot => {
      if (!routeIds.includes(slot.routeId) || (placement && placement !== slot.routeId)) return [];
      const target = prepared.contextsByRoute.get(slot.routeId);
      const roadEvidence = target?.context.ineligible.find(item => item.id === slot.entranceId);
      const reason = !slot.requestable ? slot.reason :
        roadEvidence?.missingRoadLeg || roadEvidence?.admissionUnconfirmed ? roadEvidence.reason :
        target && fixedOpeningGapReason(target.context.day, target.bounds, slot);
      return reason ? [slot.date + ' Â· ' + reason] : [];
    }) ?? [];
    const explanation = explanations.length ? explanations.join(' ') : undefined;
    if (result.coverage === 'limited') return [{ venueId: visit.venueId, code: 'LIMITED', reason: 'The search budget ran out before the full result could be determined.' }];
    if (result.coverage === 'missing_data' || !visit.entrances.size) return [{
      venueId: visit.venueId, code: known ? 'MISSING_DATA' : 'UNAVAILABLE',
      reason: explanation ?? 'This venue is unavailable in the current scope.',
    }];
    return [{ venueId: visit.venueId, code: 'NO_FIT', reason: explanation ?? 'No measured route fits this visit within its opening hours and the saved route commitments.' }];
  });
  const previewId = randomUUID();
  const detours: StoredElasticDetour[] = [];
  const detourDays = requested.flatMap(({ venueId }) => {
    const rejection = reasons.find(reason => reason.venueId === venueId);
    const omission = options.find(({ option }) => option.omitted.includes(venueId))?.option.omissionReasons
      ?.find(item => item.venueId === venueId);
    if (!rejection && !omission) return [];
    const venue = stay.all.find(item => item.id === venueId);
    const placement = draft.placements?.[venueId];
    const routes = venue?.availability.flatMap(slot => {
      if ((input.mode === 'day' && slot.routeId !== scope.routeId) || (placement && placement !== slot.routeId)) return [];
      const original = stay.days.find(item => item.day.routeId === slot.routeId);
      if (!original) return [];
      if (groupConflict?.details.venueId === venueId && groupConflict.details.routeId === slot.routeId) {
        detours.push(groupConflict);
        return [{ routeId: slot.routeId, day: original.day.day, date: original.day.date }];
      }
      const target = prepared.contextsByRoute.get(slot.routeId);
      const reason = (!slot.requestable && slot.reason) || original.protectedBy.join(' ') ||
        rejection?.reason || 'This route option leaves this request out.';
      detours.push(explainElasticDetour(venueId, venue.name, target?.context.day ?? original.day, slot, target, reason));
      return [{ routeId: slot.routeId, day: original.day.day, date: original.day.date }];
    }) ?? [];
    return routes.length ? [{ venueId, routes }] : [];
  });
  const response: PreviewResponse = { ...input, source: 'rules', draftId, previewId, requestedIds: draft.requests.map(visit => visit.venueId),
    coverage: result.coverage, options: options.map(option => option.option), recommendedOptionId: options[0]?.option.optionId ?? null,
    expiresAt: new Date(Date.now() + duration).toISOString(), reasons, ...(blockers.length && { blockers }),
    ...(detourDays.length && { detourDays }), checks: result.checks };
  response.comparisonCards = elasticComparisonCards(response,
    canExtend ? undefined : 'The saved arrival, departure or driver-rest limits leave no permitted earlier start or later return.');
  return savePreview(response, options, detours);
}
