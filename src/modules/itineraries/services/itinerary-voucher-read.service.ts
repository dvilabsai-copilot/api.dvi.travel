// FILE: src/modules/itineraries/services/itinerary-voucher-read.service.ts

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { TransportVoucherDetails } from '../dto/transport-voucher-details.dto';
import { getTransportEarlyArrivalMessage } from '../transport-early-arrival';
import { assertTboMultiBatchStay, type TboMultiBatchStaySnapshot } from '../../hotels/utils/tbo-multi-batch-stay.util';
import { getHotelHoldSelectionCoverage, getHotelHoldSelectionIds } from '../utils/hotel-hold-selection-coverage.util';
import { getConfirmedHotelCatalogId, getConfirmedOfflinePropertyCategory } from '../utils/confirmed-hotel-catalog-id.util';
import { getConfirmedHotelDestination, getHotelLocationLabel, loadConfirmedHotelRouteDestinations } from '../utils/confirmed-hotel-destination.util';

const CONFIRMED_HOTEL_VOUCHER_STATUS = 4;

type VoucherReadCallbacks = Partial<Record<
  'toDateOnly'
  | 'getInvoiceToLabel'
  | 'getVoucherStatusLabel'
  | 'formatTransportVoucherDate'
  | 'buildTransportDateRange'
  | 'buildPassengerMixLabel'
  | 'buildTransportVoucherNumber'
  | 'shortTransportLocationName'
  | 'decodeTransportHtml'
  | 'parseTransportFlightDetails'
  | 'formatTime',
  (...args: any[]) => any
>>;


@Injectable()
export class ItineraryVoucherReadService {
  private callbacks: VoucherReadCallbacks = {};

  constructor(private readonly prisma: PrismaService) {}

