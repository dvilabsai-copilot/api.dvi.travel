import type { dvi_itinerary_plan_details, dvi_itinerary_plan_hotel_details, dvi_itinerary_route_details, Prisma } from '@prisma/client';
import { inferCanonicalHotelRatePlanCode, inferCanonicalHotelRatePlanCodeFromMealText } from '../../hotels/hotel-rate-plans';
import { allocateTboRouteNightPricing } from '../../hotels/utils/tbo-room-night-pricing';
import { HotelPricingService } from '../hotels/hotel-pricing.service';
import type { ItineraryHotelDetailsTboService } from '../itinerary-hotel-details-tbo.service';
import { normalizeHotelDisplayName } from '../utils/hotel-selection-identity.util';
import { getValidatedTboRoomNightBreakdownForDate } from '../utils/validated-tbo-room-night-breakdown.util';
import { cityKey } from './destination-intelligence.service';
import type { HotelStayBlockValidationService, StayBlockCandidate } from './hotel-stay-block-validation.service';
import { nightDate } from './elastic-night-schedule';

type Hotel = dvi_itinerary_plan_hotel_details;
type Plan = dvi_itinerary_plan_details;
type Route = dvi_itinerary_route_details;
type VerifiedNightHotel = {
  rows: Hotel[];
  candidate: StayBlockCandidate;
  rates: unknown[];
  name: string;
  quantity: number;
  roomId?: number;
};
type HotelExtensionFailure = { reason: string };

function selectedRate(row: Hotel) {
  try {
    const rate = JSON.parse(row.selected_price_snapshot ?? '{}');
    return {
      room: String(rate.providerRoomId || rate.roomId || '').trim(),
      rate: String(rate.rateId || rate.ratePlanId || '').trim(),
      roomType: String(rate.roomType || rate.roomTypeName || '').trim(),
      meal: String(rate.mealPlanCode || rate.mealPlan || '').trim(),
      refundable: row.hotel_provider === 'tbo' && typeof rate.isRefundable === 'boolean' ? rate.isRefundable : undefined,
    };
  } catch {
    return { room: '', rate: '', roomType: '', meal: '' };
  }
}

export function extensionHotelGroup(rows: Hotel[], plan: Plan, routes: Route[]) {
  const groups = [...new Set(rows.map(row => row.group_type))];
  const picked = [...new Set(rows.filter(row => row.selection_origin === 'USER_SELECTED').map(row => row.group_type))];
  const group = plan.selected_hotel_group_type || (picked.length === 1 ? picked[0] : groups.length === 1 ? groups[0] : undefined);
  const selected = rows.filter(row => row.group_type === group);
  const stayed = routes.slice(0, -1).map(route => selected.filter(row => row.itinerary_route_id === route.itinerary_route_ID));
  if (!group || stayed.some(rows => rows.length !== 1 || !rows[0].itinerary_route_date ||
      !(rows[0].hotel_id || (rows[0].hotel_provider === 'tbo' && rows[0].hotel_code?.trim())) ||
      rows[0].early_checkin || rows[0].hotel_cancellation_status || rows[0].requires_price_reacceptance)) return null;
  if (selected.length !== stayed.length) return null;
  return { group, rows: stayed.map(([row]) => row) };
}

