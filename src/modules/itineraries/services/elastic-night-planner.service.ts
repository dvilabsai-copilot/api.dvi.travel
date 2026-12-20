import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  persistApprovedHotspotRebuild, planApprovedHotspotRebuild, readApprovedRebuildRows,
} from '../engines/helpers/approved-hotspot-rebuild';
import { ItineraryVehiclesEngine } from '../engines/itinerary-vehicles.engine';
import { RouteEngineService } from '../engines/route-engine.service';
import { HotelPricingService } from '../hotels/hotel-pricing.service';
import { ItineraryDetailsService } from '../itinerary-details.service';
import { DailyOptimizationContextService } from './daily-optimization-context';
import type { ElasticDraft, NightHotelAvailability } from './elastic-contract';
import { extensionHotelGroup, verifyExtendedHotel } from './elastic-night-hotel';
import { NightPlanner, type NightEvaluation } from './elastic-night';
import { makeExtraHotelDay, measureNightDay, nextNightDate, nightDate, savedNightDay } from './elastic-night-schedule';
import { showElasticDay } from './elastic-preview';
import { proposedSmartAddRoadShapes } from './trip-advisor-road';
import { cityKey, destinationJson } from './destination-intelligence.service';
import { HotelAvailabilitySnapshotService } from './hotel-availability-snapshot.service';
import { HotelStayBlockValidationService } from './hotel-stay-block-validation.service';
import { approvalHash, protectedItineraryState } from './itinerary-approval-state';
import { isTerminalLocation } from './same-city-cross-day-optimizer.shared';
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
    private readonly availability: HotelStayBlockValidationService,
    private readonly hotels: HotelPricingService,
    private readonly details: ItineraryDetailsService,
    private readonly hotelSnapshots: HotelAvailabilitySnapshotService,
    private readonly vehicles: ItineraryVehiclesEngine,
    private readonly permits: RouteEngineService,
  ) { super(); }

  async evaluate(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date) {
    let hotel: NightHotelAvailability | undefined;
    try {
      return await this.price(tx, scope, draft, expiresAt, verified => { hotel = verified; });
    } catch (error) {
      if (error instanceof ConflictException || error instanceof BadRequestException) return { reason: error.message, hotel };
      this.log.error('Extra-night quote verification failed', error instanceof Error ? error.stack : undefined);
      return { reason: 'The revised itinerary or its charges could not be verified. Check the quote again.', hotel };
    }
  }

  private async price(tx: Tx, scope: Scope, draft: ElasticDraft, expiresAt: Date,
    onHotelVerified: (hotel: NightHotelAvailability) => void): Promise<NightEvaluation> {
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
    const departure = routes.at(-1);
    const lastHotel = routes.at(-2);
    const selected = routes.find(row => row.itinerary_route_ID === routeId);
    if (!departure || !lastHotel || !selected ||
        routes.length !== plan.no_of_nights + 1 || routes.length !== plan.no_of_days ||
        routes.some((row, index) => !row.itinerary_route_date || row.no_of_days !== index + 1 ||
          nightDate(row.itinerary_route_date) !== nightDate(new Date(Date.parse(from) + index * 86_400_000))) ||
        nightDate(departure.itinerary_route_date!) !== oldEnd) throw blocked('The quote needs consecutive saved days and a departure date.');
    const city = lastHotel.next_visiting_location ?? '';
    if (!cityKey(city) || cityKey(selected.next_visiting_location ?? '') !== cityKey(city) ||
        cityKey(departure.location_name ?? '') !== cityKey(city)) {
      throw blocked('Open Smart Add on the final hotel stay. Extending an earlier stay would change later hotel and transfer dates.');
    }
    if (plan.departure_type === 1 || plan.departure_type === 2 ||
        isTerminalLocation(plan.departure_location ?? '') || isTerminalLocation(departure.next_visiting_location ?? '')) {
      throw blocked('The saved airport or rail departure is protected. Verify a new departure date before adding a night.');
    }
    const rest = Number(process.env.ELASTIC_HOTEL_MIN_REST_MINUTES);
    if (!Number.isInteger(rest) || rest < 480 || rest > 900) throw blocked('The operator has not configured overnight driver rest for a revised trip.');
    const overnightWhere = { itinerary_plan_id: planId, ...active };
    const departureWhere = { itinerary_plan_ID: planId, itinerary_route_ID: departure.itinerary_route_ID, ...active };
    const [bookings, blocks, activities, guides, vias, hotelRows, baseRows] = await Promise.all([
      tx.dvi_itinerary_offline_hotel_booking.count({ where: { itinerary_plan_id: planId } }),
      tx.dvi_hotel_block_request.count({ where: { itinerary_plan_id: planId } }),
      tx.dvi_itinerary_route_activity_details.count({ where: departureWhere }),
      tx.dvi_itinerary_route_guide_details.count({ where: departureWhere }),
      tx.dvi_itinerary_via_route_details.count({ where: departureWhere }),
      tx.dvi_itinerary_plan_hotel_details.findMany({ where: { ...overnightWhere, hotel_id: { gt: 0 } } }),
      readApprovedRebuildRows(tx, planId, routes.map(route => route.itinerary_route_ID)),
    ]);
    if (bookings || blocks || hotelRows.some(hotel => hotel.manual_confirmation_status !== 'NOT_STARTED' ||
        !['NOT_REQUESTED', 'NOT_REQUIRED'].includes(hotel.hotel_approval_status))) {
      throw blocked('A room confirmation or block protects this itinerary from date changes.');
    }
    const departureVisits = baseRows.timeline.filter(row => row.itinerary_route_ID === departure.itinerary_route_ID &&
      row.status === 1 && !row.deleted && row.item_type === 4);
    if (departure.own_transport_confirmed || activities || guides || vias || departureVisits.some(row => row.hotspot_plan_own_way === 1)) {
      throw blocked('A saved departure-day visit, transfer, guide or activity needs rebooking before the date can move.');
    }
    const group = extensionHotelGroup(hotelRows, plan, routes);
    if (!group) throw blocked('Select a priced hotel for each saved night before checking the extended quote.');
    const hotel = await verifyExtendedHotel(tx, this.availability, this.hotels, plan, routes, group.rows, newEnd);
    if ('reason' in hotel) throw blocked(hotel.reason!);
    const verifiedHotel = { name: hotel.name, rooms: hotel.quantity, night: oldEnd };
    onHotelVerified(verifiedHotel);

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
    const load = (number: number, date?: string, ids: number[] = []) =>
      contexts.load(quote, number, date, ids, undefined, undefined, true, trip);
    const [unchanged, extra, last] = await Promise.all([
      Promise.all(routes.slice(0, -1).map((_, index) => load(index + 1))),
      load(routes.length - 1, oldEnd, request),
      load(routes.length, nightDate(newEnd)),
    ]);
    const previous = unchanged.map(({ day }) => savedNightDay(day, baseRows));
    if (previous.some(day => day === null)) {
      throw blocked('A saved day lacks complete travel evidence.');
    }
    const entranceIds = request.map(id => extra.day.candidates.find(venue => venueKey(venue.id) === id &&
      venue.membership.some(member => !member.includes('corridor')) && !venue.routingHold && !venue.bookedAdmission)?.id ?? 0);
    if (entranceIds.some(id => !id)) throw blocked('The added hotel day cannot verify the location or admission of every requested visit.');
    const added = makeExtraHotelDay(extra.day, departure.itinerary_route_ID, oldEnd, city, entranceIds);
    if (!added) throw blocked('The selected hotel or a requested place needs a verified map pin.');
    if (added.vehicle !== 'active' && added.vehicle !== 'own') {
      throw blocked('A vehicle or confirmed own transport must be available on the added day.');
    }
    const until = Date.now() + 9000;
    if (last.day.fixed.length) throw blocked('A fixed visit prevents moving the saved departure day.');
    const departureOrder = last.day.saved.stops.filter(stop => stop.kind === 'visit').map(stop => Number(stop.ref.slice(1)));
    if (departureOrder.length !== departureVisits.length) throw blocked('The saved departure-day visits could not be matched for the revised date.');
    const [local, final] = await Promise.all([
      measureNightDay(added, entranceIds, until),
      measureNightDay({ ...last.day, day: routes.length + 1 }, departureOrder, until),
    ]);
    if ('reason' in local) throw blocked(`Added hotel day ${oldEnd} · ${local.reason}`);
    if ('reason' in final) throw blocked(`Revised departure ${nightDate(newEnd)} · ${final.reason}`);
    const localDay = showElasticDay(local);
    const finalDay = showElasticDay(final);
    if (1440 + localDay.start - previous.at(-1)!.arrival < rest || 1440 + finalDay.start - localDay.arrival < rest) {
      throw blocked('The revised dates do not leave the required rest before pickup or departure.');
    }
    const loadMaps = async () => {
      const routeMaps = await Promise.all([local, final].map(async ({ context: { day, roads }, validation }) => {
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
    const [before, frozenHotels, rooms] = await Promise.all([
      this.details.getItineraryDetails(quote, group.group),
      this.hotelSnapshots.readPersisted(quote, { page: 1, pageSize: 0, groupType: group.group }),
      tx.dvi_itinerary_plan_hotel_room_details.findMany({ where: { ...overnightWhere, group_type: group.group } }),
    ]);
    const frozen = { overallCost: before.overallCost, costBreakdown: destinationJson(before.costBreakdown), hotels: destinationJson(frozenHotels) };
    const cost = (facts: typeof before.costBreakdown) => ({
      hotel: facts.totalHotelAmount ?? 0, vehicle: facts.totalVehicleAmount ?? 0,
    });
    const stage: NightEvaluation['stage'] = async (db, child) => {
      const savedDepartureId = child.routeIds.get(departure.itinerary_route_ID);
      if (!savedDepartureId) throw blocked('The departure route changed while preparing the revision.');
      const overnight = { itinerary_route_ID: savedDepartureId };
      await db.dvi_itinerary_plan_details.update({ where: { itinerary_plan_ID: child.planId }, data: {
        trip_end_date_and_time: newEnd, no_of_days: routes.length + 1, no_of_nights: plan.no_of_nights + 1,
        no_of_routes: routes.length + 1, selected_hotel_group_type: group.group,
      } });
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
      const rows = await readApprovedRebuildRows(db, child.planId, touched);
      const schedule = [local, final].map(({ context, validation }, index) => ({ day: { ...context.day, routeId: touched[index] },
        proposed: validation.proposed!, policy: validation.policy, warnings: validation.warnings }));
      const rebuilt = await planApprovedHotspotRebuild(db, planRow, actor, schedule, rows);
      for (const item of rebuilt.timeline.filter(row => row.itinerary_route_ID === savedDepartureId && row.item_type === 4 &&
          row.status === 1 && !row.deleted)) {
        item.hotspot_plan_own_way = 1;
        item.selection_source = 'elastic-manual';
        item.selection_reason = 'Requested visit verified on the added hotel night.';
      }
      await persistApprovedHotspotRebuild(db, child.planId, touched, rebuilt);
      for (const { itinerary_plan_hotel_details_ID: original, ...row } of hotel.rows) {
        const route = child.routeIds.get(row.itinerary_route_id);
        if (!route) throw blocked('The selected hotel no longer matches the itinerary dates.');
        const persisted = await db.dvi_itinerary_plan_hotel_details.create({ data: {
          ...row, itinerary_plan_id: child.planId, itinerary_route_id: route,
        } });
        const originalRooms = rooms.filter(room => room.itinerary_plan_hotel_details_id === original);
        const repriced = hotel.candidate.routeIds.includes(row.itinerary_route_id);
        if (!repriced && originalRooms.length) {
          await db.dvi_itinerary_plan_hotel_room_details.createMany({ data: originalRooms.map(
            ({ itinerary_plan_hotel_room_details_ID: _, ...room }) => ({
              ...room, itinerary_plan_hotel_details_id: persisted.itinerary_plan_hotel_details_ID,
              itinerary_plan_id: child.planId, itinerary_route_id: route, itinerary_route_date: row.itinerary_route_date,
            })) });
        } else if (repriced) {
          await db.dvi_itinerary_plan_hotel_room_details.create({ data: {
            ...active, itinerary_plan_hotel_details_id: persisted.itinerary_plan_hotel_details_ID,
            itinerary_plan_id: child.planId, itinerary_route_id: route, itinerary_route_date: row.itinerary_route_date,
            group_type: group.group, hotel_id: row.hotel_id, room_id: hotel.roomId, room_type_id: hotel.roomId,
            room_qty: hotel.quantity, room_rate: row.total_room_cost / hotel.quantity,
            total_room_cost: row.total_room_cost, createdby: actor, createdon: new Date(),
          } });
        }
      }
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
      const result = await this.details.pricePendingRevision(db, child.quoteId, group.group);
      if (!/^\d+\.\d\d$/.test(result.overallCost) || Number(result.overallCost) <= 0 ||
          !result.costBreakdown.totalHotelAmount || (vehicleTypes.length && !result.costBreakdown.totalVehicleAmount)) {
        throw blocked('The revised quote is missing room or vehicle charges.');
      }
      return { total: result.overallCost, searchId: approvalHash([hotel.candidate, hotel.rates]),
        components: cost(result.costBreakdown),
        pricingHash: approvalHash(Object.fromEntries(Object.entries(result.costBreakdown)
          .filter(([, value]) => typeof value === 'number'))),
      };
    };
    return {
      frozen, stage, loadMaps, unchangedDays: previous.length, hotel: verifiedHotel,
      complete(priced) {
        return {
          offer: { nights: plan.no_of_nights + 1, from, oldEnd, newEnd: nightDate(newEnd), currency: 'INR',
            before: before.overallCost, after: priced.total,
            delta: new Prisma.Decimal(priced.total).sub(before.overallCost).toFixed(2), expiresAt: expiresAt.toISOString(),
            days: [...previous.map(day => day!), localDay, finalDay],
            hotel: verifiedHotel,
            ...(priced.components && { components: { before: cost(before.costBreakdown), after: priced.components } }),
          },
          evidence: {
            rooms: approvalHash(hotel.candidate), rates: approvalHash(hotel.rates), vehicles: priced.pricingHash ?? '',
            driverRest: String(rest), transfers: approvalHash([departure, finalDay]), bookings: approvalHash([bookings, blocks, activities, guides]),
            laterDays: approvalHash([routes, newEnd]), openings: approvalHash(local.context.day.candidates), roads: approvalHash([localDay, finalDay]),
          },
        };
      },
    };
  }
}