  setCallbacks(callbacks: VoucherReadCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  private call(name: keyof VoucherReadCallbacks, ...args: any[]) {
    const callback = this.callbacks[name];
    if (!callback) {
      throw new Error(`Voucher read callback is not configured: ${String(name)}`);
    }
    return callback(...args);
  }

  private toDateOnly(...args: any[]) { return this.call('toDateOnly', ...args); }
  private getInvoiceToLabel(...args: any[]) { return this.call('getInvoiceToLabel', ...args); }
  private getVoucherStatusLabel(...args: any[]) { return this.call('getVoucherStatusLabel', ...args); }
  private formatTransportVoucherDate(...args: any[]) { return this.call('formatTransportVoucherDate', ...args); }
  private buildTransportDateRange(...args: any[]) { return this.call('buildTransportDateRange', ...args); }
  private buildPassengerMixLabel(...args: any[]) { return this.call('buildPassengerMixLabel', ...args); }
  private buildTransportVoucherNumber(...args: any[]) { return this.call('buildTransportVoucherNumber', ...args); }
  private shortTransportLocationName(...args: any[]) { return this.call('shortTransportLocationName', ...args); }
  private decodeTransportHtml(...args: any[]) { return this.call('decodeTransportHtml', ...args); }
  private parseTransportFlightDetails(...args: any[]) { return this.call('parseTransportFlightDetails', ...args); }
  private formatTime(...args: any[]) { return this.call('formatTime', ...args); }

  async getVoucherDetails(itineraryPlanId: number) {
    const plan = await this.prisma.dvi_confirmed_itinerary_plan_details.findFirst({
      where: { itinerary_plan_ID: itineraryPlanId, deleted: 0 },
    });

    if (!plan) {
      throw new NotFoundException('Confirmed itinerary plan not found');
    }

    const customer = await this.prisma.dvi_confirmed_itinerary_customer_details.findFirst({
      where: { itinerary_plan_ID: itineraryPlanId, primary_customer: 1, deleted: 0 },
    });

    const itineraryPreference = Number(plan.itinerary_preference || 0);
    const shouldShowHotels = itineraryPreference === 1 || itineraryPreference === 3;
    const shouldShowVehicles = itineraryPreference === 2 || itineraryPreference === 3;

    const [
      hotels,
      hotelRooms,
      hotelVouchers,
      hotelCancellationPolicies,
      vehicles,
      vehicleVouchers,
      vehicleCancellationPolicies,
    ] = await Promise.all([
      shouldShowHotels
        ? this.prisma.dvi_confirmed_itinerary_plan_hotel_details.findMany({
            where: {
              itinerary_plan_id: itineraryPlanId,
              deleted: 0,
              OR: [
                { status: 1 },
                { hotel_required: 1, hotel_cancellation_status: 1 },
              ],
            },
            orderBy: [{ itinerary_route_date: 'asc' }, { confirmed_itinerary_plan_hotel_details_ID: 'asc' }],
          })
        : Promise.resolve([] as any[]),
      shouldShowHotels
        ? this.prisma.dvi_confirmed_itinerary_plan_hotel_room_details.findMany({
            where: { itinerary_plan_id: itineraryPlanId, deleted: 0, status: 1 },
            orderBy: [{ itinerary_route_date: 'asc' }, { confirmed_itinerary_plan_hotel_room_details_ID: 'asc' }],
          })
        : Promise.resolve([] as any[]),
      shouldShowHotels
        ? this.prisma.dvi_confirmed_itinerary_plan_hotel_voucher_details.findMany({
            where: { itinerary_plan_id: itineraryPlanId, deleted: 0 },
            orderBy: [{ updatedon: 'desc' }, { cnf_itinerary_plan_hotel_voucher_details_ID: 'desc' }],
          })
        : Promise.resolve([] as any[]),
      shouldShowHotels
        ? this.prisma.dvi_confirmed_itinerary_plan_hotel_cancellation_policy.findMany({
            where: { itinerary_plan_id: itineraryPlanId, deleted: 0, status: 1 },
          })
        : Promise.resolve([] as any[]),
      shouldShowVehicles
        ? this.prisma.dvi_confirmed_itinerary_plan_vendor_eligible_list.findMany({
            where: {
              itinerary_plan_id: itineraryPlanId,
              deleted: 0,
              status: 1,
              itineary_plan_assigned_status: 1,
            },
            orderBy: [{ vehicle_type_id: 'asc' }, { confirmed_itinerary_plan_vendor_eligible_ID: 'asc' }],
          })
        : Promise.resolve([] as any[]),
      shouldShowVehicles
        ? this.prisma.dvi_confirmed_itinerary_plan_vehicle_voucher_details.findMany({
            where: { itinerary_plan_id: itineraryPlanId, deleted: 0 },
            orderBy: [{ updatedon: 'desc' }, { cnf_itinerary_plan_vehicle_voucher_details_ID: 'desc' }],
          })
        : Promise.resolve([] as any[]),
      shouldShowVehicles
        ? this.prisma.dvi_confirmed_itinerary_plan_vehicle_cancellation_policy.findMany({
            where: { itinerary_plan_id: itineraryPlanId, deleted: 0, status: 1 },
          })
        : Promise.resolve([] as any[]),
    ]);

    const hotelIds = Array.from(new Set(hotels.map(getConfirmedHotelCatalogId).filter((id) => id > 0)));
    const hotelRoomTypeIds = Array.from(new Set(hotelRooms.map((r: any) => Number(r.room_type_id || 0)).filter((id) => id > 0)));
    const vendorIds = Array.from(new Set(vehicles.map((v: any) => Number(v.vendor_id || 0)).filter((id) => id > 0)));
    const vendorBranchIds = Array.from(new Set(vehicles.map((v: any) => Number(v.vendor_branch_id || 0)).filter((id) => id > 0)));
    const vehicleTypeIds = Array.from(new Set(vehicles.map((v: any) => Number(v.vehicle_type_id || 0)).filter((id) => id > 0)));

    const [hotelMasters, roomTypes, vendorMasters, vendorBranches, vehicleTypes, hotelRouteDestinations] = await Promise.all([
      hotelIds.length > 0
        ? this.prisma.dvi_hotel.findMany({
            where: { hotel_id: { in: hotelIds } as any },
            select: {
              hotel_id: true,
              hotel_name: true,
              hotel_category: true,
              hotel_email: true,
              hotel_city: true,
              hotel_state: true,
            },
          })
        : Promise.resolve([] as any[]),
      hotelRoomTypeIds.length > 0
        ? this.prisma.dvi_hotel_roomtype.findMany({
            where: { room_type_id: { in: hotelRoomTypeIds } as any },
            select: { room_type_id: true, room_type_title: true },
          })
        : Promise.resolve([] as any[]),
      vendorIds.length > 0
        ? this.prisma.dvi_vendor_details.findMany({
            where: { vendor_id: { in: vendorIds } as any },
            select: { vendor_id: true, vendor_name: true, vendor_email: true },
          })
        : Promise.resolve([] as any[]),
      vendorBranchIds.length > 0
        ? this.prisma.dvi_vendor_branches.findMany({
            where: { vendor_branch_id: { in: vendorBranchIds } as any },
            select: { vendor_branch_id: true, vendor_branch_name: true, vendor_branch_emailid: true },
          })
        : Promise.resolve([] as any[]),
      vehicleTypeIds.length > 0
        ? this.prisma.dvi_vehicle_type.findMany({
            where: { vehicle_type_id: { in: vehicleTypeIds } as any },
            select: { vehicle_type_id: true, vehicle_type_title: true },
          })
        : Promise.resolve([] as any[]),
      loadConfirmedHotelRouteDestinations(this.prisma, itineraryPlanId, hotels),
    ]);

    const hotelById = new Map<number, any>();
    for (const hotel of hotelMasters as any[]) {
      hotelById.set(Number(hotel.hotel_id), hotel);
    }

    const roomTypeById = new Map<number, string>();
    for (const roomType of roomTypes as any[]) {
      roomTypeById.set(Number(roomType.room_type_id), String(roomType.room_type_title || ''));
    }

    const vendorById = new Map<number, any>();
    for (const vendor of vendorMasters as any[]) {
      vendorById.set(Number(vendor.vendor_id), vendor);
    }

    const vendorBranchById = new Map<number, any>();
    for (const branch of vendorBranches as any[]) {
      vendorBranchById.set(Number(branch.vendor_branch_id), branch);
    }
const vehicleTypeById = new Map<number, string>();
for (const vehicleType of vehicleTypes) {
  vehicleTypeById.set(Number(vehicleType.vehicle_type_id), String(vehicleType.vehicle_type_title || ''));
}

const staahBookingByRouteAndCode = new Map<
  string,
  { hotelName: string; roomTypes: string[] }
>();

if (shouldShowHotels && hotels.some(
  (hotel: any) => String(hotel.hotel_provider || '').trim().toLowerCase() === 'staah',
)) {
  const staahBookings = await this.prisma.staah_hotel_booking_confirmation.findMany({
    where: {
      confirmed_itinerary_plan_ID: Number(plan.confirmed_itinerary_plan_ID),
      status: 1,
      deleted: 0,
    },
    orderBy: { staah_hotel_booking_confirmation_ID: 'desc' },
  });

  for (const booking of staahBookings) {
    const routeId = Number(booking.itinerary_route_ID || 0);
    const hotelCode = String(booking.staah_hotel_code || '').trim();
    const key = `${routeId}:${hotelCode}`;

    if (!routeId || !hotelCode || staahBookingByRouteAndCode.has(key)) {
      continue;
    }

    let response: any = booking.api_response;

    if (typeof response === 'string') {
      try {
        response = JSON.parse(response);
      } catch {
        response = {};
      }
    }

    const reservation =
      response?.confirm?.request?.reservations?.reservation?.[0];

    const roomTypes = Array.isArray(reservation?.room)
      ? reservation.room
          .map((room: any) => String(room?.room_name || '').trim())
          .filter(Boolean)
      : [];

    staahBookingByRouteAndCode.set(key, {
      hotelName: String(reservation?.propertyname || '').trim(),
      roomTypes: Array.from(new Set(roomTypes)),
    });
  }
}

const itineraryDates = Array.from(
      new Set(
        hotels
          .map((hotel: any) => this.toDateOnly(hotel.itinerary_route_date))
          .filter(Boolean),
      ),
    ).sort();
    const dayNumberByDate = new Map<string, number>();
    itineraryDates.forEach((date, index) => {
      dayNumberByDate.set(date, index + 1);
    });

    const roomsByConfirmedHotelId = new Map<number, any[]>();
    for (const room of hotelRooms as any[]) {
      const confirmedHotelId = Number(room.confirmed_itinerary_plan_hotel_details_id || 0);
      if (!confirmedHotelId) continue;
      if (!roomsByConfirmedHotelId.has(confirmedHotelId)) {
        roomsByConfirmedHotelId.set(confirmedHotelId, []);
      }
      roomsByConfirmedHotelId.get(confirmedHotelId)!.push(room);
    }

const hotelGroupMap = new Map<string, any>();

for (const hotel of hotels as any[]) {
  const hotelId = Number(hotel.hotel_id || 0);
  const hotelCode = String(hotel.hotel_code || '').trim();
  const provider = String(hotel.hotel_provider || '').trim().toLowerCase();

  const rawSnapshot = hotel.selected_price_snapshot;

  let priceSnapshot: Record<string, any> = {};

  if (rawSnapshot && typeof rawSnapshot === 'object' && !Array.isArray(rawSnapshot)) {
    priceSnapshot = rawSnapshot;
  } else if (typeof rawSnapshot === 'string' && rawSnapshot.trim()) {
    try {
      const parsed = JSON.parse(rawSnapshot);

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        priceSnapshot = parsed;
      }
    } catch {
      priceSnapshot = {};
    }
  }

  const snapshotHotelName = String(
    priceSnapshot.hotelName ||
    priceSnapshot.hotel_name ||
    '',
  ).trim();

  const hasHotelIdentity =
    hotelId > 0 ||
    Boolean(provider && hotelCode);

  const hasSelectedHotelSnapshot =
    Number(hotel.hotel_required || 0) === 1 &&
    Boolean(snapshotHotelName);

  if (!hasHotelIdentity && !hasSelectedHotelSnapshot) {
    continue;
  }

  const groupKey = hotelId > 0
    ? `local:${hotelId}`
    : provider && hotelCode
      ? `supplier:${provider}:${hotelCode}`
      : `snapshot:${snapshotHotelName.toLowerCase()}:${String(
          hotel.itinerary_route_location || '',
        ).trim().toLowerCase()}`;

 const dateKey = this.toDateOnly(hotel.itinerary_route_date);
const hotelMaster = hotelById.get(hotelId);
const catalogHotel = hotelById.get(getConfirmedHotelCatalogId(hotel));

const staahBooking =
  provider === 'staah'
    ? staahBookingByRouteAndCode.get(
        `${Number(hotel.itinerary_route_id || 0)}:${hotelCode}`,
      )
    : undefined;

const hotelRoomsForRow =
  roomsByConfirmedHotelId.get(
    Number(hotel.confirmed_itinerary_plan_hotel_details_ID || 0),
  ) || [];

const splitStay = priceSnapshot.tboMultiBatchStay as TboMultiBatchStaySnapshot | undefined;
const vsrRoomCounts = new Map<string, number>();
if ((provider === 'tbo' || provider === 'vsr') && splitStay?.hotelCode === hotelCode) {
  try {
    assertTboMultiBatchStay(splitStay);
    if (splitStay.routeIds.includes(Number(hotel.itinerary_route_id))) {
      for (const batch of splitStay.batches) {
        const roomType = batch.roomType.trim();
        vsrRoomCounts.set(roomType, (vsrRoomCounts.get(roomType) || 0) + batch.roomCount);
      }
    }
  } catch {
    // Older or incomplete snapshots still use the saved local room labels.
  }
}

const roomTypesForRow =
  vsrRoomCounts.size > 0
    ? [...vsrRoomCounts.keys()]
    : provider === 'staah' && staahBooking?.roomTypes?.length
      ? staahBooking.roomTypes
    : Array.from(
        new Set(
          hotelRoomsForRow
            .map((room: any) =>
              roomTypeById.get(Number(room.room_type_id || 0)) || '',
            )
            .filter(Boolean),
        ),
      );

if (!hotelGroupMap.has(groupKey)) {
  hotelGroupMap.set(groupKey, {
    routeId: Number(hotel.itinerary_route_id || 0),
    hotelId,
    hotelCode,
    provider,
hotelName: String(
  staahBooking?.hotelName ||
  catalogHotel?.hotel_name ||
  priceSnapshot.hotelName ||
  priceSnapshot.hotel_name ||
  `${provider.toUpperCase()} Hotel ${hotelCode}`
),
          hotelCategory: getConfirmedOfflinePropertyCategory(hotel, catalogHotel?.hotel_category, priceSnapshot),
          hotelEmail: String(hotelMaster?.hotel_email || ''),
          hotelStateCity: [getHotelLocationLabel(hotelMaster?.hotel_state), getHotelLocationLabel(hotelMaster?.hotel_city)]
            .filter(Boolean).join(', '),
          routeDates: [] as string[],
          dayNumbers: [] as number[],
          hotelDetailsIds: [] as number[],
          confirmedHotelDetailsIds: [] as number[],
          destinations: [] as string[],
          roomTypes: [] as string[],
          roomTypeQuantities: [] as Array<{ roomType: string; roomCount: number }>,
          dviFullBoardDates: [] as string[],
          hotelRequired: Number(hotel.hotel_required || 0) === 1,
          hotelCancellationStatus: Number(hotel.hotel_cancellation_status || 0),
        });
      }

      const group = hotelGroupMap.get(groupKey)!;
      if (dateKey && (provider === 'tbo' || provider === 'vsr') &&
          (splitStay?.dviMealSupplement?.mealPlan === 'AP' ||
            (priceSnapshot.tboMapFallbackApplied === true && priceSnapshot.tboMapFallbackTargetMealPlan === 'AP')) &&
          !group.dviFullBoardDates.includes(dateKey)) {
        group.dviFullBoardDates.push(dateKey);
      }
      if (dateKey && !group.routeDates.includes(dateKey)) {
        group.routeDates.push(dateKey);
      }
      const dayNumber = dayNumberByDate.get(dateKey);
      if (dayNumber && !group.dayNumbers.includes(dayNumber)) {
        group.dayNumbers.push(dayNumber);
      }
      const hotelDetailsId = Number(hotel.itinerary_plan_hotel_details_ID || 0);
      if (hotelDetailsId > 0 && !group.hotelDetailsIds.includes(hotelDetailsId)) {
        group.hotelDetailsIds.push(hotelDetailsId);
      }
      const confirmedHotelDetailsId = Number(hotel.confirmed_itinerary_plan_hotel_details_ID || 0);
      if (confirmedHotelDetailsId > 0 && !group.confirmedHotelDetailsIds.includes(confirmedHotelDetailsId)) {
        group.confirmedHotelDetailsIds.push(confirmedHotelDetailsId);
      }
      const destination = getConfirmedHotelDestination(hotel, hotelRouteDestinations);
      if (destination && !group.destinations.includes(destination)) {
        group.destinations.push(destination);
      }
      roomTypesForRow.forEach((roomType: string) => {
        if (roomType && !group.roomTypes.includes(roomType)) {
          group.roomTypes.push(roomType);
        }
      });
      for (const [roomType, roomCount] of vsrRoomCounts) {
        if (!group.roomTypeQuantities.some((item: { roomType: string; roomCount: number }) =>
          item.roomType === roomType && item.roomCount === roomCount)) {
          group.roomTypeQuantities.push({ roomType, roomCount });
        }
      }
      group.hotelCancellationStatus = Math.max(group.hotelCancellationStatus, Number(hotel.hotel_cancellation_status || 0));
    }

    const hotelGroups = Array.from(hotelGroupMap.values());
    const paidSupplierHolds = hotelGroups.some(group => group.roomTypeQuantities.length > 0)
      ? await this.prisma.dvi_hotel_block_request.findMany({
          where: {
            itinerary_plan_id: itineraryPlanId,
            provider: 'VSR',
            confirmation_channel: 'TBO_BOOK_HOLD',
            status: 'CONFIRMED',
            paid_confirmed_at: { not: null },
          },
          select: {
            hotel_code: true,
            group_type: true,
            selection_ids: true,
            request_payload: true,
            room_count: true,
            room_type: true,
            meal_plan: true,
            voucher_status: true,
          },
        })
      : [];
    let existingHotelVoucherCount = hotelVouchers.length;
    const hotelVoucherGroups = hotelGroups
      .map((group) => {
        const matchedVouchers = hotelVouchers.filter((voucher: any) => {
          const hotelDetailsId = Number(voucher.itinerary_plan_hotel_details_ID || 0);
          const confirmedHotelDetailsId = Number(voucher.confirmed_itinerary_plan_hotel_details_ID || 0);
        return (
  (
    Number(group.hotelId) > 0 &&
    Number(voucher.hotel_id || 0) === Number(group.hotelId)
  ) ||
  (
    hotelDetailsId > 0 &&
    group.hotelDetailsIds.includes(hotelDetailsId)
  ) ||
  (
    confirmedHotelDetailsId > 0 &&
    group.confirmedHotelDetailsIds.includes(confirmedHotelDetailsId)
  )
);
        });
        const latestVoucher = matchedVouchers[0] || null;
        const policyCount = hotelCancellationPolicies.filter((policy: any) => Number(policy.hotel_id || 0) === Number(group.hotelId)).length;
        const voucherCancelled =
          matchedVouchers.some((voucher: any) => Number(voucher.hotel_voucher_cancellation_status || 0) === 1) ||
          Number(group.hotelCancellationStatus || 0) === 1;
        let bookingStatusCode = Number(latestVoucher?.hotel_booking_status || 0);
        let supplierVoucherCount = 0;
        if (!voucherCancelled && group.roomTypeQuantities.length > 0) {
          const selectedRows = hotels.filter(hotel => group.confirmedHotelDetailsIds.includes(hotel.confirmed_itinerary_plan_hotel_details_ID));
          const groupTypes = new Set(selectedRows.map(hotel => hotel.group_type));
          const selectionIds = new Set(group.hotelDetailsIds);
          const holds = paidSupplierHolds.filter(hold => hold.hotel_code === group.hotelCode &&
            groupTypes.has(hold.group_type) && getHotelHoldSelectionIds(hold.selection_ids).some(id => selectionIds.has(id)));
          const coverage = getHotelHoldSelectionCoverage(selectedRows, holds);
          if (coverage.matches && !coverage.invalidRequests.length) {
            supplierVoucherCount = holds.filter(hold => hold.voucher_status === 'VOUCHERED').length;
            if (!bookingStatusCode && supplierVoucherCount > 0 && supplierVoucherCount === holds.length) {
              bookingStatusCode = CONFIRMED_HOTEL_VOUCHER_STATUS;
            }
          }
        }
        existingHotelVoucherCount += supplierVoucherCount;

        return {
          ...group,
          hotelStateCity: group.destinations.join(', ') || group.hotelStateCity,
          routeDates: [...group.routeDates].sort(),
          dayNumbers: [...group.dayNumbers].sort((a: number, b: number) => a - b),
          roomTypes: [...group.roomTypes].sort(),
hasVoucher: matchedVouchers.length > 0,
voucherCount: matchedVouchers.length + supplierVoucherCount,
cancellationPolicyCount: policyCount,
voucherCancelled,
canCreateVoucher:
  !voucherCancelled &&
  hotels.some((hotel: any) =>
    group.confirmedHotelDetailsIds.includes(
      Number(hotel.confirmed_itinerary_plan_hotel_details_ID || 0),
    )
  ) &&
  hotels
    .filter((hotel: any) =>
      group.confirmedHotelDetailsIds.includes(
        Number(hotel.confirmed_itinerary_plan_hotel_details_ID || 0),
      ),
    )
    .every((hotel: any) =>
      Number(hotel.status || 0) === 1 &&
      Number(hotel.hotel_cancellation_status || 0) !== 1 &&
      Number(hotel.hotel_required || 0) === 1,
    ),
          bookingStatusCode,

          bookingStatusLabel: this.getVoucherStatusLabel(
            bookingStatusCode,
            voucherCancelled,
          ),
          confirmedBy: String(latestVoucher?.hotel_confirmed_by || ''),
          confirmedEmail: String(latestVoucher?.hotel_confirmed_email_id || ''),
          confirmedMobile: String(latestVoucher?.hotel_confirmed_mobile_no || ''),
          invoiceToCode: Number(latestVoucher?.invoice_to || 0),
          invoiceToLabel: this.getInvoiceToLabel(Number(latestVoucher?.invoice_to || 0)),
        };
      })
      .sort((a, b) => {
        const aDay = Number(a.dayNumbers?.[0] || 0);
        const bDay = Number(b.dayNumbers?.[0] || 0);
        return aDay - bDay || Number(a.hotelId || 0) - Number(b.hotelId || 0);
      });

    const vehicleVoucherGroups = vehicles.map((vehicle: any) => {
      const matchedVouchers = vehicleVouchers.filter((voucher: any) => {
        return (
          Number(voucher.confirmed_itinerary_plan_vendor_eligible_ID || 0) === Number(vehicle.confirmed_itinerary_plan_vendor_eligible_ID || 0) ||
          Number(voucher.itinerary_plan_vendor_eligible_ID || 0) === Number(vehicle.itinerary_plan_vendor_eligible_ID || 0)
        );
      });
      const latestVoucher = matchedVouchers[0] || null;
      const cancellationPolicyCount = vehicleCancellationPolicies.filter(
        (policy: any) =>
          Number(policy.vendor_id || 0) === Number(vehicle.vendor_id || 0) &&
          Number(policy.vendor_vehicle_type_id || 0) === Number(vehicle.vendor_vehicle_type_id || 0),
      ).length;
      const vendor = vendorById.get(Number(vehicle.vendor_id || 0));
      const branch = vendorBranchById.get(Number(vehicle.vendor_branch_id || 0));
      const vehicleTypeTitle = vehicleTypeById.get(Number(vehicle.vehicle_type_id || 0)) || 'N/A';
      const totalQty = Number(vehicle.total_vehicle_qty || 0);
      const totalAmount =
        totalQty > 0 && Number(vehicle.vehicle_grand_total || 0) > 0
          ? totalQty * Number(vehicle.vehicle_grand_total || 0)
          : totalQty * Number(vehicle.vehicle_total_amount || 0);

        return {
          vendorEligibleId: Number(vehicle.itinerary_plan_vendor_eligible_ID || 0),
          confirmedVendorEligibleId: Number(vehicle.confirmed_itinerary_plan_vendor_eligible_ID || 0),
        vehicleTypeId: Number(vehicle.vehicle_type_id || 0),
        vendorVehicleTypeId: Number(vehicle.vendor_vehicle_type_id || 0),
        vendorId: Number(vehicle.vendor_id || 0),
        vendorName: String(vendor?.vendor_name || 'N/A'),
        vendorEmail: String(branch?.vendor_branch_emailid || vendor?.vendor_email || ''),
        vendorBranchId: Number(vehicle.vendor_branch_id || 0),
        vendorBranchName: String(branch?.vendor_branch_name || 'N/A'),
        vehicleTypeTitle,
        vehicleOrigin: String(vehicle.vehicle_orign || '').trim(),
        totalQty,
        totalAmount,
        cancellationPolicyCount,
        hasVoucher: matchedVouchers.length > 0,
        voucherCount: matchedVouchers.length,
          bookingStatusCode: Number(latestVoucher?.vehicle_booking_status || 0),
          bookingStatusLabel: this.getVoucherStatusLabel(Number(latestVoucher?.vehicle_booking_status || 0), false),
          confirmedBy: String(latestVoucher?.vehicle_confirmed_by || ''),
          confirmedEmail: String(latestVoucher?.vehicle_confirmed_email_id || ''),
          confirmedMobile: String(latestVoucher?.vehicle_confirmed_mobile_no || ''),
          reservationNo: String(latestVoucher?.vehicle_confirmed_reservation || ''),
          verifiedBy: String(latestVoucher?.vehicle_confirmation_verified_by || ''),
          verifiedMobile: String(latestVoucher?.vehicle_confirmation_verified_mobile_no || ''),
          verifiedEmail: String(latestVoucher?.vehicle_confirmation_verified_email_id || ''),
          statusRemarks: String(latestVoucher?.vehicle_confirmation_status_remarks || ''),
          invoiceToCode: Number(latestVoucher?.invoice_to || 0),
          invoiceToLabel: this.getInvoiceToLabel(Number(latestVoucher?.invoice_to || 0)),
        };
      });

    return {
      summary: {
        itineraryPlanId,
        confirmedItineraryPlanId: Number(plan.confirmed_itinerary_plan_ID || 0),
        quotationNo: String(plan.itinerary_quote_ID || ''),
        itineraryPreference,
        shouldShowHotels,
        shouldShowVehicles,
        arrivalLocation: plan.arrival_location || '',
        departureLocation: plan.departure_location || '',
        tripStartDateTime: plan.trip_start_date_and_time,
        tripEndDateTime: plan.trip_end_date_and_time,
        noOfDays: Number(plan.no_of_days || 0),
        noOfNights: Number(plan.no_of_nights || 0),
        adults: Number(plan.total_adult || 0),
        children: Number(plan.total_children || 0),
        infants: Number(plan.total_infants || 0),
        roomCount: Number(plan.preferred_room_count || 0),
        extraBed: Number(plan.total_extra_bed || 0),
        childWithBed: Number(plan.total_child_with_bed || 0),
        childWithoutBed: Number(plan.total_child_without_bed || 0),
        existingHotelVoucherCount,
        existingVehicleVoucherCount: vehicleVouchers.length,
      },
      customer: {
        name: customer
          ? `${String(customer.customer_salutation || '').trim()} ${String(customer.customer_name || '').trim()}`.trim()
          : 'N/A',
        age: customer?.customer_age || null,
        contactNo: customer?.primary_contact_no || '',
        emailId: customer?.email_id || '',
      },
      hotelVoucherGroups,
      vehicleVoucherGroups,
    };
  }

