import { skippedDecision } from './sightseeing-skip-evidence';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { approvedRowsEvidence, planApprovedHotspotRebuild, readApprovedRebuildRows, type ApprovedDay, type PlannedRebuild } from '../engines/helpers/approved-hotspot-rebuild';
import { normaliseViaSelectedHotspotIds } from '../utils/via-selected-hotspot-mode';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { arrivalPolicy, loadDailyRoadContext } from './daily-optimization-scheduler';
import { DestinationIntelligenceService } from './destination-intelligence.service';
import { approvalHash, approvalSmartAddEnabled, protectedItineraryState, itineraryApprovalBaseline, staySmartAddEnabled } from './itinerary-approval-state';
import { assertApprovalEndpoints, assertEditable, ItineraryApprovalService, markNewManualVisits, previewRows } from './itinerary-approval.service';
import { savedRouteStops } from './learn-route-map';
import { validateMappedFit } from './mapped-sightseeing-fit';
import { TripAdvisorContextService } from './trip-advisor-context';
import { distanceFromRoute, proposedSmartAddRoadShapes, type RoutedLeg, type TripPoint } from './trip-advisor-road';
import { reviewedSightseeingVenue } from './sightseeing-venue-identity';
import { optimizeWholeTrip, type WholeTripInput } from './whole-trip-optimizer';
import { flexibleMealContext, insertMeal, optimizeFlexibleMeals, type FlexibleMealDay } from './whole-trip-meals';
import { tripCommitment, tripDay, tripRules, tripScope } from './whole-trip-policy';
import { loadSettings, type TripSettings } from './whole-trip-settings';
import { protectedSelectionDays, type SelectionInput } from './hotspot-selection-evidence';

type Options = { costs: boolean; admin?: boolean; requestedId?: number; flexible?: boolean;
  retainedDays?: number[]; generation?: boolean; allowedDays?: number[]; lockedByDay?: Record<number,number[]> };
type Summary = ReturnType<typeof previewRows>[number];
const visible = ({entry, parking, ...rest}: Summary, costs: boolean) => costs ? { ...rest, entry, parking } : rest;
type Winner = ApprovedDay & { roads: RoutedLeg[]; status: string; meal?: FlexibleMealDay['meal'] };
const identity = (id: number) => reviewedSightseeingVenue(id) ?? id;
const savedIds = (input: WholeTripInput) => input.context.day.saved.stops
  .filter(s => s.kind !== 'via').map(s => Number(s.ref.slice(1)));
const ids = (winner: Winner) => winner.proposed.stops.flatMap(s => s.id == null ? [] : [s.id]);
const clock = (minutes: number) => Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2,'0');

export function tripDayProtection(
  day: Pick<WholeTripInput['context']['day'], 'day' | 'routeId' | 'vehicle' | 'sightseeingAllowed'>,
  timeline: Pick<Parameters<typeof tripCommitment>[1][number], 'itinerary_route_ID' | 'status' | 'deleted' | 'item_type' | 'is_conflict'>[],
  allowedDays?: number[],
) {
  if (timeline.some(r => r.itinerary_route_ID === day.routeId && r.status === 1 && !r.deleted && r.item_type === 7 && r.is_conflict))
    return 'Verify the pickup time for the saved transfer before changing this day.';
  if (day.vehicle === 'standby') return 'The vehicle is on standby for this day.';
  if (day.vehicle === 'unavailable') return 'No vehicle is available for sightseeing on this day.';
  if (!day.sightseeingAllowed) return 'The saved day excludes sightseeing.';
  if (allowedDays && !allowedDays.includes(day.day)) return 'This date is outside the edited stay.';
}

export function matchesStops(points: (TripPoint | null)[], legs: RoutedLeg[]) {
  if (legs.length !== points.length - 1 || points.some(p => !p)) return false;
  const at = ([lon,lat]:[number,number]) => ({lon,lat});
  return legs.every((leg,i) => leg.coordinates.length &&
    distanceFromRoute(points[i]!,[at(leg.coordinates[0])]) <= 2.01 &&
    distanceFromRoute(points[i+1]!,[at(leg.coordinates.at(-1)!)]) <= 2.01 &&
    (!i || distanceFromRoute(at(legs[i-1].coordinates.at(-1)!),[at(leg.coordinates[0])]) <= .01));
}