export async function verifyExtendedHotel(
  tx: Prisma.TransactionClient, validation: HotelStayBlockValidationService, pricing: HotelPricingService,
  tbo: ItineraryHotelDetailsTboService, plan: Plan, routes: Route[], hotels: Hotel[], newEnd: Date,
): Promise<VerifiedNightHotel | HotelExtensionFailure> {
  const last = hotels.at(-1)!;
  const provider = last.hotel_provider;
  if (provider !== 'axisrooms' && provider !== 'staah' && provider !== 'tbo') {
    return { reason: 'The selected hotel has no connected dated room inventory for an extension. Ask the hotel for a revised quote.' };
  }
  const identity = selectedRate(last);
  const quantity = plan.preferred_room_count || last.total_no_of_rooms;
  if (!(quantity > 0) || last.total_no_of_rooms !== quantity || !identity.meal || last.selected_currency !== 'INR') {
    return { reason: 'The saved hotel needs an exact room, occupancy, meal plan and INR rate before dates can be changed.' };
  }
  const city = cityKey(routes.at(-2)?.next_visiting_location ?? '');
  let index = hotels.length - 1;
  while (index > 0 && cityKey(routes[index - 1].next_visiting_location ?? '') === city) index--;
  const extendedStay = hotels.slice(index);
  const stayDates = [...extendedStay.map(row => nightDate(row.itinerary_route_date!)), nightDate(routes.at(-1)!.itinerary_route_date!)];
  const routeIds = routes.slice(index).map(route => route.itinerary_route_ID);
  if (extendedStay.some(row => row.hotel_id !== last.hotel_id || row.hotel_provider !== provider ||
      (provider === 'tbo' && row.hotel_code !== last.hotel_code) ||
      row.total_no_of_rooms !== quantity || row.selected_currency !== 'INR' ||
      JSON.stringify(selectedRate(row)) !== JSON.stringify(identity))) {
    return { reason: 'The final stay has more than one hotel, room or meal plan. Confirm a continuous room selection before extending it.' };
  }
  if (extendedStay.some(row => row.total_amenities_cost > 0 || row.total_amenities_gst_amount > 0)) {
    return { reason: 'The selected stay includes separately priced hotel amenities. Recheck those charges before extending it.' };
  }
  if (provider === 'tbo') {
    const result = await verifyTboNight(tbo, plan, extendedStay, routeIds, stayDates, nightDate(newEnd), quantity);
    if ('reason' in result) return result;
    return { ...result, rows: [...hotels.slice(0, index), ...result.rows] };
  }
  if (!identity.room || !identity.rate || !last.hotel_id) {
    return { reason: 'The saved hotel needs an exact room and supplier rate before dates can be changed.' };
  }
  const hotel = await tx.dvi_hotel.findUnique({ where: { hotel_id: last.hotel_id } });
  if (!hotel || hotel.deleted || !hotel.status) return { reason: 'The selected hotel is no longer active.' };
  const internalRoom = await tx.dvi_hotel_rooms.findFirst({ where: { hotel_id: last.hotel_id, deleted: 0,
    OR: [{ room_ref_code: identity.room }, ...(/^\d+$/.test(identity.room) ? [{ room_ID: Number(identity.room) }] : [])] } });
  const roomId = Number(internalRoom?.room_ID ?? 0);
  if (!Number.isInteger(roomId) || roomId < 1 || roomId > 2147483647) {
    return { reason: 'The selected supplier room is missing its hotel room mapping.' };
  }
  const candidate: StayBlockCandidate = {
    planId: plan.itinerary_plan_ID, provider, hotelCode: String(last.hotel_id), hotelName: hotel.hotel_name,
    roomId: identity.room, rateId: identity.rate, roomType: identity.roomType, mealPlan: identity.meal,
    checkInDate: stayDates[0], checkOutDate: nightDate(newEnd), nights: stayDates.length, requiredRooms: quantity,
    // The old departure route represents the added accommodation date in this simulation.
    routeIds, stayDates,
    stayKey: [provider, last.hotel_id, identity.room, identity.rate, ...stayDates].join(':'),
  };
  const result = await (provider === 'axisrooms'
    ? validation.validateAxisRoomsStayBlock(candidate) : validation.validateStaahStayBlock(candidate));
  if (result.blocked || !result.canBookMultiNight) {
    return { reason: result.restrictionConflicts.map(conflict => conflict.message).join('. ') ||
      'The hotel could not verify room availability for the complete revised stay.' };
  }
  const rateMatches = (value: string | undefined) => value?.toLowerCase() === identity.rate.toLowerCase() ||
    (provider === 'axisrooms' && value?.toLowerCase().split('|').at(-1) === identity.rate.toLowerCase());
  if (result.nightlyRates.length !== stayDates.length || result.nightlyRates.some((row, i) => row.date !== stayDates[i] ||
      !rateMatches(row.rateId) || !row.rateOptionId || !Number.isFinite(row.amountAfterTax) || row.amountAfterTax <= 0)) {
    return { reason: 'The hotel did not return the selected nightly rate for every revised date.' };
  }
  const revised = await Promise.all(result.nightlyRates.map(async (rate, offset) => {
    const row = extendedStay[offset] ?? last;
    const sell = await pricing.calculateHotelNightPrice(hotel, rate.date, rate.amountAfterTax);
    const routeDate = new Date(rate.date + 'T00:00:00Z');
    return {
      ...row, itinerary_route_id: candidate.routeIds[offset], itinerary_route_date: routeDate,
      hotel_check_in_date: routeDate, hotel_check_out_date: new Date(routeDate.getTime() + 86_400_000),
      total_room_cost: sell.baseAmount, total_room_gst_amount: 0, total_hotel_cost: sell.sellAmount, total_hotel_tax_amount: 0,
      total_extra_bed_cost: 0, total_extra_bed_cost_gst_amount: 0,
      total_childwith_bed_cost: 0, total_childwith_bed_cost_gst_amount: 0,
      total_childwithout_bed_cost: 0, total_childwithout_bed_cost_gst_amount: 0,
      hotel_breakfast_cost: 0, hotel_breakfast_cost_gst_amount: 0, hotel_lunch_cost: 0, hotel_lunch_cost_gst_amount: 0,
      hotel_dinner_cost: 0, hotel_dinner_cost_gst_amount: 0, total_hotel_meal_plan_cost: 0, total_hotel_meal_plan_cost_gst_amount: 0,
      total_amenities_cost: 0, total_amenities_gst_amount: 0,
      hotel_margin_percentage: sell.marginPercentage, hotel_margin_rate: sell.marginBaseAmount,
      hotel_margin_rate_tax_amt: sell.marginGstAmount, hotel_margin_gst_percentage: sell.gstPercentage,
      hotel_margin_gst_type: sell.gstIncluded ? 1 : 2, selected_total_price: sell.sellAmount,
      selected_price_per_night: sell.sellAmount, selected_rate_option_id: rate.rateOptionId,
      selected_price_snapshot: JSON.stringify({ provider, hotelCode: last.hotel_code, roomId: identity.room,
        rateId: rate.rateId, roomType: identity.roomType, mealPlanCode: identity.meal, rateOptionId: rate.rateOptionId,
        bookingCode: rate.bookingCode, pricePerNight: sell.sellAmount, totalPrice: sell.sellAmount,
        basePricePerNight: sell.baseAmount, hotelMarginAmount: sell.marginAmount, hotelMarginPercentage: sell.marginPercentage }),
    };
  }));
  return { rows: [...hotels.slice(0, index), ...revised], candidate, rates: result.nightlyRates,
    name: hotel.hotel_name || last.hotel_code || 'Selected hotel', quantity, roomId };
}

