import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  persistApprovedHotspotRebuild, planApprovedHotspotRebuild, readApprovedRebuildRows,
} from '../engines/helpers/approved-hotspot-rebuild';
import { ItineraryVehiclesEngine } from '../engines/itinerary-vehicles.engine';
import { RouteEngineService } from '../engines/route-engine.service';
import { DailyOptimizationContextService } from './daily-optimization-context';
import type { ElasticDraft } from './elastic-contract';
import { NightHotelRouteConflict, NightPlanner, type NightEvaluation } from './elastic-night';
import {
  canMovePlanningDeparture, chooseNightRoutes, makeExtraHotelDay, measureNightDay, measureSavedNightEndpoints, nightRouteCandidate,
  nextNightDate, nightDate, nightPendingAdmissions, planSavedNightEndpoints, redistributeLastHotelVisits,
  revisedAirportPickupFloor, savedNightDay,
} from './elastic-night-schedule';
import { selectedNightInsertion } from './elastic-night-insertion';
import { END, START } from './daily-optimization.types';
import { showElasticDay } from './elastic-preview';
import { proposedSmartAddRoadShapes } from './trip-advisor-road';
import { cityKey } from './destination-intelligence.service';
import { protectedItineraryState } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { TripAdvisorContextService } from './trip-advisor-context';

type Tx = Prisma.TransactionClient;
const active = { status: 1, deleted: 0 };
const time = (minutes: number) => new Date(Date.UTC(1970, 0, 1, 0, minutes));
const blocked = (message: string) => new ConflictException(message);

@Injectable()
export class ElasticNightPlannerService extends NightPlanner {
  private readonly log = new Logger(ElasticNightPlannerService.name);

  constructor(
    private readonly vehicles: ItineraryVehiclesEngine,
    private readonly permits: RouteEngineService,
  ) { super(); }