  private async loadTransportStateContacts(
    routes: ReadonlyArray<{
      location_id: bigint;
      location_name: string | null;
      next_visiting_location: string | null;
    }>,
  ): Promise<NonNullable<TransportVoucherDetails['footer']['stateContacts']>> {
    const ids = [...new Set(routes.map(route => route.location_id).filter(id => id > 0))];
    if (!ids.length) return [];

    const locations = await this.prisma.dvi_stored_locations.findMany({
      where: { location_ID: { in: ids }, deleted: 0 },
      select: {
        location_ID: true,
        source_location: true,
        destination_location: true,
        source_city_id: true,
        destination_city_id: true,
        source_location_state: true,
        destination_location_state: true,
      },
    });
    const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const byId = new Map(locations.map(location => [location.location_ID, location]));
    const endpoints: Array<{ cityId: number | null; stateName: string | null }> = [];
    for (const route of routes) {
      const location = byId.get(route.location_id);
      if (!location) continue;
      // Only use endpoints actually matching the saved itinerary route.
      const names = [route.location_name, route.next_visiting_location].map(normalize).filter(Boolean);
      if (names.includes(normalize(location.source_location))) {
        endpoints.push({ cityId: location.source_city_id, stateName: location.source_location_state });
      }
      if (names.includes(normalize(location.destination_location))) {
        endpoints.push({ cityId: location.destination_city_id, stateName: location.destination_location_state });
      }
    }
    const cityIds = [...new Set(endpoints.map(endpoint => endpoint.cityId)
      .filter((id): id is number => id !== null && id > 0))];
    const cities = cityIds.length ? await this.prisma.dvi_cities.findMany({
      where: { id: { in: cityIds }, deleted: 0 },
      select: { id: true, state_id: true },
    }) : [];
    const cityState = new Map(cities.map(city => [city.id, city.state_id]));
    const stateIds = [...new Set(cities.map(city => city.state_id).filter(id => id > 0))];
    const stateNames = [...new Set(endpoints.map(endpoint => endpoint.stateName?.trim() || '').filter(Boolean))];
    if (!stateIds.length && !stateNames.length) return [];
    const states = await this.prisma.dvi_states.findMany({
      where: { deleted: 0, OR: [{ id: { in: stateIds } }, { name: { in: stateNames } }] },
      select: { id: true, name: true, vehicle_onground_support_number: true, vehicle_escalation_call_number: true },
    });
    const selected = new Map<number, (typeof states)[number]>();
    for (const endpoint of endpoints) {
      const id = endpoint.cityId ? cityState.get(endpoint.cityId) : undefined;
      const matches = id ? states.filter(state => state.id === id)
        : states.filter(state => normalize(state.name) === normalize(endpoint.stateName));
      // Never guess between ambiguous state names or conflicting city/state metadata.
      if (matches.length !== 1) continue;
      const state = matches[0];
      if (endpoint.stateName && normalize(endpoint.stateName) !== normalize(state.name)) continue;
      selected.set(state.id, state);
    }
    return [...selected.values()].map(state => ({
      stateName: state.name,
      onGroundSupportNumber: (state.vehicle_onground_support_number || '').trim(),
      escalationCallNumber: (state.vehicle_escalation_call_number || '').trim(),
    }));
  }

