import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { LUNCH_START_SECONDS, requiresLunch } from '../engines/helpers/timeline-lunch-policy';
import { approvedOpening, approvedVenueRestrictions, cityKey, DestinationIntelligenceService, destinationHash, destinationJson, type IntelligenceEntry } from './destination-intelligence.service';
import { DailyOptimizationContextService, withVenueRestrictions } from './daily-optimization-context';
import { dailyRoadEligibility, loadDailyRoadContext } from './daily-optimization-scheduler';
import { MAX_DRAFT_STOPS, venueRef, type DraftRoadContext, type DraftStop } from './daily-optimization.types';
import { planDestinationStay, type StayPreference, type StayRating } from './destination-stay.optimizer';
import { isTerminalLocation, normalizeRouteCityKey } from './same-city-cross-day-optimizer.shared';
import { resolveTemplateOrder, SightseeingTemplatesService } from './sightseeing-templates.service';
import { TripAdvisorContextService } from './trip-advisor-context';
import { draftApprovalBaseline, quoteVenuePrices } from './itinerary-approval-state';
import { findAutomaticSequence } from './itinerary-automatic-reuse';

export type StayInput = { day: number; singleDay: boolean; preference: StayPreference; required: number[]; ai: 'auto' | 'rules' | 'refresh'; automatic?: boolean };
export type DestinationStaySnapshot = { days: DraftRoadContext[]; ratings: StayRating[]; preference: StayPreference;
  required: number[]; requested?: number[]; mustVisit?: number[]; approval?: { baseline: string; prices: string; anchorDay: number } };

export function useReviewedHours(day: DraftRoadContext['day'], entries: Map<number, IntelligenceEntry>) {
  return { ...day, candidates: day.candidates.map(candidate => {
    const entry = entries.get(candidate.id);
    if (!entry || candidate.hours === 'admission-unverified') return candidate;
    const review = approvedOpening(entry, day.date);
    return review && (review.closed || !candidate.sources.length) ? { ...candidate, windows: review.windows,
      hours: review.closed ? 'closed' as const : review.windows.length ? 'official' as const : 'unknown' as const,
      sources: review.sources } : candidate;
  }) };
}

export const approvedMustVisits = (state: Awaited<ReturnType<DestinationIntelligenceService['current']>>) => {
  const active = new Set(state.catalogue.map(item => item.id));
  return ((state.current?.entries ?? []) as unknown as IntelligenceEntry[]).filter(entry => entry.mustVisit === true && active.has(entry.id))
    .map(entry => entry.id).sort((a, b) => a - b);
};

function moveStart(context: DraftRoadContext, start: number) {
  const day = { ...context.day, start };
  day.lunch = requiresLunch({ isArrivalDay: day.day === 1, isDepartureDay: day.departureKind !== null,
    arrivalSeconds: (day.arrival ?? start) * 60, routeStartSeconds: start * 60, routeEndSeconds: day.deadline * 60 });
  return dailyRoadEligibility(day, context.roads);
}

export function destinationStayIndexes(days: { from: string; to: string }[], index: number) {
  const endpoint = days[index];
  if (!endpoint) return [];
  const destination = cityKey(isTerminalLocation(endpoint.to) ? endpoint.from : endpoint.to);
  const belongs = (item: typeof endpoint) => [cityKey(item.from), cityKey(item.to)].includes(destination);
  let first = index, last = index;
  while (first > 0 && belongs(days[first - 1]) && cityKey(days[first].from) === destination) first--;
  while (last + 1 < days.length && belongs(days[last + 1]) && cityKey(days[last].to) === destination) last++;
  return Array.from({ length: last - first + 1 }, (_, current) => first + current);
}

@Injectable()
export class DestinationStayService {
  constructor(private readonly db: PrismaService, private readonly advisor: TripAdvisorContextService,
    private readonly contexts: DailyOptimizationContextService, private readonly intelligence: DestinationIntelligenceService,
    private readonly templates: SightseeingTemplatesService) {}

