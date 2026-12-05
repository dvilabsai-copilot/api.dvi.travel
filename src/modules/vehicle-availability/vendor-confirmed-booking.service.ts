// DVI_VENDOR_VOUCHER_COMPAT_V8: compatible with legacy local Voucher table.
// DVI_VENDOR_CONFIRMED_WORKSPACE_V3
// Vendor-only booking operations. Intentionally independent of legacy
// VehicleAvailabilityService methods (which differ between local branches).
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';

const positiveId = (value: unknown, label: string): number => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new BadRequestException(`${label} must be a valid positive integer.`);
  return n;
};
const n = (value: unknown): number => Number(value ?? 0) || 0;
const str = (value: unknown): string => String(value ?? '').trim();
const regKey = (value: unknown): string => str(value).toUpperCase().replace(/[\s-]+/g, '');
const active = { status: 1, deleted: 0 };

type Scope = {
  userId: number;
  vendorId: number;
  vendorName: string;
  planId: number;
  start: Date;
  end: Date;
};

type Requirement = { vendorVehicleTypeId: number; masterVehicleTypeId: number; label: string };

@Injectable()
export class VendorConfirmedBookingService {
  constructor(private readonly prisma: PrismaService) {}

  private db(tx?: Prisma.TransactionClient): any {
    // Resolve delegates at runtime: older locally installed Prisma clients may lack
    // optional models. A missing *required* model must cause a clear hard failure.
    return tx ?? this.prisma;
  }

  private must(db: any, name: string): any {
    const model = db[name];
    if (!model || typeof model.findMany !== 'function') {
      throw new BadRequestException(`Local backend needs its existing Prisma model ${name}. No changes saved.`);
    }
    return model;
  }

  private async scope(userIdRaw: string, planIdRaw: number, db = this.db()): Promise<Scope> {
    const planId = positiveId(planIdRaw, 'itineraryPlanId');
    if (!/^\d+$/.test(userIdRaw || '')) throw new ForbiddenException('Valid Vendor session required.');
    const userId = Number(userIdRaw);
    if (!Number.isSafeInteger(userId) || userId < 1) throw new ForbiddenException('Invalid Vendor session.');
    const user = await this.must(db, 'dvi_users').findFirst({
      where: { userID: BigInt(userIdRaw), roleID: 2, status: 1, deleted: 0, userapproved: 1, userbanned: 0 },
      select: { vendor_id: true },
    });
    const vendorId = n(user?.vendor_id);
    if (!Number.isSafeInteger(vendorId) || vendorId < 1) throw new ForbiddenException('No linked Vendor account.');
    const [vendor, allocation, plan, cancellation] = await Promise.all([
      this.must(db, 'dvi_vendor_details').findFirst({
        where: { vendor_id: vendorId, ...active }, select: { vendor_name: true },
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_vendor_eligible_list').findFirst({
        where: { itinerary_plan_id: planId, vendor_id: vendorId,
          itineary_plan_assigned_status: 1, ...active }, select: { itinerary_plan_id: true },
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_details').findFirst({
        where: { itinerary_plan_ID: planId, ...active },
        orderBy: { confirmed_itinerary_plan_ID: 'desc' },
        select: { trip_start_date_and_time: true, trip_end_date_and_time: true,
          itinerary_cancellation_status: true },
      }),
      this.must(db, 'dvi_cancelled_itineraries').findFirst({
        where: { itinerary_plan_id: planId, cancellation_status: 'completed', modify_vehicle: 1, ...active },
        select: { cancelled_itinerary_ID: true },
      }),
    ]);
    // Optional revision check on older local Prisma schemas.
    const revisionModel = db.dvi_itinerary_quote_revision;
    const revision = revisionModel && typeof revisionModel.findFirst === 'function'
      ? await revisionModel.findFirst({ where: { plan_id: planId }, select: { status: true, superseded_at: true } })
      : null;
    if (!vendor || !allocation) throw new ForbiddenException('This booking does not belong to your Vendor.');
    if (!plan) throw new NotFoundException('Confirmed booking not found.');
    if (cancellation || n(plan.itinerary_cancellation_status) === 1 ||
        (revision && (revision.status !== 'READY' || revision.superseded_at))) {
      throw new BadRequestException('Booking cancelled or superseded.');
    }
    const start = plan.trip_start_date_and_time;
    const end = plan.trip_end_date_and_time;
    if (!(start instanceof Date) || !(end instanceof Date) ||
        !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
      throw new BadRequestException('Confirmed booking travel dates are not valid.');
    }
    return { userId, vendorId, vendorName: str(vendor.vendor_name) || 'My Vendor', planId, start, end };
  }