  async getTransportVoucherDetails(itineraryPlanId: number, draft?: { plan: any; customer: any }): Promise<TransportVoucherDetails> {
    const plan = draft ? draft.plan : await this.prisma.dvi_confirmed_itinerary_plan_details.findFirst({
      where: { itinerary_plan_ID: itineraryPlanId, deleted: 0 },
    });

    if (!plan) {
      throw new NotFoundException('Confirmed itinerary plan not found');
    }

    const [
      customer,
      settings,
      routes,
      routeHotspots,
      eligibleRows,
      vehicleVouchers,
      vehicleTypes,
      vehicles,
      vehicleImages,
    ] = await Promise.all([
      draft ? Promise.resolve(draft.customer) : this.prisma.dvi_confirmed_itinerary_customer_details.findFirst({
        where: { itinerary_plan_ID: itineraryPlanId, primary_customer: 1, deleted: 0 },
      }),
this.prisma.dvi_global_settings.findFirst({
  where: { status: 1, deleted: 0 },
  select: {
    company_contact_no: true,
    company_email_id: true,
    vehicle_voucher_terms_condition: true,
  },
}),
      (draft ? (this.prisma as any).dvi_itinerary_route_details : this.prisma.dvi_confirmed_itinerary_route_details).findMany({
        where: { itinerary_plan_ID: itineraryPlanId, deleted: 0 },
        orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
      }),
      (draft ? (this.prisma as any).dvi_itinerary_route_hotspot_details : (this.prisma as any).dvi_confirmed_itinerary_route_hotspot_details).findMany({
        where: { itinerary_plan_ID: itineraryPlanId, deleted: 0, status: 1 },
        orderBy: [{ itinerary_route_ID: 'asc' }, { hotspot_order: 'asc' }, { route_hotspot_ID: 'asc' }],
      }),
      (draft ? (this.prisma as any).dvi_itinerary_plan_vendor_eligible_list : this.prisma.dvi_confirmed_itinerary_plan_vendor_eligible_list).findMany({
        where: {
          itinerary_plan_id: itineraryPlanId,
          deleted: 0,
          status: 1,
          itineary_plan_assigned_status: 1,
        },
        orderBy: draft ? [{ itinerary_plan_vendor_eligible_ID: 'asc' }] : [{ confirmed_itinerary_plan_vendor_eligible_ID: 'asc' }],
      }),
      draft ? Promise.resolve([]) : this.prisma.dvi_confirmed_itinerary_plan_vehicle_voucher_details.findMany({
        where: { itinerary_plan_id: itineraryPlanId, deleted: 0 },
        orderBy: [{ updatedon: 'desc' }, { cnf_itinerary_plan_vehicle_voucher_details_ID: 'desc' }],
      }),
      this.prisma.dvi_vehicle_type.findMany({
        where: { deleted: 0 },
        select: { vehicle_type_id: true, vehicle_type_title: true, occupancy: true },
      }),
      this.prisma.dvi_vehicle.findMany({
        where: { deleted: 0 },
        select: {
          vehicle_id: true,
          vehicle_type_id: true,
          registration_number: true,
          insurance_policy_number: true,
        },
      }),
      this.prisma.dvi_vehicle_gallery_details.findMany({
        where: { deleted: 0, status: 1 },
        orderBy: [{ vehicle_id: 'asc' }, { vehicle_gallery_details_id: 'asc' }],
        select: { vehicle_id: true, vehicle_gallery_name: true },
      }),
    ]);

    /*
      Transport Voucher branding belongs to the agent
      assigned to the confirmed itinerary.

      It does NOT depend on which DVI Admin/Staff user
      clicked Create/Confirm.

      No agent assigned -> preserve DVI Holidays branding.
    */
    const assignedAgentId =
      Number(
        (plan as any).agent_id || 0,
      );

    const agentContext =
      assignedAgentId > 0
        ? await Promise.all([
            this.prisma.dvi_agent.findFirst({
              where: {
                agent_ID: assignedAgentId,
                deleted: 0,
              },
              select: {
                agent_name: true,
                agent_lastname: true,
                agent_email_id: true,
                agent_primary_mobile_number: true,
              },
            }),

            this.prisma.dvi_agent_configuration.findMany({
              where: {
                agent_id: assignedAgentId,
                deleted: 0,
              },
              select: {
                agent_config_id: true,
                company_name: true,
                site_logo: true,
                invoice_logo: true,
                status: true,
              },
              orderBy: [
                {
                  status: 'desc',
                },
                {
                  agent_config_id: 'desc',
                },
              ],
            }),
          ])
        : [null, []];

    const assignedAgent =
      agentContext[0] as any;

    const agentConfigurations =
      (agentContext[1] || []) as any[];

    const activeAgentConfig =
      agentConfigurations.find(
        (config) =>
          Number(
            config?.status || 0,
          ) === 1,
      ) ??
      agentConfigurations[0] ??
      null;

    const assignedAgentName =
      [
        String(
          assignedAgent?.agent_name || '',
        ).trim(),

        String(
          assignedAgent?.agent_lastname || '',
        ).trim(),
      ]
        .filter(Boolean)
        .join(' ');

    const useAssignedAgentBranding =
      assignedAgentId > 0 &&
      Boolean(assignedAgent);

    const agentCompanyName =
      String(
        activeAgentConfig?.company_name ||
          assignedAgentName ||
          '',
      ).trim();

    const agentPhone =
      String(
        assignedAgent
          ?.agent_primary_mobile_number ||
          '',
      ).trim();

    const agentEmail =
      String(
        assignedAgent
          ?.agent_email_id ||
          '',
      ).trim();

    /*
      Transport Voucher is a printable document:
      prefer the Agent invoice logo.

      If no invoice logo exists, use the Agent site logo.
    */
    const rawAgentLogo =
      String(
        activeAgentConfig?.invoice_logo ||
          activeAgentConfig?.site_logo ||
          '',
      ).trim();

    const agentLogoPath =
      rawAgentLogo
        ? (
            rawAgentLogo.includes('/') ||
            rawAgentLogo.includes('\\')
              ? rawAgentLogo
              : `/uploads/agent_gallery/${rawAgentLogo}`
          )
        : '';

    /*
      Do not mix DVI contact information into an
      Agent-branded voucher.

      For Agent itineraries, unavailable Agent fields
      remain blank rather than falling back to DVI.
    */
    const voucherCompanyName =
      useAssignedAgentBranding
        ? (
            agentCompanyName ||
            assignedAgentName ||
            'Agent'
          )
        : 'DVI Holidays';

    const voucherTagline =
      useAssignedAgentBranding
        ? ''
        : 'Travel Beyond Expectations';

    const voucherPhone =
      useAssignedAgentBranding
        ? agentPhone
        : (
            String(
              settings?.company_contact_no ||
                '9919911948',
            ).trim() ||
            '9919911948'
          );

    const voucherEmail =
      useAssignedAgentBranding
        ? agentEmail
        : (
            String(
              settings?.company_email_id ||
                'vsr@dvi.co.in',
            ).trim() ||
            'vsr@dvi.co.in'
          );

    /*
      Agent configuration currently has no dedicated
      website field, so do not show the DVI website on
      an Agent-branded voucher.
    */
    const voucherWebsite =
      useAssignedAgentBranding
        ? ''
        : 'www.dvi.travel';

    /*
      Transport Voucher branding priority:

      1. Agent invoice logo
      2. Agent site logo
      3. Real DVI voucher logo

      This guarantees a real image in the PDF instead
      of the text-initial fallback whenever an Agent
      does not have a custom logo.
    */
    const dviFallbackLogoPath =
      '/uploads/logo/dvi-voucher-logo.png';

    const agentBrandText =
      [
        agentCompanyName,
        assignedAgentName,
      ]
        .filter(Boolean)
        .join(' ')
        .trim()
        .toLowerCase();

    /*
      DVI-branded Agent examples:
      - DVI Holidays
      - Doview Holidays
      - Nagappan DVI Holidays

      External examples:
      - MMT
      - any other independent Agent company

      Email domain is intentionally NOT used here.
    */
    const isDviAgentBrand =
      agentBrandText.includes('dvi') ||
      agentBrandText.includes('doview') ||
      agentBrandText.includes('do view');

    const voucherLogoPath =
      useAssignedAgentBranding
        ? (
            isDviAgentBrand
              ? dviFallbackLogoPath
              : agentLogoPath
          )
        : dviFallbackLogoPath;

    const hotspotIds = Array.from(
      new Set(
        (routeHotspots as any[])
          .map((row: any) => Number(row.hotspot_ID || 0))
          .filter((id: number) => id > 0),
      ),
    );

    const hotspots = hotspotIds.length
      ? await this.prisma.dvi_hotspot_place.findMany({
          where: { hotspot_ID: { in: hotspotIds } as any, deleted: 0 },
          select: { hotspot_ID: true, hotspot_name: true },
        })
      : [];

    const vehicleTypeById = new Map<number, { title: string; occupancy: number }>();
    for (const row of vehicleTypes) {
      vehicleTypeById.set(Number(row.vehicle_type_id || 0), {
        title: String(row.vehicle_type_title || 'Vehicle'),
        occupancy: Number(row.occupancy || 0),
      });
    }

    const vehicleById = new Map<number, { registrationNumber: string; insurancePolicy: string; vehicleTypeId: number }>();
    for (const row of vehicles) {
      vehicleById.set(Number(row.vehicle_id || 0), {
        registrationNumber: String(row.registration_number || '').trim(),
        insurancePolicy: String(row.insurance_policy_number || '').trim(),
        vehicleTypeId: Number(row.vehicle_type_id || 0),
      });
    }

    const vehicleImageByVehicleId = new Map<number, string>();
    for (const row of vehicleImages) {
      const vehicleId = Number(row.vehicle_id || 0);
      const imageName = String(row.vehicle_gallery_name || '').trim();
      if (!vehicleId || !imageName || vehicleImageByVehicleId.has(vehicleId)) continue;
      vehicleImageByVehicleId.set(vehicleId, `/uploads/vehicle_gallery/${imageName}`);
    }

    const hotspotNameById = new Map<number, string>();
    for (const hotspot of hotspots) {
      hotspotNameById.set(Number(hotspot.hotspot_ID || 0), String(hotspot.hotspot_name || '').trim());
    }

    const eligibleIds = eligibleRows
      .map((row: any) => Number(row.confirmed_itinerary_plan_vendor_eligible_ID || row.itinerary_plan_vendor_eligible_ID || 0))
      .filter((id: number) => id > 0);

    const vehicleDetailRows = eligibleIds.length
      ? await this.prisma.$queryRawUnsafe(`
          SELECT
            itinerary_plan_vendor_eligible_ID,
            itinerary_route_id,
            itinerary_route_date,
            vehicle_id,
            itinerary_route_location_from,
            itinerary_route_location_to
          FROM dvi_itinerary_plan_vendor_vehicle_details
          WHERE itinerary_plan_id = ${Number(itineraryPlanId || 0)}
            AND deleted = 0
            AND itinerary_plan_vendor_eligible_ID IN (${eligibleIds.join(',')})
          ORDER BY itinerary_route_date ASC, itinerary_route_id ASC, itinerary_plan_vendor_vehicle_details_ID ASC
        `) as any[]
      : [];

    const vehicleDetailByRouteId = new Map<number, any>();
    const vehicleDetailByEligibleId = new Map<number, any>();
    for (const row of vehicleDetailRows) {
      const routeId = Number((row as any).itinerary_route_id || 0);
      if (routeId && !vehicleDetailByRouteId.has(routeId)) {
        vehicleDetailByRouteId.set(routeId, row);
      }

      const eligibleId = Number((row as any).itinerary_plan_vendor_eligible_ID || 0);
      if (eligibleId && !vehicleDetailByEligibleId.has(eligibleId)) {
        vehicleDetailByEligibleId.set(eligibleId, row);
      }
    }

    const eligibleById = new Map<number, any>();
    for (const row of eligibleRows as any[]) {
      const eligibleId = Number(row.confirmed_itinerary_plan_vendor_eligible_ID || row.itinerary_plan_vendor_eligible_ID || 0);
      if (!eligibleId || eligibleById.has(eligibleId)) continue;
      eligibleById.set(eligibleId, row);
    }

    const noVehiclePlaceholder = '/uploads/hd_vehicle_gallery/no_vehicle.jpg';
    const dedupeKeys = new Set<string>();
    const vehicleRowsSource = vehicleVouchers.length ? vehicleVouchers : eligibleRows;
    const vehiclesForVoucher = vehicleRowsSource
      .map((sourceRow: any) => {
        const eligibleId = Number(
          sourceRow.confirmed_itinerary_plan_vendor_eligible_ID
          || sourceRow.itinerary_plan_vendor_eligible_ID
          || 0,
        );
        const eligible = eligibleById.get(eligibleId) || sourceRow;
        const vehicleDetail = vehicleDetailByEligibleId.get(eligibleId) || null;
        const vehicleTypeId = Number(
          eligible?.vehicle_type_id
          || sourceRow?.vehicle_type_id
          || 0,
        );
        const vehicleId = Number(
          eligible?.vehicle_id
          || sourceRow?.vehicle_id
          || vehicleDetail?.vehicle_id
          || 0,
        );
        const dedupeKey = `${eligibleId || 0}:${vehicleTypeId || 0}:${vehicleId || 0}`;
        if (dedupeKeys.has(dedupeKey)) {
          return null;
        }
        dedupeKeys.add(dedupeKey);

        const vehicleType = vehicleTypeById.get(vehicleTypeId) || { title: 'Vehicle', occupancy: 0 };
        const vehicle = vehicleById.get(vehicleId) || null;
        const amountValue = Number(
          sourceRow?.total_amount
          || sourceRow?.vehicle_amount
          || eligible?.total_amount
          || eligible?.vehicle_amount
          || 0,
        );

        return {
          type: String(vehicleType.title || sourceRow?.vehicle_type_title || 'Vehicle').trim() || 'Vehicle',
          vehicleNo: String(vehicle?.registrationNumber || sourceRow?.vehicle_no || 'To be assigned').trim() || 'To be assigned',
          seatingCapacity: vehicleType.occupancy > 0 ? `${vehicleType.occupancy} Seater` : 'As per vehicle type',
          ac: 'Yes',
          luggageSpace: 'Adequate',
          insurance: vehicle?.insurancePolicy ? `Policy: ${vehicle.insurancePolicy}` : 'Comprehensive',
          imagePath: vehicleImageByVehicleId.get(vehicleId)
            || (vehicleId ? '/uploads/vehicle_gallery/no_vehicle.jpeg' : '')
            || noVehiclePlaceholder,
          vendorName: String(eligible?.vendor_name || sourceRow?.vendor_name || '').trim(),
          origin: String(
            eligible?.vehicle_origin
            || eligible?.origin
            || sourceRow?.vehicle_origin
            || sourceRow?.origin
            || '',
          ).trim(),
          qty: Number(sourceRow?.vehicle_count || eligible?.vehicle_count || sourceRow?.total_qty || eligible?.total_qty || 1) || 1,
          amount: amountValue > 0 ? `Rs. ${amountValue.toLocaleString('en-IN', { maximumFractionDigits: 2 })}` : '',
          confirmedBy: String(sourceRow?.vehicle_confirmed_by || sourceRow?.confirmed_by || '').trim(),
          confirmedMobile: String(sourceRow?.vehicle_confirmed_mobile_no || sourceRow?.confirmed_mobile_no || '').trim(),
          confirmedEmail: String(sourceRow?.vehicle_confirmed_email_id || sourceRow?.confirmed_email_id || '').trim(),
        };
      })
      .filter(Boolean) as TransportVoucherDetails['vehicles'];

    const fallbackVehicle: TransportVoucherDetails['vehicle'] = {
      type: 'Vehicle',
      vehicleNo: 'To be assigned',
      seatingCapacity: 'As per vehicle type',
      ac: 'Yes',
      luggageSpace: 'Adequate',
      insurance: 'Comprehensive',
      imagePath: noVehiclePlaceholder,
    };
    const primaryVehicle = vehiclesForVoucher[0] || fallbackVehicle;
    const primaryEligibleId = Number(
      primaryVehicle && vehicleRowsSource.length
        ? (
            (vehicleRowsSource[0] as any)?.confirmed_itinerary_plan_vendor_eligible_ID
            || (vehicleRowsSource[0] as any)?.itinerary_plan_vendor_eligible_ID
            || 0
          )
        : 0,
    );
    const selectedVehicleVoucher = primaryEligibleId
      ? vehicleVouchers.find((voucher: any) => (
          Number(voucher.confirmed_itinerary_plan_vendor_eligible_ID || 0) === primaryEligibleId
          || Number(voucher.itinerary_plan_vendor_eligible_ID || 0) === primaryEligibleId
        ))
      : (vehicleVouchers[0] || null);

    const routeLocations = routes
      .map((route: any) => this.shortTransportLocationName(String(route.location_name || '').trim()))
      .filter(Boolean)
      .filter((value: string, index: number, arr: string[]) => arr.indexOf(value) === index);
    const departureLocation = this.shortTransportLocationName(
      String(plan.departure_location || routeLocations[routeLocations.length - 1] || '').trim(),
    );
    if (departureLocation && routeLocations[routeLocations.length - 1] !== departureLocation) {
      routeLocations.push(departureLocation);
    }

    const routeHotspotsByRouteId = new Map<number, any[]>();
    for (const row of routeHotspots as any[]) {
      const routeId = Number(row.itinerary_route_ID || 0);
      if (!routeId) continue;
      if (!routeHotspotsByRouteId.has(routeId)) {
        routeHotspotsByRouteId.set(routeId, []);
      }
      routeHotspotsByRouteId.get(routeId)!.push(row);
    }

    const days = routes.map((route: any, index: number) => {
      const routeId = Number(route.itinerary_route_ID || 0);
      const rows = routeHotspotsByRouteId.get(routeId) || [];
      const placeNames = Array.from(new Set(
        rows
          .map((row: any) => hotspotNameById.get(Number(row.hotspot_ID || 0)) || '')
          .map((value: string) => value.trim())
          .filter(Boolean),
      ));
      const vehicleDetail = vehicleDetailByRouteId.get(routeId);
      const fromLocation = this.shortTransportLocationName(String(
        vehicleDetail?.itinerary_route_location_from
        || route.location_name
        || plan.arrival_location
        || '',
      ).trim());
      const toLocation = this.shortTransportLocationName(String(
        vehicleDetail?.itinerary_route_location_to
        || route.next_visiting_location
        || routes[index + 1]?.location_name
        || departureLocation
        || fromLocation,
      ).trim());
      const routeDate = route.itinerary_route_date ? new Date(route.itinerary_route_date) : null;

      return {
        dayNo: index + 1,
        date: routeDate && !Number.isNaN(routeDate.getTime())
          ? routeDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
          : '--',
        weekday: routeDate && !Number.isNaN(routeDate.getTime())
          ? routeDate.toLocaleDateString('en-IN', { weekday: 'long' })
          : '--',
        routeAndPlaces: placeNames.length > 0
          ? placeNames.map((name: string) => this.decodeTransportHtml(name)).join(', ')
          : this.decodeTransportHtml(String(route.location_name || 'Sightseeing to be advised')),
        travelRoute: [fromLocation, toLocation].filter(Boolean).join(' - ') || 'Route to be advised',
        startTime: this.formatTime(route.route_start_time as any),
        endTime: this.formatTime(route.route_end_time as any),
      };
    });

   const totalNights = Math.max(
  0,
  Number(plan.no_of_nights || 0),
);

const nightLocations = routes
  .slice(0, totalNights)
  .map((route, index) => {
    const location = String(
      route.next_visiting_location ||
      routes[index + 1]?.location_name ||
      '',
    ).trim();

    return {
      nightNo: index + 1,

      date: this.formatTransportVoucherDate(
        route.itinerary_route_date,
      ),

      location: location
        ? this.decodeTransportHtml(location)
        : 'To be advised',
    };
  });

const fallbackVoucherNo = this.buildTransportVoucherNumber(
  itineraryPlanId,
  plan.createdon || new Date(),
);
    const rawVoucherNo = String(selectedVehicleVoucher?.vehicle_confirmed_reservation || '').trim();
    const voucherNo = draft ? "NOT CONFIRMED" : rawVoucherNo && rawVoucherNo.length > 3 ? rawVoucherNo : fallbackVoucherNo;

    const primaryGuestName = customer
      ? `${String(customer.customer_salutation || '').trim()} ${String(customer.customer_name || '').trim()}`.trim()
      : '';
const guestName = primaryGuestName || 'Guest';

/* GLOBAL SETTINGS - TRANSPORT CANCELLATION POLICY */

const vehicleVoucherTerms = String(
  settings?.vehicle_voucher_terms_condition || '',
);

const decodedVoucherTerms = this.decodeTransportHtml(
  this.decodeTransportHtml(vehicleVoucherTerms),
);

const voucherTermsText = this.decodeTransportHtml(
  decodedVoucherTerms
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' '),
);

const cancellationPolicyMatch =
  voucherTermsText.match(
    /\bCancellation\s+(?:Policy|Policies|Terms)\s*:?\s*([\s\S]*)$/i,
  );

const cancellationPolicyText =
  cancellationPolicyMatch?.[1]
    ?.replace(
      /\bEnd of Cancellation Policy\b[\s\S]*$/i,
      '',
    )
    .trim() || '';

const cancellationPolicy = cancellationPolicyText
  ? [cancellationPolicyText]
  : [];
    const flightArrival = this.parseTransportFlightDetails(customer?.arrival_flight_details, customer?.arrival_date_and_time || plan.trip_start_date_and_time);
    const flightDeparture = this.parseTransportFlightDetails(customer?.departure_flight_details, customer?.departure_date_and_time || plan.trip_end_date_and_time);