const mealCode = (value: string) =>
  inferCanonicalHotelRatePlanCode(value) || inferCanonicalHotelRatePlanCodeFromMealText(value);
const roomKey = (value: unknown) => normalizeHotelDisplayName(value).toLowerCase();

export async function verifyTboNight(
  tbo: Pick<ItineraryHotelDetailsTboService, 'searchSelectedHotelForContinuousStay'>,
  plan: Plan, stay: Hotel[], routeIds: number[], stayDates: string[], checkOutDate: string, quantity: number,
): Promise<VerifiedNightHotel | HotelExtensionFailure> {
  const last = stay.at(-1)!;
  const identity = selectedRate(last);
  const hotelCode = last.hotel_code?.trim();
  const meal = mealCode(identity.meal);
  const margin = last.hotel_margin_percentage;
  if (!hotelCode || !identity.roomType || !meal || quantity > 6 || plan.preferred_room_count !== quantity ||
      stay.some(row => row.hotel_margin_percentage !== margin || row.total_hotel_meal_plan_cost > 0 ||
        row.total_extra_bed_cost > 0 || row.total_childwith_bed_cost > 0 || row.total_childwithout_bed_cost > 0)) {
    return { reason: 'The saved hotel has a room allocation or separate supplements that cannot be repriced together.' };
  }
  const dates = { checkInDate: stayDates[0], checkOutDate };
  const offers = await tbo.searchSelectedHotelForContinuousStay({
    planId: plan.itinerary_plan_ID, routeIds, provider: 'tbo', hotelCode, ...dates, requestedMealPlanCode: meal,
  }).catch(() => null);
  if (!offers) return { reason: 'TBO could not complete the room availability check. Try again.' };
  const matches = offers.filter(offer =>
    offer.hotelCode === hotelCode && offer.currency === 'INR' && offer.isLiveBookable === true &&
    offer.roomCount === quantity && offer.supplementSummary?.requiresReview !== true &&
    roomKey(offer.roomType) === roomKey(identity.roomType) && mealCode(offer.mealPlanCode || offer.mealPlan || '') === meal &&
    (identity.refundable === undefined || offer.isRefundable === identity.refundable) &&
    Number(offer.totalFare) > 0 && (offer.bookingCode || offer.searchReference || '').includes('!TB!')
  ).sort((a, b) => Number(a.totalFare) - Number(b.totalFare));
  if (!matches.length) {
    return { reason: `TBO did not return ${quantity} room(s) of the saved ${identity.roomType} (${meal}) for ${dates.checkInDate} to ${dates.checkOutDate}.` };
  }
  const name = matches[0].hotelName;
  const candidate: StayBlockCandidate = {
    planId: plan.itinerary_plan_ID, provider: 'tbo', hotelCode, hotelName: name,
    roomType: identity.roomType, mealPlan: meal, ...dates, nights: stayDates.length, requiredRooms: quantity,
    routeIds, stayDates, stayKey: ['tbo', hotelCode, identity.roomType, meal, identity.refundable, ...stayDates].join(':'),
  };
  for (const offer of matches) {
    const lines = stayDates.map(date =>
      getValidatedTboRoomNightBreakdownForDate(offer.tboRoomNightBreakdown, offer.totalFare, date));
    if (lines.some(rows => rows?.length !== quantity || new Set(rows.map(row => row.roomNumber)).size !== quantity)) continue;
    const priced = allocateTboRouteNightPricing(routeIds.map((id, i) => ({
      routeId: id, routeDate: stayDates[i], breakdown: lines[i], marginPercentage: margin,
    })));
    if (!priced) continue;
    const rates = [...priced.values()];
    const bookingCode = offer.bookingCode || offer.searchReference;
    const rows = rates.map((rate, i) => {
      const row = stay[i] ?? last;
      const routeDate = new Date(rate.routeDate + 'T00:00:00Z');
      return {
        ...row, itinerary_route_id: rate.routeId, itinerary_route_date: routeDate,
        hotel_check_in_date: routeDate, hotel_check_out_date: new Date(routeDate.getTime() + 86_400_000),
        total_room_cost: rate.baseTotalPrice, total_room_gst_amount: 0, total_hotel_cost: rate.totalPrice, total_hotel_tax_amount: 0,
        hotel_margin_rate: rate.hotelMarginAmount, hotel_margin_rate_tax_amt: 0,
        selected_total_price: rate.totalPrice, selected_price_per_night: rate.totalPrice,
        selected_rate_option_id: offer.rateOptionId ?? bookingCode,
        selected_price_snapshot: JSON.stringify({
          provider: 'tbo', hotelCode, hotelName: name, roomType: identity.roomType, mealPlan: meal,
          isRefundable: offer.isRefundable, roomCount: quantity, bookingCode, searchReference: bookingCode,
          searchInitiatedAt: offer.supplierSearchCompletedAt, rateOptionId: offer.rateOptionId ?? bookingCode,
          selectionKey: offer.selectionKey, numberOfNights: stayDates.length, nightlyRates: rates,
          tboRoomNightBreakdown: offer.tboRoomNightBreakdown, tboChildWithBedRooming: offer.tboChildWithBedRooming,
          basePricePerNight: rate.baseTotalPrice, baseTotalPrice: rate.baseTotalPrice,
          hotelMarginAmount: rate.hotelMarginAmount, hotelMarginPercentage: margin,
          pricePerNight: rate.totalPrice, totalPrice: rate.totalPrice,
        }),
      };
    });
    return { rows, rates, candidate, name, quantity };
  }
  return { reason: 'TBO did not provide complete and reconcilable prices for all rooms on the revised dates.' };
}