// Eligibility clips windows to pickup and admission time. Those bounds are
// useful for insertion, but only the reviewed venue hours describe opening.
export function recordedVenueHours(day: WholeTripInput['context']['day'], id: number) {
  const venue = day.candidates.find(c => c.id === id);
  return venue && {date:day.date,source:venue.hours,windows:venue.windows};
}

function visitFacts(place?: WholeTripInput['context']['day']['candidates'][number], detour?: number) {
  if (!place) return '';
  const facts = [place.duration && place.duration + ' min visit',
    place.priority > 0 && place.priority < 9999 && 'priority ' + place.priority,
    detour != null && detour + ' min minimum detour'].filter(Boolean);
  return facts.length ? ' Visit details — ' + facts.join(', ') + '.' : '';
}

/** Only describe the committed order. A reviewed alternate entrance is not a second visit. */
export function skippedVisits(input: WholeTripInput, final: number[][], index: number,
  trial: FlexibleMealDay, mappedWinner: boolean, target: number) {
  const { day, eligible, ineligible } = input.context;
  const venues = new Map(day.candidates.map(c => [c.id,c.physicalVenueId]));
  const key = (id: number) => venues.get(id) ?? identity(id);
  const seen = new Set(final[index].map(key));
  const skipped: SelectionInput['days'][number]['rejected'] = [];
  for (const candidate of [...eligible,...ineligible,...(day.skippedBeforeRouting ?? [])]) {
    const {id,name} = candidate;
    const venue = key(id);
    if (seen.has(venue)) continue;
    seen.add(venue);
    const other = final.findIndex(ids => ids.some(v => key(v) === venue));
    let reason: string;
    if (other !== -1) reason = 'Scheduled on Day ' + (other+1) + '.';
    else if ('reason' in candidate) reason = candidate.reason;
    else {
      const failedMapping = trial.validation && !mappedWinner;
      const constraint = input.protectedReason === 'This date is outside the edited stay.'
        ? 'Day ' + day.day + ' was kept unchanged because this edit only recalculated other dates.'
        : input.protectedReason ?? (failedMapping ? trial.reason : trial.skipped?.get(id)) ??
          trial.reason ?? 'No route containing this visit was verified before the search ended.';
      const windows = candidate.windows.map(w => clock(w.start) + '–' + clock(w.end)).join(', ');
      reason = constraint + visitFacts(candidate,candidate.detourMinutes) +
        (windows ? ' Available ' + windows + '.' : '') + ' Arrival target ' + clock(target) + '.';
    }
    skipped.push({id,name,reason});
  }
  return skipped;
}

async function mapped(input: WholeTripInput, trial: FlexibleMealDay, settings: TripSettings): Promise<Winner> {
  const context = trial.meal ? flexibleMealContext(input) : input.context;
  const { day } = context;
  const proposal = trial.validation?.proposed;
  if (!proposal || !trial.validation) throw new ConflictException('No complete route was available.');
  const points = new Map(day.points.map(p => [p.ref,p.point]));
  const pins = [points.get('start') ?? null, ...proposal.stops.map(s => points.get(s.ref) ?? null)];
  const roads = await proposedSmartAddRoadShapes(pins);
  if (!roads || !matchesStops(pins,roads)) throw new ConflictException('Driving directions could not verify every leg.');
  const checked = validateMappedFit(context,trial.validation,roads,!trial.reordered);
  const meal = trial.meal ? insertMeal(context,checked,settings) : null;
  if (trial.meal && !meal) throw new ConflictException('The mapped journey has no complete lunch window.');
  const { proposed, policy, warnings, status } = meal?.validation ?? checked;
  if (!proposed?.road || (input.maxKm > 0 && proposed.road.km > input.maxKm) || proposed.arrival > policy.target ||
      proposed.stops.filter(s => s.kind === 'visit').map(s => s.id).join() !== trial.order.map(s => s.id).join() ||
      proposed.stops.filter(s => s.kind === 'via').map(s => s.ref).join() !== day.vias.map(v => v.ref).join() ||
      day.fixed.some(f => !proposed.stops.some(s => s.ref === f.ref && s.start === f.start && s.end === f.end))) {
    throw new ConflictException('The mapped route cannot preserve the stops, distance limit and arrival margin.');
  }
  return { day, proposed, policy, warnings, status, roads, meal: meal?.meal };
}