  async preview(quoteId: string, input: StayInput, actor: number) {
    const trip = await this.advisor.load(quoteId);
    const baseline = await draftApprovalBaseline(this.db, trip.planId);
    const facts = trip.context.travelDays;
    const indexes = input.singleDay ? [input.day - 1] : destinationStayIndexes(facts, input.day - 1);
    if (!indexes.length || !facts[input.day - 1]) throw new NotFoundException('Itinerary day not found.');
    if (indexes.length > 12) throw new BadRequestException('Choose a stay with at most 12 travel days.');
    const selected = facts[input.day - 1];
    const destination = input.singleDay ? normalizeRouteCityKey(selected.from, selected.to) : cityKey(isTerminalLocation(selected.to) ? selected.from : selected.to);
    const [intelligence, restrictions] = await Promise.all([this.intelligence.current(destination), approvedVenueRestrictions(this.db)]);
    const approved = new Map(intelligence.approved.map(item => [item.id, item]));
    const mustVisit = approvedMustVisits(intelligence);
    const requested = await this.db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: input.required }, status: 1, deleted: 0 },
      select: { hotspot_ID: true, hotspot_name: true } });
    if (requested.length !== input.required.length) throw new BadRequestException('Choose known active hotspot IDs for required visits.');
    const prefer = [...new Set([...input.required, ...mustVisit])];
    const stay = { days: new Set(indexes.map(index => index + 1)), explicitVisits: new Set(input.required), trip, restrictions };
    const days: DraftRoadContext[] = [];
    const approvedOrders: DraftStop[][] = [];
    const availableTemplates: { day: number; id: number; version: number; eligible: boolean }[] = [];
    for (const index of indexes) {
      const { day, profile } = await this.contexts.load(quoteId, index + 1, undefined, prefer, stay);
      const roads = await loadDailyRoadContext(useReviewedHours(day, approved));
      days.push(roads);
      const matches = await this.templates.matches(profile, roads.day);
      let seed: DraftStop[] = [];
      for (const match of matches) {
        const exact = resolveTemplateOrder(roads, match.stops);
        const requiredToday = prefer.filter(id => (input.singleDay || roads.eligible.some(stop => stop.id === id)) &&
          !roads.day.fixed.some(stop => stop.id === id));
        const includesRequired = requiredToday.every(id => exact?.placed.some(stop => stop.id === id));
        const eligible = Boolean(exact && includesRequired);
        availableTemplates.push({ day: day.day, id: match.row.id, version: match.row.version, eligible });
        if (eligible && !seed.length) seed = exact!.placed;
      }
      approvedOrders.push(seed);
    }
    const locked = new Set(days.flatMap(context => context.day.fixed.map(stop => stop.id)));
    const candidates = new Map(days.flatMap(context => context.eligible.filter(stop => !locked.has(stop.id)).map(stop => [stop.id, stop] as const)));
    let ratings: StayRating[] = input.ai === 'rules' ? [] : intelligence.approved;
    let provider: Awaited<ReturnType<DestinationIntelligenceService['ask']>> | null = null;
    let providerFallback = false;
    let attemptedRequests = 0;
    const templateCoverage = new Set(approvedOrders.flatMap(order => order.map(stop => stop.id)));
    const known = new Set([...approved.keys(), ...templateCoverage]);
    const contextualGap = [...candidates.keys()].some(id => !known.has(id)) && (!intelligence.approved.length || intelligence.stale.length > 0 ||
      input.required.some(id => candidates.has(id) && !known.has(id)));
    const reuse = input.automatic && input.ai !== 'refresh' && !input.required.length ? await findAutomaticSequence(this.db, 'stay', days, mustVisit) : null;
    if (!reuse && candidates.size && (input.ai === 'refresh' || (input.ai === 'auto' && contextualGap)) &&
        (!input.automatic || days.some(context => context.roads && !context.day.blockers.length))) {
      const modelInput = { destination, preference: input.preference, customerRequired: input.required, dviMustVisit: mustVisit,
        ...(!input.automatic && { party: trip.context.party }),
        days: days.map(({ day, eligible, roads }) => {
          const optional = eligible.filter(stop => candidates.has(stop.id));
          return {
            day: day.day, date: day.date, route: day.route, start: day.start,
            cutoff: day.deadline, lunch: day.lunch, vehicle: day.vehicle, fixed: day.fixed, requiredVia: day.vias.map(via => via.name),
            eligible: optional.map(stop => {
              const from = roads?.refs.indexOf(venueRef(stop.id)) ?? -1;
              const near = optional.filter(item => item.id !== stop.id).flatMap(item => {
                const leg = roads?.matrix[from]?.[roads.refs.indexOf(venueRef(item.id))];
                return leg ? [{ id: item.id, minutes: leg[0], km: leg[1] }] : [];
              }).sort((a, b) => a.minutes - b.minutes).slice(0, 3);
              return { id: stop.id, name: stop.name, duration: stop.duration, priority: stop.priority, rating: stop.rating,
                hours: stop.windows, estimatedDetourMinutes: stop.detourMinutes, near };
            }),
          };
        }), approved: intelligence.approved.filter(entry => candidates.has(entry.id))
          .map(entry => ({ id: entry.id, classification: entry.classification, reason: entry.reason })) };
      try {
        provider = await this.intelligence.ask('context', destination, modelInput, new Set(candidates.keys()), stay.days, actor,
          input.ai !== 'refresh', input.automatic && input.ai !== 'refresh' ? 25_000 : undefined);
        const byId = new Map(ratings.map(entry => [entry.id, entry]));
        ratings = [...new Map([...byId, ...provider.advice.entries.map(entry => [entry.id, entry] as const)]).values()];
      } catch (error) {
        if (!input.automatic || !(error instanceof ServiceUnavailableException)) throw error;
        providerFallback = true;
        attemptedRequests = process.env.OPENAI_API_KEY?.trim() ? 1 : 0;
      }
    }
    const modelSeeds = days.map(context => (provider?.advice.assignments ?? []).filter(idea => idea.day === context.day.day &&
      context.eligible.some(stop => stop.id === idea.id)).slice(0, MAX_DRAFT_STOPS).map(idea => ({ id: idea.id,
      preference: ratings.find(entry => entry.id === idea.id)?.preference ?? null })));
    const snapshot: DestinationStaySnapshot = { days, ratings, preference: input.preference, required: input.required, mustVisit,
      ...(baseline && { approval: { baseline, anchorDay: input.day,
        prices: await quoteVenuePrices(this.db, [...new Set(days.flatMap(({ day }) => day.candidates.map(item => item.id)))]) } }) };
    const plan = planDestinationStay({ ...snapshot, templateSeeds: [approvedOrders, modelSeeds, ...(reuse ? [reuse] : [])] });
    const rulesProposal = input.automatic && input.ai === 'refresh' && provider?.apiRequests
      ? planDestinationStay({ ...snapshot, ratings: intelligence.approved, templateSeeds: [approvedOrders] }).days
        .map(({ day, validation }) => ({ day, proposed: validation.proposed })) : undefined;
    if (input.automatic && input.required.length) {
      snapshot.requested = input.required;
      snapshot.required = input.required.filter(id => !plan.required.missing.includes(id));
    }
    const omissions = plan.omissions.map(item => {
      const knownVenue = requested.find(entry => entry.hotspot_ID === item.id);
      const outside = facts.find((fact, index) => !indexes.includes(index) &&
        fact.timeline.some(row => row.kind === 'hotspot visit' && row.hotspotId === item.id));
      return { ...item, name: knownVenue?.hotspot_name ?? intelligence.catalogue.find(venue => venue.id === item.id)?.name ?? item.name,
        reason: outside ? `Already scheduled on Day ${outside.day}, outside this preview. Select the full stay to consider reassignment.` : item.reason };
    });
    const flexibility = input.automatic ? [] : days.flatMap((context, index) => {
      const day = context.day;
      if (day.day === 1 || day.route.from === day.route.to || day.departureKind || day.vehicle !== 'active' || day.blockers.length) return [];
      const existing = plan.days[index].validation;
      if (!input.singleDay && existing.proposed?.stops.some(stop => stop.kind === 'visit')) return [];
      const directMinutes = existing.direct?.bufferedDriveMinutes;
      const lunchWouldApply = requiresLunch({ isArrivalDay: false, isDepartureDay: false, arrivalSeconds: 0,
        routeStartSeconds: 0, routeEndSeconds: day.deadline * 60 });
      const beforeLunch = directMinutes !== undefined && lunchWouldApply
        ? Math.floor((LUNCH_START_SECONDS / 60 - directMinutes) / 30) * 30 : null;
      const starts = [...new Set([day.start - 60, day.start - 120, day.start - 180,
        ...(beforeLunch === null ? [] : [beforeLunch, beforeLunch - 60])])].filter(start => start >= 300 && start < day.start);
      return starts.map(start => {
        const trial = moveStart(context, start);
        const alternative = planDestinationStay({ days: [trial], ratings: ratings.filter(item => !plan.days.some((value, position) => position !== index &&
          value.validation.placed.some(stop => stop.id === item.id))), preference: input.preference,
        required: input.required.filter(id => trial.eligible.some(stop => stop.id === id)),
        mustVisit: mustVisit.filter(id => trial.eligible.some(stop => stop.id === id)) });
        return { day: day.day, savedStart: day.start, proposedStart: trial.day.start, lunch: trial.day.lunch,
          validation: alternative.days[0].validation, basis: 'Illustrative earlier departure. Confirm the pickup change before travel.' };
      });
    });
    const result = { destination, timeZone: trip.context.timeZone, nights: indexes.filter(index => !facts[index].departureDay &&
      cityKey(facts[index].to) === destination).length, arrival: trip.context.arrival, departure: trip.context.departure,
      scope: input.singleDay ? 'day-scenario' : 'destination-stay', preference: input.preference, ...plan, omissions, flexibility,
      availableTemplates: plan.required.missing.length || plan.essential.missing.length ? availableTemplates.map(item => ({ ...item, eligible: false })) : availableTemplates,
      intelligenceVersion: intelligence.current?.id ?? null, staleIntelligence: intelligence.stale, modelAuditId: provider?.runId ?? null,
      ...(rulesProposal && { rulesProposal }),
      aiNotes: provider?.advice.notes ?? [], aiAlternatives: provider?.advice.alternatives ?? [],
      apiRequests: provider?.apiRequests ?? attemptedRequests, usage: provider?.usage ?? null, providerFallback, validationMode: 'current-data',
      source: provider ? (provider.apiRequests ? 'ai' : 'reuse') : reuse || availableTemplates.some(item => item.eligible) ? 'reuse' : 'rules' };
    const run = await this.db.dvi_destination_planning_runs.create({ data: { kind: 'stay', scope: quoteId, actor_id: actor,
      context_hash: destinationHash([input, days.map(context => context.day), intelligence.current?.id]),
      snapshot: destinationJson(snapshot), result: destinationJson(result) } });
    return { id: run.id, ...result };
  }

  async revise(quoteId: string, id: number, orders: { day: number; stops: DraftStop[] }[], actor: number) {
    const row = await this.db.dvi_destination_planning_runs.findFirst({ where: { id, kind: 'stay', scope: quoteId } });
    if (!row?.snapshot) throw new NotFoundException('Destination stay draft not found.');
    const snapshot = row.snapshot as unknown as DestinationStaySnapshot;
    const { destination } = row.result as unknown as { destination: string };
    const [state, restrictions] = await Promise.all([this.intelligence.current(destination), approvedVenueRestrictions(this.db)]);
    if (approvedMustVisits(state).join(',') !== (snapshot.mustVisit ?? []).join(',')) {
      throw new ConflictException('DVi must-visit settings have changed. Generate a fresh preview before editing.');
    }
    snapshot.days = snapshot.days.map(context => dailyRoadEligibility(withVenueRestrictions(context.day, restrictions), context.roads));
    const locked = new Set(snapshot.days.flatMap(context => context.day.fixed.map(stop => stop.id)));
    const selected = new Set<number>();
    const proposed = snapshot.days.map(context => {
      const order = orders.find(item => item.day === context.day.day)?.stops;
      if (!order || order.some(stop => {
        if (selected.has(stop.id) || locked.has(stop.id) || !context.eligible.some(item => item.id === stop.id)) return true;
        selected.add(stop.id);
        return false;
      })) throw new BadRequestException('Choose eligible stops once across the stay and keep saved commitments in place.');
      return order;
    });
    const plan = planDestinationStay(snapshot, proposed);
    const missing = [...new Set([...plan.required.missing, ...plan.essential.missing])];
    if (plan.days.some((day, index) => day.validation.placed.length !== proposed[index].length) || missing.length) {
      throw new ConflictException({ message: 'The edited order omits a mandatory stop or conflicts with a validated day window.', days: plan.days, missing });
    }
    const result = { ...(row.result as object), ...plan, apiRequests: 0, validationMode: 'stored-evidence', previousDraftId: id };
    const edit = await this.db.dvi_destination_planning_runs.create({ data: { kind: 'stay', scope: quoteId, actor_id: actor,
      context_hash: row.context_hash, snapshot: destinationJson(snapshot), result: destinationJson(result) } });
    return { id: edit.id, ...result };
  }
}