  async evaluate(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date) {
    try {
      return await this.preview(tx, scope, draft, expiresAt);
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) return { reason: error.message };
      this.log.error('Extra-night route verification failed', error instanceof Error ? error.stack : undefined);
      return { reason: 'The revised routes could not be verified. Check the quote again.' };
    }
  }

  private async preview(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date): Promise<NightEvaluation> {
    const { planId, routeId, actor } = scope;
    const state = await protectedItineraryState(tx, planId);
    const plan = state.plan;
    if (!plan?.itinerary_quote_ID || !plan.trip_start_date_and_time || !plan.trip_end_date_and_time ||
        state.confirmed || plan.transport_trip_type === 'transfer') throw blocked('This quote needs editable dates and transport before it can be extended.');
    const quote = plan.itinerary_quote_ID;
    const from = nightDate(plan.trip_start_date_and_time);
    const oldEnd = nightDate(plan.trip_end_date_and_time);
    const newEnd = nextNightDate(plan.trip_end_date_and_time);
    const routes = state.routes.filter(row => row.status === 1 && !row.deleted)
      .sort((a, b) => (a.itinerary_route_date?.getTime() ?? 0) - (b.itinerary_route_date?.getTime() ?? 0));
    const terminal = routes.at(-1);
    const insertion = selectedNightInsertion(plan, routes, routeId, cityKey);
    if (!terminal || !insertion) throw blocked('The selected stay needs consecutive saved days and matching hotel and onward locations.');
    const { index: insertionIndex, city, date: addedDate, terminal: terminalStay } = insertion;
    const departure = routes[insertionIndex];
    const lastHotel = routes[insertionIndex - 1];
    const shifted = routes.slice(insertionIndex);
    if (!canMovePlanningDeparture(plan.departure_type, plan.departure_location, terminal.next_visiting_location)) {
      throw blocked('The saved terminal transfer needs a revised departure date before adding a night.');
    }
    const rest = Number(process.env.ELASTIC_HOTEL_MIN_REST_MINUTES);
    if (!Number.isInteger(rest) || rest < 480 || rest > 900) throw blocked('The operator has not configured overnight driver rest for a revised trip.');
    const overnightWhere = { itinerary_plan_id: planId, ...active };
    const departureWhere = { itinerary_plan_ID: planId, itinerary_route_ID: { in: shifted.map(row => row.itinerary_route_ID) }, ...active };
    const [bookings, tboBookings, blocks, activities, guides, vias, hotelRows, baseRows] = await Promise.all([
      tx.dvi_itinerary_offline_hotel_booking.count({ where: { itinerary_plan_id: planId } }),
      tx.tbo_hotel_booking_confirmation.count({ where: { itinerary_plan_ID: planId, ...active } }),
      tx.dvi_hotel_block_request.count({ where: { itinerary_plan_id: planId } }),
      tx.dvi_itinerary_route_activity_details.count({ where: departureWhere }),
      tx.dvi_itinerary_route_guide_details.count({ where: departureWhere }),
      tx.dvi_itinerary_via_route_details.count({ where: departureWhere }),
      tx.dvi_itinerary_plan_hotel_details.findMany({ where: {
        ...overnightWhere, OR: [{ hotel_id: { gt: 0 } }, { hotel_code: { not: '' } }],
      } }),
      readApprovedRebuildRows(tx, planId, routes.map(route => route.itinerary_route_ID)),
    ]);
    if (bookings || tboBookings || blocks || hotelRows.some(hotel => hotel.manual_confirmation_status !== 'NOT_STARTED' ||
        !['NOT_REQUESTED', 'NOT_REQUIRED'].includes(hotel.hotel_approval_status))) {
      throw blocked('A room confirmation or block protects this itinerary from date changes.');
    }
    const departureVisits = baseRows.timeline.filter(row => row.itinerary_route_ID === departure.itinerary_route_ID &&
      row.status === 1 && !row.deleted && row.item_type === 4);
    if (shifted.some(row => row.own_transport_confirmed) || activities || guides || vias || departureVisits.some(row => row.hotspot_plan_own_way === 1) ||
        (!terminalStay && baseRows.timeline.some(row => shifted.some(route => route.itinerary_route_ID === row.itinerary_route_ID) &&
          row.status === 1 && !row.deleted && row.item_type === 4 && row.hotspot_plan_own_way === 1))) {
      throw blocked('A saved visit, via route, transfer, guide or activity needs rebooking before the affected dates can move.');
    }
    const advisor = new TripAdvisorContextService(tx);
    const contexts = new DailyOptimizationContextService(tx, advisor);
    const trip = await advisor.load(quote, planId, true);
    const ordered = draft.order ?? draft.requests.map(request => request.venueId);
    const already = new Set(baseRows.timeline.filter(row => row.item_type === 4 && row.status === 1 && !row.deleted)
      .map(row => venueKey(row.hotspot_ID)));
    const request = ordered.filter(id => !already.has(id));
    if (request.some(id => draft.placements?.[id])) {
      throw blocked('A requested visit is pinned to a saved day. Clear that day preference to test it on the added date.');
    }
    const load = (number: number, date?: string, ids: number[] = [], moving: number[] = []) =>
      contexts.load(quote, number, date, ids, undefined, undefined, true, trip, moving);
    const [unchanged, last, later] = await Promise.all([
      Promise.all(routes.slice(0, insertionIndex).map((_, index) => load(index + 1))),
      load(insertionIndex + 1, nightDate(nextNightDate(departure.itinerary_route_date!)), request),
      Promise.all(shifted.slice(1).map(route => load(route.no_of_days, nightDate(nextNightDate(route.itinerary_route_date!))))),
    ]);
    const previous = unchanged.map(({ day }) => savedNightDay(day, baseRows));
    if (previous.some(day => day === null)) {
      throw blocked('A saved day lacks complete travel evidence.');
    }
    if (last.day.fixed.length) throw blocked('A fixed visit prevents moving the saved departure day.');
    const departureOrder = last.day.saved.stops.filter(stop => stop.kind === 'visit').map(stop => Number(stop.ref.slice(1)));
    if (departureOrder.length !== departureVisits.length) throw blocked('The saved departure-day visits could not be matched for the revised date.');
    const source = unchanged.at(-1)!.day;
    const sourceVisits = baseRows.timeline.filter(row => row.itinerary_route_ID === source.routeId &&
      row.status === 1 && !row.deleted && row.item_type === 4);
    const sourceOrder = source.saved.stops.filter(stop => stop.kind === 'visit').map(stop => Number(stop.ref.slice(1)));
    const tight = previous.at(-1)!.arrival > previous.at(-1)!.target;
    const canRedistribute = tight && sourceOrder.length > 0 && sourceOrder.length <= 8 &&
      new Set(sourceOrder).size === sourceVisits.length && sourceOrder.length === sourceVisits.length &&
      !source.fixed.length && !source.vias.length && !source.lunchStop &&
      !sourceVisits.some(row => row.hotspot_plan_own_way === 1) && !lastHotel.own_transport_confirmed &&
      !source.candidates.some(place => sourceOrder.includes(place.id) && place.bookedAdmission);
    const sourceCommitments = { itinerary_plan_ID: planId, itinerary_route_ID: source.routeId, ...active };
    const movable = canRedistribute && !(await tx.dvi_itinerary_route_activity_details.count({ where: sourceCommitments })) &&
      !(await tx.dvi_itinerary_route_guide_details.count({ where: sourceCommitments })) ? sourceOrder : [];
    const dayTripIds = new Set(request.flatMap(id => nightRouteCandidate(last.day, id)?.id ?? []));
    // Retain saved visits on their original calendar date if the shifted day is closed.
    // Load their original route so even an en-route attraction has date-specific
    // hours and a map pin. Never carry over its original road measurements.
    const retained = terminalStay ? [] : departureOrder.filter(id =>
      last.day.candidates.some(place => place.id === id && place.hours === 'closed'));
    const originalOnward = !terminalStay && departureOrder.length
      ? (await load(insertionIndex + 1, addedDate, departureOrder)).day : undefined;
    const mandatory = retained.slice();
    const flexible = departureOrder.filter(id => {
      if (!originalOnward || mandatory.includes(id)) return false;
      const candidate = originalOnward.candidates.find(place => place.id === id);
      return candidate && candidate.hours !== 'unknown' && candidate.hours !== 'closed' && candidate.duration &&
        !candidate.routingHold && !candidate.bookedAdmission && candidate.admissionStart === undefined &&
        originalOnward.points.some(point => point.ref === 'h' + id && point.point) &&
        !originalOnward.fixed.some(stop => stop.id === id) &&
        !departureVisits.some(row => row.hotspot_ID === id && row.selection_locked) &&
        baseRows.timeline.filter(row => row.status === 1 && !row.deleted && row.item_type === 4 &&
          venueKey(row.hotspot_ID) === venueKey(id)).length === 1;
    });
    const eligible = [...mandatory, ...flexible];
    const retainedNames = retained.map(id => last.day.candidates.find(place => place.id === id)!.name).join(', ');
    const loadedExtra = await contexts.load(quote, insertionIndex, addedDate,
      [...new Set([...request, ...dayTripIds, ...departureOrder, ...movable])], undefined, undefined, true,
      trip, departureOrder, undefined, undefined, dayTripIds);
    const extra = { ...loadedExtra, day: { ...loadedExtra.day } };
    if (originalOnward) {
      const candidates = originalOnward.candidates.filter(place => eligible.includes(place.id));
      const refs = new Set(eligible.map(id => 'h' + id));
      const pins = originalOnward.points.filter(point => refs.has(point.ref));
      if (originalOnward.fixed.some(stop => eligible.includes(stop.id)) ||
          candidates.length !== eligible.length || pins.length !== eligible.length || pins.some(pin => !pin.point) ||
          candidates.some(place => place.hours === 'closed' || place.hours === 'unknown' || place.bookedAdmission ||
            place.admissionStart !== undefined || place.routingHold || !place.duration) ||
          departureVisits.some(row => eligible.includes(row.hotspot_ID) && row.selection_locked) ||
          eligible.some(id => baseRows.timeline.filter(row => row.status === 1 && !row.deleted && row.item_type === 4 &&
            venueKey(row.hotspot_ID) === venueKey(id)).length !== 1)) {
        throw blocked(retainedNames + ' is closed on ' + last.day.date + '. Its original visit on ' + addedDate +
          ' cannot be safely rescheduled. Check admission, hours, location and locked visits.');
      }
      extra.day.candidates = [...extra.day.candidates.filter(place => !eligible.includes(place.id)), ...candidates];
      extra.day.points = [...extra.day.points.filter(point => !refs.has(point.ref) && point.ref !== END), ...pins,
        ...extra.day.points.filter(point => point.ref === END)];
    }
    const until = Date.now() + 9000;
    const measureMiddle = async (): Promise<Awaited<ReturnType<typeof chooseNightRoutes>>> => {
      // Keep the onward route and every existing visit in its original order.
      // A request on the added sightseeing day must have date-specific evidence.
      const ids = request.map(id => nightRouteCandidate(extra.day, id)?.id);
      if (ids.some(id => id === undefined)) return { reason: 'A requested place needs verified location or admission details on the added hotel day.' };
      const localIds = ids as number[];
      if (last.day.fixed.length || last.day.candidates.some(place => departureOrder.includes(place.id) && place.bookedAdmission)) {
        return { reason: 'A booked visit prevents shifting the following route.' };
      }
      let firstFailure: string | undefined;
      let reason = 'Route check timed out. Try again.';
      const choices: number[][] = [[]];
      for (const id of flexible) choices.push([id]);
      for (let i = 0; i < flexible.length && choices.length < 32; i++) {
        for (let j = i+1; j < flexible.length && choices.length < 32; j++) choices.push([flexible[i], flexible[j]]);
      }
      for (const keep of choices) {
        if (Date.now() >= until) break;
        retained.splice(0, retained.length, ...departureOrder.filter(id => mandatory.includes(id) || keep.includes(id)));
        const remaining = departureOrder.filter(id => !retained.includes(id));
        const onward = { ...last.day, day: last.day.day + 1 };
        if (retained.length) {
          const removed = new Set(retained.map(id => 'h' + id));
          onward.saved = { ...onward.saved, stops: onward.saved.stops.filter(stop => !removed.has(stop.ref)) };
          onward.candidates = onward.candidates.filter(place => !retained.includes(place.id));
          onward.points = onward.points.filter(point => !removed.has(point.ref));
        }
        // Interleave the two ordered lists. Check both museum orders without
        // assuming either attraction can be reached before its last entry.
        const orders: number[][] = [];
        function merge(i: number, j: number, order: number[]) {
          if (orders.length >= 24) return;
          if (i === localIds.length || j === retained.length) {
            orders.push([...order, ...localIds.slice(i), ...retained.slice(j)]);
            return;
          }
          merge(i + 1, j, [...order, localIds[i]]);
          merge(i, j + 1, [...order, retained[j]]);
        }
        merge(0, 0, []);
        const mayReorder = !departureVisits.some(row => row.selection_locked) &&
          !onward.candidates.some(place => remaining.includes(place.id) && (place.admissionStart !== undefined || place.bookedAdmission));
        const final = await measureNightDay(onward, remaining, until, undefined, onward.start, mayReorder);
        if ('reason' in final) {
          firstFailure ??= 'Following route ' + last.day.date + ' · ' + final.reason;
          continue;
        }

        for (const order of orders) {
          if (Date.now() >= until) break;
          const added = makeExtraHotelDay(extra.day, departure.itinerary_route_ID, addedDate, city, order);
          if (!added || added.vehicle !== 'active') return { reason: 'The selected hotel and active vehicle need verified travel evidence on the added day.' };
          const local = await measureNightDay(added, order, until, undefined, added.start, true);
          if ('reason' in local) { reason = local.reason; continue; }
          if (1440 + final.context.day.start - local.validation.proposed!.arrival < rest) {
            reason = 'The proposed route leaves too little overnight driver rest.';
            continue;
          }
          if (final.actual.join() !== remaining.join()) {
            final.validation.warnings = [...(final.validation.warnings ?? []), 'Visit order changed to preserve the arrival margin.'];
          }
          return { local, final };
        }
      }
      if (firstFailure) return { reason: firstFailure + ' No verified alternative was found within the search budget.' };
      return { reason: (mandatory.length ? retainedNames + ' is closed on ' + last.day.date + '. ' : '') +
        'Added hotel day ' + addedDate + ' · ' + reason };
    };
    const measured = terminalStay ? await chooseNightRoutes(extra.day, last.day, departureOrder, request, city,
      until, undefined, { dayTripIds, restMinutes: rest }) : await measureMiddle();
    if ('reason' in measured) throw blocked(measured.reason);
    const proposal = movable.length
      ? await redistributeLastHotelVisits(source, extra.day, measured.local, sourceOrder, movable, Date.now() + 9000)
      : undefined;
    const restFits = (earlierArrival: number, nextStart: number) => 1440 + nextStart - earlierArrival >= rest;
    const redistributed = proposal &&
      restFits(proposal.prior.validation.proposed!.arrival, proposal.local.context.day.start) &&
      restFits(proposal.local.validation.proposed!.arrival, measured.final.context.day.start) ? proposal : undefined;
    const local = redistributed?.local ?? measured.local;
    const final = measured.final;
    const revisedSource = redistributed && showElasticDay(redistributed.prior);
    if (revisedSource) previous[previous.length - 1] = revisedSource;
    const localDay = showElasticDay(local);
    if (retained.length) {
      const names = retained.map(id => originalOnward!.candidates.find(place => place.id === id)!.name);
      localDay.warnings = [...(localDay.warnings ?? []), 'Kept on ' + addedDate + ' with a return to ' + city +
        ' to respect opening hours and arrival margins: ' + names.join(', ') + '.'];
    }
    const finalDay = showElasticDay(final);
    const plannedParts = [...(redistributed ? [redistributed.prior] : []), local, final];
    // Every later route has a different weekday/date. Do not reuse its old opening-hours verification.
    const laterParts = await Promise.all(later.map(async ({ day }) => {
      const ids = baseRows.timeline.filter(row => row.itinerary_route_ID === day.routeId && row.status === 1 &&
        !row.deleted && row.item_type === 4).sort((a,b) => a.hotspot_order - b.hotspot_order).map(row => row.hotspot_ID);
      if (day.fixed.length || day.candidates.some(place => ids.includes(place.id) && place.bookedAdmission) ||
          ids.length !== new Set(ids).size) throw blocked('Day ' + day.day + ' has a booked or ambiguous saved visit.');
      const mayReorder = !baseRows.timeline.some(row => row.itinerary_route_ID === day.routeId &&
        row.status === 1 && !row.deleted && row.item_type === 4 && row.selection_locked) &&
        !day.candidates.some(place => ids.includes(place.id) && place.admissionStart !== undefined);
      const result = await measureNightDay({ ...day, day: day.day + 1 }, ids, Date.now() + 12000,
        undefined, day.start, mayReorder);
      if ('reason' in result) throw blocked('Shifted day ' + (day.day + 1) + ' (' + day.date + ') · ' + result.reason);
      return result;
    }));
    const shiftedDays = laterParts.map(part => showElasticDay(part));
    plannedParts.push(...laterParts);
    const pendingAdmissions = plannedParts.flatMap(part => nightPendingAdmissions(part.context.day, part.actual));
    const departurePickupFloor = terminalStay ? revisedAirportPickupFloor(final.context.day, localDay.arrival, rest) : undefined;
    const revisedDays = [localDay, finalDay, ...shiftedDays];
    for (let i = 1; i < revisedDays.length; i++) {
      if (!restFits(revisedDays[i-1].arrival, revisedDays[i].start)) throw blocked('Shifted day ' + revisedDays[i].day + ' does not leave the required overnight rest.');
    }
    if (!restFits(previous.at(-1)!.arrival, localDay.start) || !restFits(localDay.arrival, finalDay.start)) {
      throw blocked('The revised dates do not leave the required rest before pickup or departure.');
    }
    const loadMaps = async () => {
      const parts = [...(redistributed ? [redistributed.prior, local, final] : [local, final]), ...laterParts];
      const routeMaps = await Promise.all(parts.map(async ({ context: { day, roads }, validation }) => {
        const points = new Map(day.points.map(item => [item.ref, item.point]));
        const stops = validation.proposed!.stops;
        const legs = await proposedSmartAddRoadShapes(
          ['start', ...stops.map(stop => stop.ref)].map(ref => points.get(ref) ?? null),
          (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(3500) }), roads?.graph,
        ).catch(() => null);
        // The shape must describe the measured route. A display failure leaves its timeline usable.
        return legs?.length === stops.length && legs.every((leg, index) =>
          Math.abs(leg.km - stops[index].km) <= 0.1 && Math.abs(leg.minutes - stops[index].roadMinutes) <= 1)
          ? { date: day.date, legs } : null;
      }));
      return routeMaps.flatMap(map => map ? [map] : []);
    };
    const stage: NightEvaluation['stage'] = async (db, child) => {
      const savedDepartureId = child.routeIds.get(departure.itinerary_route_ID);
      if (!savedDepartureId) throw blocked('The departure route changed while preparing the revision.');
      const overnight = { itinerary_route_ID: savedDepartureId };
      await db.dvi_itinerary_plan_details.update({ where: { itinerary_plan_ID: child.planId }, data: {
        trip_end_date_and_time: newEnd, no_of_days: routes.length + 1, no_of_nights: plan.no_of_nights + 1,
        no_of_routes: routes.length + 1, selected_hotel_group_type: null,
      } });
      if (!terminalStay) {
        // Preserve the route IDs of every shifted day, including linked hotel
        // removal/own-stay markers in the child revision. Create only the new day.
        const added = await db.dvi_itinerary_route_details.create({ data: {
          ...active, itinerary_plan_ID: child.planId, itinerary_route_date: new Date(addedDate + 'T00:00:00Z'),
          no_of_days: insertionIndex + 1, location_id: 0, location_name: city, next_visiting_location: city,
          route_start_time: time(localDay.start), route_end_time: time(localDay.cutoff), no_of_km: localDay.roadKm.toFixed(2),
          vehicle_usage: lastHotel.vehicle_usage, excluded_hotspot_ids: [], createdby: actor, createdon: new Date(),
        } });
        const parts = [local, final, ...laterParts];
        const touched = [added.itinerary_route_ID];
        for (const [i, route] of shifted.entries()) {
          const id = child.routeIds.get(route.itinerary_route_ID);
          if (!id) throw blocked('A shifted route changed while preparing the revision.');
          const day = revisedDays[i+1];
          await db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: id }, data: {
            itinerary_route_date: nextNightDate(route.itinerary_route_date!), no_of_days: route.no_of_days + 1,
            no_of_km: day.roadKm.toFixed(2), route_start_time: time(day.start), route_end_time: time(day.cutoff),
          } });
          const hotelMarkers = await db.dvi_itinerary_plan_hotel_details.findMany({ where: {
            itinerary_plan_id: child.planId, itinerary_route_id: id,
          } });
          for (const marker of hotelMarkers) {
            await db.dvi_itinerary_plan_hotel_details.update({
              where: { itinerary_plan_hotel_details_ID: marker.itinerary_plan_hotel_details_ID }, data: {
                itinerary_route_date: marker.itinerary_route_date && nextNightDate(marker.itinerary_route_date),
                hotel_check_in_date: marker.hotel_check_in_date && nextNightDate(marker.hotel_check_in_date),
                hotel_check_out_date: marker.hotel_check_out_date && nextNightDate(marker.hotel_check_out_date),
              },
            });
          }
          touched.push(id);
        }
        if (redistributed && revisedSource) {
          const id = child.routeIds.get(source.routeId);
          if (!id) throw blocked('The selected stay changed while preparing the revision.');
          await db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: id }, data: { no_of_km: revisedSource.roadKm.toFixed(2) } });
          touched.unshift(id);
          parts.unshift(redistributed.prior);
        }
        const planRow = await db.dvi_itinerary_plan_details.findUniqueOrThrow({ where: { itinerary_plan_ID: child.planId } });
        const rows = await readApprovedRebuildRows(db, child.planId, touched);
        const schedule = parts.map(({ context, validation }, index) => ({ day: { ...context.day, routeId: touched[index] },
          proposed: validation.proposed!, policy: validation.policy, warnings: validation.warnings }));
        const rebuilt = await planApprovedHotspotRebuild(db, planRow, actor, schedule, rows);
        for (const item of rebuilt.timeline.filter(row => row.item_type === 4 && row.status === 1 && !row.deleted)) {
          if (request.includes(venueKey(item.hotspot_ID))) continue;
          const originalId = item.itinerary_route_ID === added.itinerary_route_ID
            ? (retained.includes(item.hotspot_ID) ? departure.itinerary_route_ID : source.routeId) :
            [...child.routeIds.entries()].find(([, id]) => id === item.itinerary_route_ID)?.[0];
          const original = baseRows.timeline.find(row => row.itinerary_route_ID === originalId &&
            row.item_type === 4 && row.status === 1 && !row.deleted && row.hotspot_ID === item.hotspot_ID);
          if (!original) throw blocked('A saved visit could not be matched on the shifted route.');
          item.hotspot_plan_own_way = original.hotspot_plan_own_way;
          item.selection_source = original.selection_source;
          item.selection_reason = original.selection_reason;
          item.selection_evidence = original.selection_evidence;
        }
        await persistApprovedHotspotRebuild(db, child.planId, touched, rebuilt);
        return added.itinerary_route_ID;
      }
      await db.dvi_itinerary_route_details.update({ where: overnight, data: {
        location_id: 0, location_name: city, next_visiting_location: city, route_start_time: time(localDay.start),
        route_end_time: time(localDay.cutoff), no_of_km: localDay.roadKm.toFixed(2), direct_to_next_visiting_place: 0,
        excluded_hotspot_ids: [], via_selected_hotspot_ids: Prisma.DbNull, via_selected_hotspot_groups: Prisma.DbNull,
        same_city_priority_decision: Prisma.DbNull,
      } });
      const lastRoute = await db.dvi_itinerary_route_details.create({ data: {
        ...active, itinerary_plan_ID: child.planId, itinerary_route_date: nextNightDate(departure.itinerary_route_date!),
        location_id: departure.location_id, location_name: departure.location_name,
        next_visiting_location: departure.next_visiting_location, excluded_hotspot_ids: [],
        no_of_days: routes.length + 1, no_of_km: finalDay.roadKm.toFixed(2), route_start_time: time(finalDay.start),
        route_end_time: time(finalDay.cutoff), vehicle_usage: departure.vehicle_usage, createdby: actor, createdon: new Date(),
      } });
      const planRow = await db.dvi_itinerary_plan_details.findUniqueOrThrow({ where: { itinerary_plan_ID: child.planId } });
      const touched = [savedDepartureId, lastRoute.itinerary_route_ID];
      const parts = [local, final];
      if (redistributed && revisedSource) {
        const sourceId = child.routeIds.get(source.routeId);
        if (!sourceId) throw blocked('The last hotel route changed while preparing the revision.');
        await db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: sourceId },
          data: { no_of_km: revisedSource.roadKm.toFixed(2) } });
        touched.unshift(sourceId);
        parts.unshift(redistributed.prior);
      }
      const rows = await readApprovedRebuildRows(db, child.planId, touched);
      const schedule = parts.map(({ context, validation }, index) => ({ day: { ...context.day, routeId: touched[index] },
        proposed: validation.proposed!, policy: validation.policy, warnings: validation.warnings }));
      const rebuilt = await planApprovedHotspotRebuild(db, planRow, actor, schedule, rows);
      for (const item of rebuilt.timeline.filter(row => row.item_type === 4 && row.status === 1 && !row.deleted)) {
        if (request.includes(venueKey(item.hotspot_ID))) continue;
        const originals = item.itinerary_route_ID === touched[0] && redistributed ? sourceVisits :
          redistributed?.moved.includes(item.hotspot_ID) ? sourceVisits : departureVisits;
        const original = originals.find(row => row.hotspot_ID === item.hotspot_ID);
        if (!original) throw blocked('A saved visit could not be matched when building the revised dates.');
        item.selection_source = original.selection_source;
        item.selection_reason = original.selection_reason;
        item.selection_evidence = original.selection_evidence;
      }
      await persistApprovedHotspotRebuild(db, child.planId, touched, rebuilt);
      return savedDepartureId;
    };

    const reconcile: NightEvaluation['reconcile'] = async (db, child) => {
      const childAdvisor = new TripAdvisorContextService(db);
      const childContexts = new DailyOptimizationContextService(db, childAdvisor);
      const childTrip = await childAdvisor.load(child.quoteId, child.planId, true);
      const expected = [...unchanged.map(entry => entry.day), local.context.day, final.context.day, ...laterParts.map(part => part.context.day)];
      const loaded = await Promise.all(expected.map((_, i) =>
        childContexts.load(child.quoteId, i + 1, undefined, [], undefined, undefined, true, childTrip)));
      const routeIds = loaded.map(({ day }) => day.routeId);
      const rows = await readApprovedRebuildRows(db, child.planId, routeIds);
      const point = (day: (typeof expected)[number], ref: string) => {
        const coordinates = day.points.find(item => item.ref === ref)?.point;
        return coordinates ? `${coordinates.lat},${coordinates.lon}` : null;
      };
      const changes = new Map<number, Awaited<ReturnType<typeof measureNightDay>>>();
      const savedEndpoints = new Map<number, NonNullable<ReturnType<typeof planSavedNightEndpoints>['updates']>>();
      const confirmedPending: ReturnType<typeof nightPendingAdmissions> = [];
      const until = Date.now() + 12000;
      for (const [i, { day }] of loaded.entries()) {
        const start = point(day, START) !== point(expected[i], START);
        const end = point(day, END) !== point(expected[i], END);
        if (!start && !end) continue;
        const sourceDate = i < previous.length;
        const measured = sourceDate ? await measureSavedNightEndpoints(day, { start, end }, until) : null;
        const saved = measured && planSavedNightEndpoints(day, rows.timeline.filter(row => row.itinerary_route_ID === day.routeId), measured);
        const nextPending = nightPendingAdmissions(day, rows.timeline.filter(row =>
          row.itinerary_route_ID === day.routeId && row.item_type === 4 && row.status === 1 && !row.deleted,
        ).map(row => row.hotspot_ID));
        confirmedPending.push(...nextPending);
        if (saved?.updates) {
          savedEndpoints.set(i, saved.updates);
          continue;
        }
        const fixed = day.fixed.filter(stop => !request.includes(venueKey(stop.id)));
        const locked = new Set(fixed.map(stop => stop.id));
        const ids = rows.timeline.filter(row => row.itinerary_route_ID === day.routeId && row.item_type === 4 &&
          row.status === 1 && !row.deleted && !locked.has(row.hotspot_ID))
          .sort((a, b) => a.hotspot_order - b.hotspot_order).map(row => row.hotspot_ID);
        // The approved planning preview already disclosed these saved visits and dates.
        // Hotel changes still require a fresh fit, including opening hours and road evidence.
        const earlierDay = changes.get(i - 1);
        const priorArrival = earlierDay && !('reason' in earlierDay)
          ? earlierDay.validation.proposed!.arrival : expected[i - 1]?.arrival;
        const earliest = i === loaded.length - 1 && departurePickupFloor !== undefined && priorArrival !== undefined
          ? Math.max(departurePickupFloor, priorArrival + rest - 1440) : day.start;
        const result = await measureNightDay({ ...day, fixed }, ids, until, undefined, Math.min(day.start, earliest));
        if ('reason' in result) throw new NightHotelRouteConflict(
          `Day ${day.day} (${day.date}) · ${[saved?.reason, result.reason].filter(Boolean).join(' ')}`, day.day, day.date,
        );
        changes.set(i, result);
      }
      const planRow = await db.dvi_itinerary_plan_details.findUniqueOrThrow({ where: { itinerary_plan_ID: child.planId } });
      let lastArrival: number | undefined;
      for (const [i, { day }] of loaded.entries()) {
        const changed = changes.get(i);
        const endpointEdits = savedEndpoints.get(i) ?? [];
        const timeline = endpointEdits.length ? rows.timeline.map(row => {
          const edit = endpointEdits.find(item => item.id === row.route_hotspot_ID);
          return edit ? { ...row, ...edit.data } : row;
        }) : rows.timeline;
        const verified = changed && !('reason' in changed) ? showElasticDay(changed) : savedNightDay(day, { ...rows, timeline });
        if (!verified) throw new NightHotelRouteConflict(`Day ${day.day} (${day.date}) · The saved arrival and travel times could not be verified.`, day.day, day.date);
        if (lastArrival !== undefined && 1440 + verified.start - lastArrival < rest) {
          throw new NightHotelRouteConflict(`Day ${day.day} (${day.date}) · The hotel arrival and pickup leave less than ${rest} minutes of overnight driver rest.`, day.day, day.date);
        }
        lastArrival = verified.arrival;
        if (endpointEdits.length) {
          for (const { id, data } of endpointEdits) {
            await db.dvi_itinerary_route_hotspot_details.update({ where: { route_hotspot_ID: id }, data });
          }
          await db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: day.routeId },
            data: { no_of_km: verified.roadKm.toFixed(2) } });
        }
        if (!changed || 'reason' in changed) continue;
        const schedule = [{ day: changed.context.day, proposed: changed.validation.proposed!,
          policy: changed.validation.policy, warnings: changed.validation.warnings }];
        const dayRows = await readApprovedRebuildRows(db, child.planId, [day.routeId]);
        const rebuilt = await planApprovedHotspotRebuild(db, planRow, actor, schedule, dayRows);
        for (const item of rebuilt.timeline.filter(row => row.item_type === 4 && row.status === 1 && !row.deleted)) {
          const prior = dayRows.timeline.find(row => row.item_type === 4 && row.status === 1 &&
            !row.deleted && row.hotspot_ID === item.hotspot_ID);
          if (!prior) throw blocked('A saved visit could not be matched after the hotel rebuild.');
          item.hotspot_plan_own_way = prior.hotspot_plan_own_way;
          item.selection_source = prior.selection_source;
          item.selection_reason = prior.selection_reason;
          item.selection_evidence = prior.selection_evidence;
        }
        await persistApprovedHotspotRebuild(db, child.planId, [day.routeId], rebuilt);
        await db.dvi_itinerary_route_details.update({ where: { itinerary_route_ID: day.routeId },
          data: { no_of_km: verified.roadKm.toFixed(2), route_start_time: time(verified.start) } });
      }
      // Protect the new requests once the last route recheck against the selected hotels is complete.
      const requestedIds = [...local.selected, ...final.selected].filter(id => request.includes(venueKey(id)));
      if (requestedIds.length) {
        const marked = await db.dvi_itinerary_route_hotspot_details.updateMany({
          where: { itinerary_plan_ID: child.planId, itinerary_route_ID: { in: routeIds.slice(insertionIndex, insertionIndex + 2) },
            hotspot_ID: { in: requestedIds }, item_type: 4, ...active },
          data: { hotspot_plan_own_way: 1, selection_source: 'elastic-manual',
            selection_reason: 'Requested visit verified on the revised itinerary.' },
        });
        if (marked.count !== request.length) throw blocked('The rebuilt routes did not preserve every requested visit.');
      }
      const touched = routeIds;
      const vehicleTypes = [...new Set(state.fleet.vehicles.filter(row => row.status === 1 && !row.deleted)
        .map(vehicle => vehicle.vehicle_type_id))];
      if (vehicleTypes.length) {
        await this.vehicles.rebuildEligibleVendorList({ planId: child.planId, createdBy: actor, tx: db,
          beforeVehicleDetailsBuild: ({ tx: permitDb }) => this.permits.rebuildPermitCharges(permitDb, child.planId, actor) });
        for (const type of vehicleTypes) {
          const eligible = await db.dvi_itinerary_plan_vendor_eligible_list.findMany({
            where: { itinerary_plan_id: child.planId, vehicle_type_id: type, ...active, vehicle_grand_total: { gt: 0 } },
          });
          const complete = await Promise.all(eligible.map(async offer => {
            const priced = await db.dvi_itinerary_plan_vendor_vehicle_details.findMany({ where: {
              itinerary_plan_id: child.planId, itinerary_plan_vendor_eligible_ID: offer.itinerary_plan_vendor_eligible_ID, ...active,
              vehicle_rental_charges: { gt: 0 },
            }, select: { itinerary_route_id: true } });
            return touched.every(route => priced.some(day => day.itinerary_route_id === route)) ? offer : null;
          }));
          if (!complete.some(Boolean) || complete.some((offer, i) => !offer && eligible[i].itineary_plan_assigned_status === 1)) {
            throw blocked('The vehicle provider has no complete tariff and availability for the revised transport dates.');
          }
          if (complete.some(offer => !offer)) {
            throw blocked('One or more active vehicle offers could not be repriced across the revised transport dates.');
          }
          const assigned = state.fleet.vendors.filter(offer => offer.status === 1 && !offer.deleted &&
            offer.vehicle_type_id === type && offer.itineary_plan_assigned_status === 1);
          if (assigned.some(offer => !eligible.some(row => row.vendor_id === offer.vendor_id && row.itineary_plan_assigned_status === 1))) {
            throw blocked('The assigned vehicle vendor could not be preserved across the revised transport dates.');
          }
        }
      }
      return confirmedPending;
    };
    return {
      stage, reconcile, loadMaps, unchangedDays: previous.length - Number(!!redistributed),
      offer: { nights: plan.no_of_nights + 1, from, oldEnd, newEnd: nightDate(newEnd),
        expiresAt: expiresAt.toISOString(), days: [...previous.map(day => day!), ...revisedDays],
       ...(pendingAdmissions.length && { pendingAdmissions }),
       ...(departurePickupFloor !== undefined && { departurePickupFloor }),
       ...(redistributed && {
          movedVisits: redistributed.moved.map(id => ({
            id, name: localDay.stops.find(stop => stop.id === id)!.name, fromDay: source.day, toDay: localDay.day,
           })),
        }) },
    };
  }
}