// Withdraw both sides of any move that did not survive directions and pricing.
export function protectPairs(inputs: WholeTripInput[], trials: FlexibleMealDay[], winners: Map<number,Winner>) {
  const count = winners.size;
  for (const [i,input] of inputs.entries()) for (const id of savedIds(input)) {
    if (!input.context.day.saved.stops.some(s => s.kind === 'visit' && s.ref === 'h'+id) ||
        trials[i].order.some(s => s.id === id)) continue;
    const j = trials.findIndex(t => t.order.some(s => s.id === id));
    if (j < 0 || !winners.has(i) || !winners.has(j)) {
      winners.delete(i);
      winners.delete(j);
      trials[i].reason ??= 'The linked move could not be verified on both days.';
      if (j >= 0) trials[j].reason ??= trials[i].reason;
    }
  }
  if (winners.size < count) protectPairs(inputs,trials,winners);
}

function conditionalLunch(summary: Summary, meal: NonNullable<Winner['meal']>) {
  const row = summary.timeline.find(r => r.kind === 'Break' && /lunch/i.test(r.name) && Math.round(r.start * 60) === Math.round(meal.start * 60) && Math.round(r.end * 60) === Math.round(meal.end * 60));
    if (!row) {
    throw new ConflictException('The full conditional lunch is missing from the persistable timeline.');
  }
  row.name = 'Lunch Break at ' + meal.stop + ' (confirm availability)';
}

@Injectable()
export class WholeTripService {
  constructor(private readonly db: PrismaService, private readonly approval?: ItineraryApprovalService) {}

  async enabled() {
    return approvalSmartAddEnabled() && (await loadSettings(this.db)).settings.showPreview;
  }

  async preview(planId: number, opts: Options, actor = 0) {
    if (!await this.enabled()) throw new NotFoundException();
    const {preview} = await this.calculate(planId,{...opts,generation:false},actor);
    if (preview.fingerprint !== await itineraryApprovalBaseline(this.db,planId))
      throw new ConflictException('The quote changed during planning. Refresh the itinerary.');
    return preview;
  }

  async apply(planId: number, opts: Options & { day: number; fingerprint: string;
    proposalHash: string; approvedRemovals: number[]; confirmedFlexible?: boolean }, actor: number) {
    if (!await this.enabled()) throw new NotFoundException();
    if (opts.flexible && opts.confirmedFlexible !== true) throw new BadRequestException('Confirm revised departure and lunch availability.');
    if (!this.approval) throw new ConflictException('Route approval is unavailable.');
    const { preview, planned, routeIds, evidence } = await this.calculate(planId,
      { costs: opts.costs, admin: opts.admin, requestedId: opts.requestedId, flexible: opts.flexible, retainedDays: opts.retainedDays, generation: false }, actor);
    if (preview.fingerprint !== opts.fingerprint || preview.proposalHash !== opts.proposalHash)
      throw new ConflictException('The route changed. Reopen Optimize Entire Trip.');
    const selected = preview.days.find(day => day.day === opts.day);
    const eligible = (day: { status: string }) => day.status === 'verified' || (opts.flexible && day.status === 'provisional');
    if (preview.days.some(day => opts.retainedDays?.includes(day.day) && day.after))
      throw new ConflictException('A retained route cannot be overwritten.');
    if (!preview.canReview || !selected?.after || !eligible(selected) ||
        preview.days.some(day => day.after && !eligible(day)))
      throw new ConflictException('Only a fully verified proposed route can be saved.');
    if (opts.requestedId && !preview.days.some(day => day.added.includes(opts.requestedId!) ||
        day.movedIn.includes(opts.requestedId!)))
      throw new ConflictException('The selected hotspot could not be added to the proposed route.');
    return this.approval.applyWholeTrip({
      quote: preview.quote, planId, actor, day: opts.day, fingerprint: opts.fingerprint,
      proposalHash: opts.proposalHash, routeIds, planned, evidence, approvedRemovals: opts.approvedRemovals,
      requestedId: opts.requestedId,
      daySummaries: preview.days.filter(day => day.after).map(({day,added,movedIn,movedOut}) =>
        ({day,added,movedIn,movedOut})),
    });
  }