    if (process.env.DEBUG_TRANSPORT_VOUCHER_VEHICLES === '1') {
 console.log('[TRANSPORT_VOUCHER_VEHICLES]', {
        itineraryPlanId,
        vehicleVoucherCount: vehicleVouchers.length,
        eligibleRowsCount: eligibleRows.length,
        vehiclesForVoucher: vehiclesForVoucher.map((vehicle) => ({
          type: vehicle.type,
          vehicleNo: vehicle.vehicleNo,
          qty: vehicle.qty,
          confirmedBy: vehicle.confirmedBy,
        })),
      });
    }

    return {
      voucher: {
        voucherNo,
        date: this.formatTransportVoucherDate(selectedVehicleVoucher?.updatedon || plan.updatedon || new Date()),
        title: String(plan.itinerary_quote_ID || `Plan ${itineraryPlanId}` || 'DVI Holidays Transport Voucher').trim(),
        dateRange: this.buildTransportDateRange(plan.trip_start_date_and_time, plan.trip_end_date_and_time),
      },
      company: {
        name: voucherCompanyName,
        tagline: voucherTagline,
        phone: voucherPhone,
        email: voucherEmail,
        website: voucherWebsite,
        logoPath: voucherLogoPath,
        qrText: `Transport Voucher ${voucherNo}`,
      },
      guest: {
        name: guestName,
        pax: this.buildPassengerMixLabel(
          Number(plan.total_adult || 0),
          Number(plan.total_children || 0),
          Number(plan.total_infants || 0),
        ),
        contactNo: String(customer?.primary_contact_no || '').trim() || '--',
        email: String(customer?.email_id || '').trim() || '--',
        pickupLocation: this.shortTransportLocationName(String(plan.arrival_location || routeLocations[0] || '').trim()) || 'To be advised',
        dropLocation: departureLocation || 'To be advised',
      },
   trip: {
  tourType: 'Private',
  travelRegion: routeLocations.length > 0
    ? routeLocations.join(' - ')
    : 'Travel region to be advised',
checkInDate: this.formatTransportVoucherDate(plan.trip_start_date_and_time),

checkOutDate: this.formatTransportVoucherDate(plan.trip_end_date_and_time),

arrivalTime: plan.trip_start_date_and_time
  ? this.formatTime(plan.trip_start_date_and_time)
  : 'Not Provided',

departureTime: plan.trip_end_date_and_time
  ? this.formatTime(plan.trip_end_date_and_time)
  : 'Not Provided',
  duration: `${Number(plan.no_of_days || 0)} Days / ${Number(plan.no_of_nights || 0)} Nights`,
  earlyArrivalPreferenceMessage: getTransportEarlyArrivalMessage(
    (plan as any).transport_early_arrival_option,
  ),

  nightLocations,
},
        flight: {
          arrival: flightArrival,
          departure: flightDeparture,
        },
        vehicle: primaryVehicle,
        vehicles: vehiclesForVoucher.length ? vehiclesForVoucher : [primaryVehicle],
        days,
      footer: {
        inclusions: [
          'Private vehicle as mentioned above',
          'Fuel, driver allowance, toll and parking',
          'Driver accommodation and meals',
          'All transfers and sightseeing as per itinerary',
        ],
        notes: [
          draft ? 'NOT CONFIRMED - saved itinerary reference only; not proof of reservation or payment.' : 'This voucher is valid only for the dates mentioned above.',
          'Itinerary is subject to change due to weather, traffic or unforeseen circumstances.',
          'Please carry a valid ID proof during travel.',
          'Please be ready 10 minutes before the scheduled start time.',
        ],
cancellationPolicy,
emergencyPhone: voucherPhone,
emergencyEmail: voucherEmail,
stateContacts: await this.loadTransportStateContacts(routes),
      },
    };
  }


  async getDviTransportVoucherDetails(
    itineraryPlanId: number, draft?: { plan: any; customer: any },
  ): Promise<TransportVoucherDetails> {
    const data =
      await this.getTransportVoucherDetails(
        itineraryPlanId, draft,
      );

   const settings =
  await this.prisma.dvi_global_settings.findFirst({
    where: {
      status: 1,
      deleted: 0,
    },
    select: {
      company_name: true,
      company_contact_no: true,
      company_email_id: true,
    },
  });

    const companyName =
      String(
        settings?.company_name ||
          'DVI Holidays',
      ).trim() || 'DVI Holidays';

    const phone =
      String(
        settings?.company_contact_no ||
          '9919911948',
      ).trim() || '9919911948';

    const email =
      String(
        settings?.company_email_id ||
          'vsr@dvi.co.in',
      ).trim() || 'vsr@dvi.co.in';

    return {
      ...data,

      company: {
        ...data.company,

        name: companyName,

        tagline:
          'Travel Beyond Expectations',

        phone,

        email,

        website:
          'www.dvi.travel',

        logoPath:
          '/uploads/logo/dvi-voucher-logo.png',
      },

      footer: {
        ...data.footer,

        emergencyPhone:
          phone,

        emergencyEmail:
          email,
      },
    };
  }

}