  // DVI_VENDOR_FLEET_DRIVER_V5: resolve assigned vendor-specific vehicle types
  // from confirmed requirements AND vendor-eligible rows, never from other vendors.
  private async requirements(db: any, scope: Scope): Promise<Requirement[]> {
    const [requested, eligible, vouchers, mappings, typeNames] = await Promise.all([
      this.must(db, 'dvi_confirmed_itinerary_plan_vendor_vehicle_details').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active },
        select: { vendor_vehicle_type_id: true, vehicle_type_id: true },
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_vendor_eligible_list').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          itineary_plan_assigned_status: 1, ...active },
        select: { vendor_vehicle_type_id: true, vehicle_type_id: true },
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_vehicle_voucher_details').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active },
        select: { vehicle_type_id: true },
      }),
      this.must(db, 'dvi_vendor_vehicle_types').findMany({
        where: { vendor_id: scope.vendorId, ...active },
        select: { vendor_vehicle_type_ID: true, vehicle_type_id: true },
      }),
      this.must(db, 'dvi_vehicle_type').findMany({
        select: { vehicle_type_id: true, vehicle_type_title: true },
      }),
    ]);
    const titles = new Map<number, string>(typeNames.map((t: any) =>
      [n(t.vehicle_type_id), str(t.vehicle_type_title)]));
    const result = new Map<number, Requirement>();
    const addVerified = (vendorTypeRaw: unknown, masterTypeRaw: unknown) => {
      const vendorTypeId = n(vendorTypeRaw);
      const masterTypeId = n(masterTypeRaw);
      let mapping: any;
      if (vendorTypeId > 0) {
        const exact = mappings.filter((m: any) => n(m.vendor_vehicle_type_ID) === vendorTypeId);
        if (exact.length === 1 &&
            (masterTypeId === 0 || masterTypeId === n(exact[0].vehicle_type_id))) {
          mapping = exact[0];
        }
        // Explicit non-zero mapping that disagrees with the master is ambiguous.
        if (exact.length > 0 && !mapping) return;
      }
      if (!mapping && masterTypeId > 0) {
        const byMaster = mappings.filter((m: any) => n(m.vehicle_type_id) === masterTypeId);
        if (byMaster.length === 1) mapping = byMaster[0];
      }
      if (!mapping) return;
      const vendorVehicleTypeId = n(mapping.vendor_vehicle_type_ID);
      const masterVehicleTypeId = n(mapping.vehicle_type_id);
      if (!vendorVehicleTypeId || !masterVehicleTypeId) return;
      result.set(vendorVehicleTypeId, {
        vendorVehicleTypeId,
        masterVehicleTypeId,
        label: titles.get(masterVehicleTypeId) || 'Vendor vehicle',
      });
    };
    for (const row of requested) addVerified(row.vendor_vehicle_type_id, row.vehicle_type_id);
    // Eligible rows contain vendor_vehicle_type_id: don't drop this mapping.
    for (const row of eligible) addVerified(row.vendor_vehicle_type_id, row.vehicle_type_id);
    // Legacy vouchers may store either the vendor-type ID or the master-type ID.
    if (!result.size) for (const row of vouchers) {
      const typeId = n(row.vehicle_type_id);
      const options = mappings.filter((m: any) =>
        n(m.vendor_vehicle_type_ID) === typeId || n(m.vehicle_type_id) === typeId);
      if (options.length === 1) {
        addVerified(options[0].vendor_vehicle_type_ID, options[0].vehicle_type_id);
      }
    }
    return [...result.values()];
  }

  private async fleet(db: any, scope: Scope, requirements: Requirement[]) {
    if (!requirements.length) return [];
    const raw = await this.must(db, 'dvi_vehicle').findMany({
      where: { vendor_id: scope.vendorId, ...active },
      select: { vehicle_id: true, vehicle_type_id: true, registration_number: true },
    });
    const allRegistrations = await this.must(db, 'dvi_vehicle').findMany({
      where: active, select: { vehicle_id: true, registration_number: true },
    });
    const count = new Map<string, number>();
    for (const row of allRegistrations) {
      const key = regKey(row.registration_number);
      if (key) count.set(key, (count.get(key) ?? 0) + 1);
    }
    const assignments = await this.must(db, 'dvi_confirmed_itinerary_vendor_vehicle_assigned').findMany({
      where: { status: 1, deleted: 0, assigned_vehicle_status: 1,
        trip_start_date_and_time: { lt: scope.end }, trip_end_date_and_time: { gt: scope.start } },
      select: { vehicle_id: true, itinerary_plan_id: true, vendor_id: true, vendor_vehicle_type_id: true },
    });
    const keysById = new Map(allRegistrations.map((v: any) => [n(v.vehicle_id), regKey(v.registration_number)]));
    const busy = (v: any) => assignments.some((a: any) =>
      n(a.itinerary_plan_id) !== scope.planId &&
      (n(a.vehicle_id) === n(v.vehicle_id) ||
       (regKey(v.registration_number) && keysById.get(n(a.vehicle_id)) === regKey(v.registration_number))));
    // The saved assignment for this vendor+group is allowed to be displayed.
    return raw.flatMap((v: any) => {
      const matches = requirements.filter(r =>
        [r.vendorVehicleTypeId, r.masterVehicleTypeId].includes(n(v.vehicle_type_id)));
      if (matches.length !== 1) return [];
      const r = matches[0];
      const current = assignments.filter((a: any) => n(a.itinerary_plan_id) === scope.planId &&
        n(a.vendor_id) === scope.vendorId && n(a.vendor_vehicle_type_id) === r.vendorVehicleTypeId &&
        n(a.vehicle_id) === n(v.vehicle_id));
      const reg = regKey(v.registration_number);
      const valid = Boolean(reg) && (count.get(reg) ?? 0) === 1 && !busy(v);
      return [{ vehicleId: n(v.vehicle_id), vendorId: scope.vendorId,
        vendorVehicleTypeId: r.vendorVehicleTypeId, vehicleTypeTitle: r.label,
        registrationNumber: str(v.registration_number), isAvailable: valid,
        isAssignedToCurrent: current.length === 1,
        availability: !reg || (count.get(reg) ?? 0) > 1 ? 'registration_conflict' : busy(v) ? 'on_trip' : 'available',
        driverId: null, driverName: '' }];
    }).sort((a: any, b: any) => a.registrationNumber.localeCompare(b.registrationNumber));
  }

  private async driverOptions(db: any, scope: Scope, reqs: Requirement[]) {
    if (!reqs.length) return [];
    const drivers = await this.must(db, 'dvi_driver_details').findMany({
      where: { vendor_id: scope.vendorId, ...active },
      select: { driver_id: true, driver_name: true, driver_primary_mobile_number: true, vehicle_type_id: true },
    });
    const busy = await this.must(db, 'dvi_confirmed_itinerary_vendor_driver_assigned').findMany({
      where: { ...active, assigned_driver_status: 1,
        trip_start_date_and_time: { lt: scope.end }, trip_end_date_and_time: { gt: scope.start } },
      select: { driver_id: true, itinerary_plan_id: true, vendor_id: true, vendor_vehicle_type_id: true },
    });
    const saved = busy.filter((a: any) => n(a.itinerary_plan_id) === scope.planId && n(a.vendor_id) === scope.vendorId);
    return drivers.flatMap((d: any) => {
      // A driver with a legacy untyped (0) vehicle field is safe only when this vendor booking has exactly one vehicle type.
      const matches = reqs.filter(r => [r.masterVehicleTypeId, r.vendorVehicleTypeId].includes(n(d.vehicle_type_id)) ||
        (n(d.vehicle_type_id) === 0 && reqs.length === 1));
      if (matches.length !== 1) return [];
      const r = matches[0];
      const another = busy.some((a: any) => n(a.driver_id) === n(d.driver_id) && (
        n(a.itinerary_plan_id) !== scope.planId || n(a.vendor_id) !== scope.vendorId || n(a.vendor_vehicle_type_id) !== r.vendorVehicleTypeId));
      const isAssignedToCurrent = saved.some((a: any) => n(a.driver_id) === n(d.driver_id) && n(a.vendor_vehicle_type_id) === r.vendorVehicleTypeId);
      return [{ driverId: n(d.driver_id), vendorVehicleTypeId: r.vendorVehicleTypeId,
        name: str(d.driver_name), mobile: str(d.driver_primary_mobile_number),
        label: str(d.driver_name) + (d.driver_primary_mobile_number ? ` — ${str(d.driver_primary_mobile_number)}` : ''),
        availability: another ? 'on_trip' : 'available', isAvailable: !another, isAssignedToCurrent }];
    });
  }

  // DVI_VENDOR_CONFIRM_WAITLIST_SEPARATE_V7
  // An eligible Vendor can reply even before DVI has generated a vehicle voucher.
  // Never infer booking ownership from browser-provided Vendor IDs.
  private async confirmationTargets(db: any, scope: Scope) {
    const [eligible, vouchers, mappings, names] = await Promise.all([
      this.must(db, 'dvi_confirmed_itinerary_plan_vendor_eligible_list').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          itineary_plan_assigned_status: 1, ...active },
        select: {
          confirmed_itinerary_plan_vendor_eligible_ID: true,
          itinerary_plan_vendor_eligible_ID: true,
          vendor_vehicle_type_id: true,
          vehicle_type_id: true,
          vendor_branch_id: true,
          vehicle_id: true,
        },
        orderBy: { confirmed_itinerary_plan_vendor_eligible_ID: 'asc' },
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_vehicle_voucher_details').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active },
        select: {
          cnf_itinerary_plan_vehicle_voucher_details_ID: true,
          confirmed_itinerary_plan_vendor_eligible_ID: true,
          itinerary_plan_vendor_eligible_ID: true,
          vehicle_type_id: true,
          vehicle_booking_status: true,
          vehicle_confirmation_status_remarks: true,
        },
        orderBy: { cnf_itinerary_plan_vehicle_voucher_details_ID: 'asc' },
      }),
      this.must(db, 'dvi_vendor_vehicle_types').findMany({
        where: { vendor_id: scope.vendorId, ...active },
        select: { vendor_vehicle_type_ID: true, vehicle_type_id: true },
      }),
      this.must(db, 'dvi_vehicle_type').findMany({
        select: { vehicle_type_id: true, vehicle_type_title: true },
      }),
    ]);
    const typeName = new Map<number, string>(names.map((row: any) =>
      [n(row.vehicle_type_id), str(row.vehicle_type_title)]));
    return eligible.map((item: any) => {
      const eligibleId = n(item.confirmed_itinerary_plan_vendor_eligible_ID);
      const originalEligibleId = n(item.itinerary_plan_vendor_eligible_ID);
      const mappingId = n(item.vendor_vehicle_type_id);
      const matchingMappings = mappings.filter((row: any) =>
        (mappingId > 0 && n(row.vendor_vehicle_type_ID) === mappingId) ||
        (n(item.vehicle_type_id) > 0 && n(row.vehicle_type_id) === n(item.vehicle_type_id)));
      const exact = matchingMappings.filter((row: any) => n(row.vendor_vehicle_type_ID) === mappingId);
      const mapping = exact.length === 1 ? exact[0] : matchingMappings.length === 1 ? matchingMappings[0] : null;
      const vehicleTypeId = n(item.vehicle_type_id) || n(mapping?.vehicle_type_id);
      // A previously issued voucher must match THIS eligible vendor allocation.
      // Allow old unlinked voucher records only when their type match is unambiguous.
      const linked = vouchers.filter((v: any) =>
        n(v.confirmed_itinerary_plan_vendor_eligible_ID) === eligibleId ||
        (originalEligibleId > 0 && n(v.itinerary_plan_vendor_eligible_ID) === originalEligibleId));
      const legacy = vouchers.filter((v: any) =>
        n(v.confirmed_itinerary_plan_vendor_eligible_ID) === 0 &&
        n(v.itinerary_plan_vendor_eligible_ID) === 0 &&
        vehicleTypeId > 0 && n(v.vehicle_type_id) === vehicleTypeId);
      const eligibleSameType = eligible.filter((e: any) =>
        n(e.vehicle_type_id) === vehicleTypeId);
      const matched = linked.length ? linked :
        (eligibleSameType.length === 1 ? legacy : []);
      const ambiguous = matched.length > 1 ||
        (linked.length === 0 && legacy.length > 0 && eligibleSameType.length !== 1);
      const voucher = matched.length === 1 ? matched[0] : null;
      return {
        eligibleId,
        originalEligibleId,
        voucherId: voucher ? n(voucher.cnf_itinerary_plan_vehicle_voucher_details_ID) : null,
        vehicleTypeId,
        vendorBranchId: n(item.vendor_branch_id),
        vehicleId: n(item.vehicle_id),
        label: typeName.get(vehicleTypeId) || (vehicleTypeId > 0 ? `Vehicle type #${vehicleTypeId}` : 'Unknown vehicle type'),
        bookingStatus: voucher ? n(voucher.vehicle_booking_status) : 1,
        waitlistReason: voucher ? str(voucher.vehicle_confirmation_status_remarks) : '',
        canRespond: eligibleId > 0 && vehicleTypeId > 0 && !ambiguous,
        error: ambiguous ? 'Multiple or ambiguous Vendor vouchers exist for this vehicle type. Contact DVI.' :
          (vehicleTypeId <= 0 ? 'The booking has no valid assigned vehicle type. Contact DVI.' : ''),
      };
    });
  }

  async get(userId: string, planId: number) {
    const db = this.db();
    const scope = await this.scope(userId, planId, db);
    const reqs = await this.requirements(db, scope);
    const [vehicles, drivers, vouchers] = await Promise.all([
      this.fleet(db, scope, reqs), this.driverOptions(db, scope, reqs),
      this.must(db, 'dvi_confirmed_itinerary_plan_vehicle_voucher_details').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active },
        select: { cnf_itinerary_plan_vehicle_voucher_details_ID: true, vehicle_booking_status: true,
          vehicle_confirmed_reservation: true, vehicle_type_id: true },
        orderBy: { cnf_itinerary_plan_vehicle_voucher_details_ID: 'asc' },
      }),
    ]);
    const assignments = await this.must(db, 'dvi_confirmed_itinerary_vendor_driver_assigned').findMany({
      where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active, assigned_driver_status: 1 },
      select: { vehicle_id: true, driver_id: true },
    });
    const driverNameMap = new Map<number, string>(drivers.map((d: any) => [d.driverId, d.name]));
    for (const vehicle of vehicles) {
      const linked = assignments.filter((a: any) => n(a.vehicle_id) === vehicle.vehicleId);
      vehicle.driverId = linked.length === 1 ? n(linked[0].driver_id) : null;
      vehicle.driverName = linked.length === 1 ? (driverNameMap.get(n(linked[0].driver_id)) || '') : '';
    }
    const bookingResponses = await this.confirmationTargets(db, scope);
    return {
      vendorId: scope.vendorId, vendorName: scope.vendorName, vehicles, drivers, bookingResponses,
      availabilityError: !reqs.length
        ? 'No confirmed vehicle-type assignment was found for your Vendor in this booking.'
        : !vehicles.length
          ? 'Your Vendor has no active vehicles matching the vehicle type on this booking. Check your Vehicle Type and vehicle master records.'
          : vehicles.every((vehicle: any) => !vehicle.isAvailable)
            ? 'All matching Vendor vehicles are busy or have invalid/duplicate registration numbers.'
            : '',
      driverAvailabilityError: drivers.length ? '' : 'No active driver matches this Vendor booking vehicle type. Check your Driver master records.',
      vouchers: vouchers.map((v: any) => ({ id: n(v.cnf_itinerary_plan_vehicle_voucher_details_ID),
        bookingStatus: n(v.vehicle_booking_status), reservationNo: str(v.vehicle_confirmed_reservation),
        vehicleTypeId: n(v.vehicle_type_id) })),
    };
  }

  // DVI_VENDOR_CONFIRMED_DETAIL_V4
  // Confirmed-plan ID comes from the existing /confirmed-itinerary/:id link.
  // Resolve its original plan, then enforce the logged-in Vendor's assignment
  // *before* reading any routes, customers, hotels or stop details.
  async getConfirmedItinerary(userId: string, confirmedIdRaw: number) {
    const confirmedId = positiveId(confirmedIdRaw, 'confirmedId');
    const db = this.db();
    const confirmed = await this.must(db, 'dvi_confirmed_itinerary_plan_details').findFirst({
      where: { confirmed_itinerary_plan_ID: confirmedId, ...active },
    });
    if (!confirmed) throw new NotFoundException('Confirmed itinerary not found.');
    const scope = await this.scope(userId, n(confirmed.itinerary_plan_ID), db);

    const [routes, hotspots, hotels, customer] = await Promise.all([
      this.must(db, 'dvi_confirmed_itinerary_route_details').findMany({
        where: { itinerary_plan_ID: scope.planId, ...active },
        orderBy: [{ no_of_days: 'asc' }, { itinerary_route_date: 'asc' }],
      }),
      this.must(db, 'dvi_confirmed_itinerary_route_hotspot_details').findMany({
        where: { itinerary_plan_ID: scope.planId, ...active },
        orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }],
      }),
      this.must(db, 'dvi_confirmed_itinerary_plan_hotel_details').findMany({
        where: { itinerary_plan_id: scope.planId, ...active },
      }),
      this.must(db, 'dvi_confirmed_itinerary_customer_details').findFirst({
        where: { itinerary_plan_ID: scope.planId, primary_customer: 1, deleted: 0 },
      }),
    ]);
    const hotspotIds = [...new Set(hotspots.map((h: any) => n(h.hotspot_ID)).filter((id: number) => id > 0))];
    const hotelIds = [...new Set(hotels.map((h: any) => n(h.hotel_id)).filter((id: number) => id > 0))];
    const [hotspotMasters, hotelMasters] = await Promise.all([
      hotspotIds.length ? this.must(db, 'dvi_hotspot_place').findMany({
        where: { hotspot_ID: { in: hotspotIds }, deleted: 0 },
        select: { hotspot_ID: true, hotspot_name: true, hotspot_location: true },
      }) : Promise.resolve([]),
      hotelIds.length ? this.must(db, 'dvi_hotel').findMany({
        where: { hotel_id: { in: hotelIds } },
        select: { hotel_id: true, hotel_name: true },
      }) : Promise.resolve([]),
    ]);
    const hotspotNames = new Map<number, string>(hotspotMasters.map((h: any) => [n(h.hotspot_ID), str(h.hotspot_name)]));
    const hotelNames = new Map<number, string>(hotelMasters.map((h: any) => [n(h.hotel_id), str(h.hotel_name)]));
    const routeDays = (routes as any[]).map((route: any, index: number) => {
      const routeId = n(route.itinerary_route_ID);
      const location = str(route.location_name);
      const destination = str(route.next_visiting_location);
      return {
        day: n(route.no_of_days) || index + 1,
        routeId,
        date: route.itinerary_route_date || null,
        routeStartTime: route.route_start_time || null,
        routeEndTime: route.route_end_time || null,
        distanceKm: str(route.no_of_km) || null,
        from: location,
        to: destination,
        stops: (hotspots as any[]).filter((h: any) => n(h.itinerary_route_ID) === routeId).map((h: any) => ({
          id: n(h.confirmed_route_hotspot_ID),
          order: n(h.hotspot_order),
          type: n(h.item_type),
          name: hotspotNames.get(n(h.hotspot_ID)) ||
            ([6, 7].includes(n(h.item_type)) ? destination : str(h.hotspot_name)) || 'Route stop',
          viaLocation: str(h.via_location_name) || null,
          distanceKm: str(h.hotspot_travelling_distance) || null,
          time: h.hotspot_start_time || null,
          endTime: h.hotspot_end_time || null,
        })),
        hotels: (hotels as any[]).filter((h: any) => n(h.itinerary_route_id) === routeId).map((h: any) => ({
          name: str(h.hotel_name) || hotelNames.get(n(h.hotel_id)) || 'Confirmed hotel',
          location: str(h.itinerary_route_location) || destination,
          checkIn: h.hotel_check_in_date || null,
          checkOut: h.hotel_check_out_date || null,
          rooms: n(h.total_no_of_rooms),
        })),
      };
    });
    return {
      confirmedPlanId: confirmedId,
      planId: scope.planId,
      bookingId: str(confirmed.itinerary_quote_ID) || String(scope.planId),
      vendorName: scope.vendorName,
      primaryCustomer: str(customer?.customer_name),
      // DVI_VENDOR_FULL_SAFE_DETAILS_V14: operational details only, never expose financial data.
      arrivalLocation: str(confirmed.arrival_location) || str(customer?.arrival_place),
      departureLocation: str(confirmed.departure_location) || str(customer?.departure_place),
      arrivalAt: customer?.arrival_date_and_time || scope.start,
      departureAt: customer?.departure_date_and_time || scope.end,
      arrivalTransport: str(customer?.arrival_flight_details),
      departureTransport: str(customer?.departure_flight_details),
      travellers: { adults: n(confirmed.total_adult), children: n(confirmed.total_children),
        infants: n(confirmed.total_infants) },
      totalDays: n(confirmed.no_of_days),
      totalNights: n(confirmed.no_of_nights),
      specialInstructions: str(confirmed.special_instructions),
      startDate: scope.start,
      endDate: scope.end,
      days: routeDays,
    };
  }

  async saveVehicle(userId: string, planId: number, input: { vehicleId: number; vendorVehicleTypeId: number }) {
    const vehicleId = positiveId(input?.vehicleId, 'vehicleId');
    const typeId = positiveId(input?.vendorVehicleTypeId, 'vendorVehicleTypeId');
    return this.prisma.$transaction(async tx => {
      const db = this.db(tx);
      const scope = await this.scope(userId, planId, db);
      const reqs = await this.requirements(db, scope);
      const fleet = await this.fleet(db, scope, reqs);
      const option = fleet.find((v: any) => v.vehicleId === vehicleId && v.vendorVehicleTypeId === typeId && v.isAvailable);
      if (!option) throw new BadRequestException('The vehicle is not available for this Vendor booking.');
      const vehicleAssignments = this.must(db, 'dvi_confirmed_itinerary_vendor_vehicle_assigned');
      const existing = await vehicleAssignments.findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, vendor_vehicle_type_id: typeId,
          ...active, assigned_vehicle_status: 1 },
      });
      if (existing.length > 1) throw new BadRequestException('Multiple assignments found. Please contact DVI.');
      const assignedElsewhere = await vehicleAssignments.findFirst({
        where: { itinerary_plan_id: scope.planId, vehicle_id: vehicleId, ...active,
          assigned_vehicle_status: 1, OR: [
            { vendor_id: { not: scope.vendorId } },
            { vendor_vehicle_type_id: { not: typeId } },
          ] },
        select: { vehicle_id: true },
      });
      if (assignedElsewhere) throw new BadRequestException('Vehicle already belongs to another booking group.');
      const oldId = existing.length ? n(existing[0].vehicle_id) : null;
      const driverAssignments = this.must(db, 'dvi_confirmed_itinerary_vendor_driver_assigned');
      const oldDrivers = await driverAssignments.count({ where: { itinerary_plan_id: scope.planId,
        vendor_id: scope.vendorId, vendor_vehicle_type_id: typeId, ...active, assigned_driver_status: 1 } });
      if (oldDrivers && oldId !== vehicleId) throw new BadRequestException('Unassign the existing driver before changing the vehicle.');
      const data = { vehicle_id: vehicleId, trip_start_date_and_time: scope.start,
        trip_end_date_and_time: scope.end, assigned_vehicle_status: 1, assigned_on: new Date() };
      if (existing.length) {
        await vehicleAssignments.updateMany({ where: { vendor_vehicle_assigned_ID: existing[0].vendor_vehicle_assigned_ID,
          itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active }, data });
      } else {
        await vehicleAssignments.create({ data: { ...data, itinerary_plan_id: scope.planId,
          vendor_id: scope.vendorId, vendor_vehicle_type_id: typeId, createdby: scope.userId, ...active } });
      }
      await this.must(db, 'dvi_confirmed_itinerary_plan_vendor_vehicle_details').updateMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, vendor_vehicle_type_id: typeId, deleted: 0 },
        data: { vehicle_id: vehicleId, updatedon: new Date() },
      });
      return { success: true, vehicleId };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  }

  async saveDriver(userId: string, planId: number, input: { driverId: number; vehicleId: number }) {
    const driverId = positiveId(input?.driverId, 'driverId');
    const vehicleId = positiveId(input?.vehicleId, 'vehicleId');
    return this.prisma.$transaction(async tx => {
      const db = this.db(tx);
      const scope = await this.scope(userId, planId, db);
      const vehicles = await this.must(db, 'dvi_confirmed_itinerary_vendor_vehicle_assigned').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, vehicle_id: vehicleId,
          ...active, assigned_vehicle_status: 1 },
      });
      if (vehicles.length !== 1) throw new BadRequestException('Select one of your previously assigned vehicles.');
      const typeId = n(vehicles[0].vendor_vehicle_type_id);
      const drivers = await this.driverOptions(db, scope, await this.requirements(db, scope));
      const match = drivers.find((d: any) => d.driverId === driverId && d.vendorVehicleTypeId === typeId && d.isAvailable);
      if (!match) throw new BadRequestException('Driver is not available for your Vendor vehicle type.');
      const model = this.must(db, 'dvi_confirmed_itinerary_vendor_driver_assigned');
      const existing = await model.findMany({ where: { itinerary_plan_id: scope.planId,
        vendor_id: scope.vendorId, vendor_vehicle_type_id: typeId, ...active, assigned_driver_status: 1 } });
      if (existing.length > 1) throw new BadRequestException('Multiple driver assignments found. Contact DVI.');
      const data = { vehicle_id: vehicleId, driver_id: driverId, trip_start_date_and_time: scope.start,
        trip_end_date_and_time: scope.end, assigned_driver_status: 1, driver_assigned_on: new Date() };
      if (existing.length) {
        const updated = await model.updateMany({ where: { driver_assigned_ID: existing[0].driver_assigned_ID,
          itinerary_plan_id: scope.planId, vendor_id: scope.vendorId, ...active }, data });
        if (updated.count !== 1) {
          throw new BadRequestException('Driver assignment changed before it could be saved. Retry after refreshing.');
        }
      } else {
        await model.create({ data: { ...data, itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          vendor_vehicle_type_id: typeId, createdby: scope.userId, ...active } });
      }
      // DVI_VENDOR_DRIVER_SAVE_PERSISTENCE_V9: read back the stored assignment
      // INSIDE the transaction. A row-count success cannot be assumed.
      const stored = await model.findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          vendor_vehicle_type_id: typeId, ...active, assigned_driver_status: 1 },
        select: { vehicle_id: true, driver_id: true },
      });
      if (stored.length !== 1 || n(stored[0].vehicle_id) !== vehicleId ||
          n(stored[0].driver_id) !== driverId) {
        throw new BadRequestException('Driver assignment could not be verified in the database.');
      }
      return { success: true, driverId, vehicleId, verified: true };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  }

  // DVI_VENDOR_CONFIRM_ASSIGNED_PAIR_V14
  // A client cannot bypass the Vehicle -> Driver steps by POSTing Confirm directly.
  // Validate a single persisted, matching and available pair for THIS Vendor,
  // THIS booking and THIS eligible vehicle category in the same transaction.
  private async requireSavedPair(db: any, scope: Scope, vehicleTypeId: number): Promise<{ vehicleId: number; driverId: number }> {
    const requirements = await this.requirements(db, scope);
    const matches = requirements.filter(r => r.masterVehicleTypeId === vehicleTypeId);
    if (matches.length !== 1) {
      throw new BadRequestException('The Vendor vehicle category is missing or ambiguous. Contact DVI.');
    }
    const typeId = matches[0].vendorVehicleTypeId;
    const [assignedVehicles, assignedDrivers] = await Promise.all([
      this.must(db, 'dvi_confirmed_itinerary_vendor_vehicle_assigned').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          vendor_vehicle_type_id: typeId, ...active, assigned_vehicle_status: 1 },
        select: { vehicle_id: true },
      }),
      this.must(db, 'dvi_confirmed_itinerary_vendor_driver_assigned').findMany({
        where: { itinerary_plan_id: scope.planId, vendor_id: scope.vendorId,
          vendor_vehicle_type_id: typeId, ...active, assigned_driver_status: 1 },
        select: { vehicle_id: true, driver_id: true },
      }),
    ]);
    if (assignedVehicles.length !== 1 || assignedDrivers.length !== 1) {
      throw new BadRequestException('Assign and save exactly one Vendor vehicle and matching driver before confirming.');
    }
    const vehicleId = n(assignedVehicles[0].vehicle_id);
    const driverId = n(assignedDrivers[0].driver_id);
    if (!vehicleId || !driverId || n(assignedDrivers[0].vehicle_id) !== vehicleId) {
      throw new BadRequestException('Saved Vendor vehicle and driver assignments do not match. Recheck the booking.');
    }
    // Check master records, overlap, registration conflicts and actual Vendor ownership.
    // Pass all requirements so an untyped driver cannot become eligible for
    // a multi-category booking simply because one category was selected.
    const [fleet, drivers] = await Promise.all([
      this.fleet(db, scope, requirements),
      this.driverOptions(db, scope, requirements),
    ]);
    if (!fleet.some(v => v.vehicleId === vehicleId && v.vendorVehicleTypeId === typeId &&
        v.isAssignedToCurrent && v.isAvailable)) {
      throw new BadRequestException('The saved Vendor vehicle is no longer available for these travel dates.');
    }
    if (!drivers.some(d => d.driverId === driverId && d.vendorVehicleTypeId === typeId &&
        d.isAssignedToCurrent && d.isAvailable)) {
      throw new BadRequestException('The saved Vendor driver is no longer available for these travel dates.');
    }
    return { vehicleId, driverId };
  }

  // DVI_VENDOR_CONFIRM_WAITLIST_SEPARATE_V7
  // Status 4 = Vendor Confirmed; status 2 = Waitlist with mandatory reason.
  async saveStatus(userId: string, planId: number,
    input: { eligibleId: number; status: 'confirmed' | 'waitlist'; reason?: string }) {
    const eligibleId = positiveId(input?.eligibleId, 'eligibleId');
    if (input?.status !== 'confirmed' && input?.status !== 'waitlist') {
      throw new BadRequestException('Choose Confirm or Waitlist.');
    }
    const reason = str(input.reason);
    if (input.status === 'waitlist' && (reason.length < 5 || reason.length > 1000)) {
      throw new BadRequestException('Enter a Waitlist reason (5–1000 characters).');
    }
    const nextStatus = input.status === 'confirmed' ? 4 : 2;
    return this.prisma.$transaction(async tx => {
      const db = this.db(tx);
      const scope = await this.scope(userId, planId, db);
      const targets = await this.confirmationTargets(db, scope);
      const target = targets.find((item: any) => item.eligibleId === eligibleId);
      if (!target) throw new ForbiddenException('This Vendor is not assigned to the selected booking allocation.');
      if (!target.canRespond) throw new BadRequestException(target.error || 'Booking response is unavailable.');
      if (![0, 1, 2, 3].includes(target.bookingStatus)) {
        throw new BadRequestException('This Vendor booking has already been confirmed or closed.');
      }
      const savedPair = input.status === 'confirmed'
        ? await this.requireSavedPair(db, scope, target.vehicleTypeId)
        : null;
      const now = new Date();
      const model = this.must(db, 'dvi_confirmed_itinerary_plan_vehicle_voucher_details');
      const common = {
        ...(savedPair ? { vehicle_id: savedPair.vehicleId } : {}),
        vehicle_booking_status: nextStatus,
        vehicle_confirmation_status_remarks: input.status === 'waitlist' ? reason : '',
        vehicle_confirmation_verified_by: input.status === 'confirmed' ? scope.vendorName : '',
        updatedon: now,
      };
      let savedVoucherId: number;
      if (target.voucherId) {
        const result = await model.updateMany({
          where: {
            cnf_itinerary_plan_vehicle_voucher_details_ID: target.voucherId,
            itinerary_plan_id: scope.planId,
            vendor_id: scope.vendorId,
            status: 1,
            deleted: 0,
            vehicle_booking_status: target.bookingStatus,
          },
          data: common,
        });
        if (result.count !== 1) throw new BadRequestException('Booking status changed. Refresh and try again.');
        savedVoucherId = target.voucherId;
      } else {
        // Do NOT synthesize a booking; the parent plan and eligible Vendor
        // allocation were both verified by scope() and confirmationTargets().
        // Create only this Vendor's missing response voucher within the transaction.
        const created = await model.create({ data: {
          itinerary_plan_id: scope.planId,
          confirmed_itinerary_plan_vendor_eligible_ID: target.eligibleId,
          itinerary_plan_vendor_eligible_ID: target.originalEligibleId,
          vendor_id: scope.vendorId,
          vendor_branch_id: target.vendorBranchId,
          vehicle_type_id: target.vehicleTypeId,
          vehicle_id: savedPair?.vehicleId ?? 0,
          createdby: scope.userId,
          createdon: now,
          status: 1,
          deleted: 0,
          ...common,
        } });
        savedVoucherId = n(created.cnf_itinerary_plan_vehicle_voucher_details_ID);
        if (!savedVoucherId) throw new BadRequestException('Vendor response was not saved.');
      }
      return {
        success: true,
        bookingStatus: nextStatus,
        response: nextStatus === 4 ? 'Vendor Confirmed' : 'Waitlist',
        voucherId: savedVoucherId,
        waitlistReason: nextStatus === 2 ? reason : '',
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000 });
  }

}