  // Neither adapter writes. Only the existing explicit save transaction can persist planned rows.
  async calculate(planId: number, opts: Options, actor: number) {
    const started = Date.now();
    const checkTime = () => {
      if (opts.generation && Date.now() - started > 30_000) throw new ConflictException('Planning time exceeded the save budget.');
    };
    const state = await protectedItineraryState(this.db,planId);
    const plan = assertEditable(opts.generation && state.revision && !state.revision.superseded_at ?
      {...state, revision:null} : state);
    const quote = plan.itinerary_quote_ID;
    if (!quote || ![2,3].includes(plan.itinerary_preference)) throw new ConflictException('Open a sightseeing quotation.');
    const advisor = new TripAdvisorContextService(this.db);
    const contexts = new DailyOptimizationContextService(this.db,advisor);
    const [trip,rules,all] = await Promise.all([advisor.load(quote,planId),
      tripRules(this.db,new DestinationIntelligenceService(this.db)),
      readApprovedRebuildRows(this.db,planId,state.routes.map(r => r.itinerary_route_ID))]);
    const fingerprint = approvalHash([state.hash,all]);
    const scope = {...tripScope(trip,rules),explainShortlist:opts.generation};
    if (!scope.days.size || trip.planId !== planId) throw new ConflictException('The route changed. Refresh the quotation.');
    if (opts.flexible && (!rules.settings.flexibleLunch || opts.generation))
      throw new BadRequestException('Flexible lunch is available only as a conditional preview when enabled.');
    const retained = new Set(opts.retainedDays ?? []);
    if ([...retained].some(n => !trip.context.travelDays.some(d => d.day === n)))
      throw new BadRequestException('A retained day is no longer in this itinerary.');
    const inputs: WholeTripInput[] = [];
    const routeOnly: boolean[] = [];
    const excluded = new Set(state.routes.filter(r => r.status && !r.deleted)
      .flatMap(r => Array.isArray(r.excluded_hotspot_ids) ? r.excluded_hotspot_ids.map(n => identity(Number(n))) : []));
    const saved = all.timeline.filter(r => r.status === 1 && !r.deleted && r.item_type === 4);
    // Generation has a pre-rebuild snapshot (empty on Create). Its newly built
    // automatic rows have no source yet and must not be mistaken for legacy data.
    const protection = opts.generation && opts.lockedByDay ? [] :
      await protectedSelectionDays(this.db,trip,all.timeline.filter(r => r.status === 1 && !r.deleted));
    const preferred = [...new Set([...saved.map(r => r.hotspot_ID),...(opts.requestedId ? [opts.requestedId] : [])])];
    for (const fact of trip.context.travelDays) {
      checkTime();
      const {day:raw} = await contexts.load(quote,fact.day,undefined,preferred,scope,undefined,true,undefined,[],undefined,
        staySmartAddEnabled() && plan.transport_trip_type !== 'transfer' && (!opts.allowedDays || opts.allowedDays.includes(fact.day)));
      const departureDate = trip.context.departure.date;
      const offset = departureDate && raw.departureKind ?
        (Date.parse(departureDate) - Date.parse(raw.date)) / 60000 : 0;
      const day = tripDay(!offset || raw.departure == null ? raw : {...raw,departure:raw.departure + offset},rules);
      const here = saved.filter(r => r.itinerary_route_ID === day.routeId);
      let reason = tripCommitment(day,all.timeline) || undefined;
      let vehicleOnly = false;
      try { vehicleOnly = assertApprovalEndpoints(day,fact,plan.itinerary_preference,'smart-add'); }
      catch (err) { if (!(err instanceof ConflictException)) throw err; reason = err.message; }
      reason = tripDayProtection(day,all.timeline,opts.allowedDays) ?? reason;
      const route = state.routes.find(r => r.itinerary_route_ID === day.routeId);
      if (normaliseViaSelectedHotspotIds(route?.via_selected_hotspot_ids).length) reason = 'Keeping the explicitly selected via visits.';
      if (day.departureKind && day.departureKind !== 'road' && (!departureDate || !Number.isFinite(offset) || day.departure == null))
        reason = 'Verify the transport date and time before changing this day.';
      if (plan.transport_trip_type === 'transfer') reason = 'This transfer does not include sightseeing.';
      routeOnly.push(vehicleOnly);
      const context = await loadDailyRoadContext(day,false,{smartAdd:true,explainAll:opts.generation});
      if (here.some(r => r.hotspot_plan_own_way)) reason = 'Keeping the manually scheduled visits on this day.';
      const locked = new Set([...(opts.lockedByDay?.[day.day] ?? []),
        ...(protection.find(d => d.routeId === day.routeId)?.lockedIds ?? []),
        ...here.filter(r => r.hotspot_plan_own_way || r.selection_locked).map(r => r.hotspot_ID),
        ...day.fixed.map(f => f.id)].map(identity));
      const lockedIds = day.candidates.filter(c => locked.has(identity(c.id))).map(c => c.id);
      for (const row of here) if (locked.has(identity(row.hotspot_ID)) && !lockedIds.includes(row.hotspot_ID))
        lockedIds.push(row.hotspot_ID);
      const preferredTime: Record<number,string> = {};
      const importance: Record<number,number> = {}, preferenceBonus: Record<number,number> = {};
      context.eligible = context.eligible.filter(c => {
        if (excluded.has(identity(c.id)) && !here.some(r => r.hotspot_ID === c.id)) {
          context.ineligible.push({id:c.id,name:c.name,reason:'Excluded from this quotation.'});
          return false;
        }
        const rule = rules.places.get(c.id);
        if (rule) {
          importance[c.id] = rule.importance;
          preferredTime[c.id] = rule.preferredTime;
          const local = day.route.from === day.route.to;
          const preferredDay = local ? 'local' : c.membership.includes('destination') ? 'arrival' : 'departure';
          preferenceBonus[c.id] = (rule.preferredDay === preferredDay ? 10 : 0) +
            (rule.approach && !local && c.membership.includes('destination') ? 8 : 0);
        }
        return true;
      });
      inputs.push({context,lockedIds,protectedReason:retained.has(day.day) ? 'Current route selected.' : reason,maxKm:rules.maxKm,importance,preferenceBonus,preferredTime});
    }

    const trials: FlexibleMealDay[] = opts.flexible ? optimizeFlexibleMeals(inputs,opts,rules.settings) : optimizeWholeTrip(inputs,opts);
    const winners = new Map<number,Winner>();
    for (const [i,trial] of trials.entries()) {
      if (!trial.validation) continue;
      checkTime();
      try { winners.set(i,await mapped(inputs[i],trial,rules.settings)); }
      catch (err) { if (!(err instanceof ConflictException)) throw err; trial.reason = err.message; }
    }
    protectPairs(inputs,trials,winners);
    if ([...winners.values()].some(w => retained.has(w.day.day)))
      throw new ConflictException('A retained route cannot be overwritten.');

    checkTime();
    const routeIds = [...winners.values()].map(w => w.day.routeId);
    const planned: PlannedRebuild = routeIds.length ? await planApprovedHotspotRebuild(this.db,plan,actor,[...winners.values()].map(winner => winner.meal ? {
      ...winner, day: {...winner.day, lunch: true},
      proposed: {...winner.proposed, lunch: { ...winner.proposed.lunch, start: winner.meal.start, end: winner.meal.end }},
    } : winner),{
      timeline:all.timeline.filter(r => routeIds.includes(r.itinerary_route_ID)),
      entries:all.entries.filter(r => routeIds.includes(r.itinerary_route_id)),
      parking:all.parking.filter(r => routeIds.includes(r.itinerary_route_ID)),
    }) : {timeline:[],entries:[],parking:[]};
    if (opts.requestedId && !opts.generation) markNewManualVisits(planned,all,[opts.requestedId]);

    const names = new Map(inputs.flatMap(({context}) => context.day.candidates.map(c => [c.id,c.name] as const)));
    const evidence: SelectionInput = {source:'whole-trip',version:'3',actor,days:[]};
    const original = inputs.map(savedIds);
    const final = inputs.map((_,i) => winners.has(i) ? ids(winners.get(i)!) : original[i]);
    const days = [];
    const warnings: string[] = [];
    if (opts.flexible) warnings.push('Conditional comparison only. Confirm an earlier departure and a suitable lunch venue before changing the itinerary.');
    for (const [i,input] of inputs.entries()) {
      const {context,lockedIds} = input;
      const {day} = context;
      const winner = winners.get(i);
      const movedOut = original[i].filter(id => !final[i].includes(id));
      const movedIn = final[i].filter(id => !original[i].includes(id) && original.some(list => list.includes(id)));
      const added = final[i].filter(id => !original.some(list => list.includes(id)));
      const policy = arrivalPolicy(day);
      const saved = previewRows(all,[{day,policy,routeOnly:routeOnly[i],warnings:day.warnings}],names,{fleet:state.fleet})[0];
      const mapStops = savedRouteStops(day,all.timeline);
      const oldLegs = opts.generation ? [] : await proposedSmartAddRoadShapes(mapStops.map(s => s.point)) ?? [];
      const beforeRoads = matchesStops(mapStops.map(s => s.point),oldLegs) ? oldLegs : [];
      const before = {...visible(saved,opts.costs),mapStops};
      const after = winner ? previewRows(planned,[{...winner,routeOnly:routeOnly[i]}],names,{includeMap:true})[0] : null;
      if (winner?.meal && after) conditionalLunch(after,winner.meal);
      const tight = saved.arrival != null && saved.arrival > policy.target;
      let reason = trials[i].reason;
      if (winner?.meal) reason = 'Conditional departure at ' + clock(winner.day.start) + ', lunch at ' +
        clock(winner.meal.start) + ' near ' + winner.meal.stop + '. Confirm availability.';
      if (!winner && tight) {
        reason = 'Saved arrival misses the target by ' + Math.ceil(saved.arrival! - policy.target) +
          ' min. Review the pickup or transfer time. ' + (reason ?? '');
        warnings.push('Day ' + day.day + ' — ' + reason);
      }
      days.push({day:day.day,before,after:after && visible(after,opts.costs),beforeRoads,roads:winner?.roads ?? [],
        added,movedIn,movedOut,reason,status:winner?.status ?? (input.protectedReason || tight || trials[i].validation ? 'protected' : 'unchanged')});
      evidence.days.push({day:day.day,selected:final[i].map(id => {
        const c = context.eligible.find(v => v.id === id);
        const place = c ?? day.candidates.find(v => v.id === id);
        const locked = lockedIds.includes(id);
        const area = place?.membership.includes('destination') ? 'at the destination' : 'along the route';
        const why = locked ? 'Kept this protected visit on its scheduled day.' : movedIn.includes(id) ?
          'Placed on Day ' + day.day + ' because the full visit fits while preserving the other visits.' :
          added.includes(id) ? 'Added ' + area + ' because the full visit fits around the scheduled stops.' :
          'Kept the existing Day ' + day.day + ' visit ' + area + ' to preserve the scheduled stops.';
        const facts = visitFacts(place,c?.detourMinutes);
        const arrival = winner?.proposed.arrival ?? saved.arrival;
        const margin = arrival == null ? null : policy.target - arrival;
        const timing = winner ? ' Mapped arrival ' + clock(arrival!) + ' leaves ' + margin + ' min before the target.' : '';
        return {id,locked,reason:why+facts+timing,source:locked?'fixed':movedIn.includes(id)?'moved':
          added.includes(id)?'whole-trip':'retained',evidence:{priority:place?.priority,basis:why,facts,
          hours:recordedVenueHours(day,id),importance:input.importance?.[id],
          arrival,margin,target:policy.target,roadKm:winner?.proposed.road?.km ?? day.saved.recordedKm,
          waitingMinutes:winner?.proposed.waitingMinutes,minimumDetour:c?.detourMinutes,
          consideredOn:inputs.filter(v => v.context.eligible.some(s => s.id === id)).map(v => v.context.day.day)}};
      }), rejected: skippedVisits(input,final,i,trials[i],!!winner,policy.target).map(row=>{
        const scheduledDays = final.flatMap((ids,j)=>j!==i && ids.some(id=>identity(id)===identity(row.id)) ? [j+1] : []);
        return skippedDecision(context,row,scheduledDays.length ? 'OTHER_DAY' :
          input.protectedReason ? 'PROTECTED' : undefined, {target:policy.target,scheduledDays,
            protectedBy:input.protectedReason});
      })});
    }
    if (opts.requestedId && !days.some(d => d.added.includes(opts.requestedId!)))
      warnings.push('The requested stop could not be added while preserving the existing commitments.');
    const proposalHash = approvalHash([routeIds,approvedRowsEvidence(planned)]);
    return {preview:{quote,fingerprint,proposalHash,canReview:routeIds.length > 0 &&
      days.every(day => !day.after || day.status === 'verified' || (opts.flexible && day.status === 'provisional')),warnings,days},
      evidence,planned,routeIds};
  }
}
