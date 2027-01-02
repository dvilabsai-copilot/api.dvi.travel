// FILE: src/modules/itineraries/itinerary-details.service.ts
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { savedVisitAdmissionPending } from './services/saved-visit-admission';
import {
  canViewItineraryCostBreakdown,
  isAgentRole,
  redactItineraryCostBreakdown,
  redactVehicleForAgent,
  redactVehicleCostBreakdowns,
} from './utils/itinerary-cost-visibility.util';
import { resolveItineraryPreference } from './utils/itinerary-preference.util';
import { resolveIntercityDisplayDistanceKm } from './utils/itinerary-distance.util';
import { displayVenueSegments, learnVenueNames } from './services/sightseeing-venue-identity';
import { resolveTimelineDistance } from './utils/itinerary-timeline-distance.util';
import { loadAppliedItineraryDays, matchingAppliedDay } from './services/itinerary-approval-state';
import { savedLunchVenue } from './services/en-route-lunch';
import { isFullLunch, LUNCH_END_SECONDS, LUNCH_LABEL, LUNCH_START_SECONDS } from './engines/helpers/timeline-lunch-policy';
import { ItineraryPricingService, money } from './itinerary-pricing.service';
import { PrismaService } from '../../prisma.service';
import type { Prisma } from '@prisma/client';
import { LatestItineraryQueryDto } from './dto/latest-itinerary-query.dto';
import { previewStoredRoutePlazas, serviceDay, type TollPlazaPreview } from '../locations/services/route-toll-estimator';
import { calculateRouteTollCharges, getEffectiveTimeLimitKm } from './engines/vehicle-calculation.helpers';
import { filterActiveVendorCandidateRows } from './utils/active-vendor-candidate.util';
import {
  buildVehicleRateAvailabilityMessage,
  getVehicleRateAvailability,
} from './utils/vehicle-rate-availability.util';
import { haversineKm } from './utils/distance-utils';
import {
  buildEntryTicketBreakdown,
  type EntryTicketBreakdownDto,
} from './utils/entry-ticket-breakdown.util';
import { ItineraryDetailsVehicleKmService, withApprovedRouteKm } from './services/itinerary-details-vehicle-km.service';
import { getFinalTerminalDepartureText } from './utils/final-terminal-departure-text.util';
import { resolveDirectAirportHotelPickup, shouldOmitSyntheticDepartureStart } from './utils/departure-timeline-display.util';
import { isUnresolvedSupplierPickup, resolveSupplierAirportPickup } from './engines/helpers/airport-supplier-pickup.helper';
import { canOfferAirportLeisureFitHere } from './utils/departure-fit-here-policy.util';
import { getTransportEarlyArrivalMessage } from './transport-early-arrival';
import { readTransportTripType, type TransportTripType } from './transport-trip-type';
import { ItineraryHotelDetailsTboService } from './itinerary-hotel-details-tbo.service';
import {
  SystemRole,
  isLegacyTravelExpertUser,
} from '../auth/constants/system-role.constants';
import { HotelAvailabilitySnapshotService } from './services/hotel-availability-snapshot.service';
import { GlobalSettingsService } from '../settings/global-settings/global-settings.service';
import { hotelStayTotal } from './utils/hotel-stay-pricing.util';
import { normalizeAxisRoomsChildSupplement } from './utils/hotel-selection-pricing.util';
import {
  normalizeHotelDisplayName,
  parseHotelSelectionSnapshot,
} from './utils/hotel-selection-identity.util';
import {
  projectHotelPayablePricing,
  resolveOrdinaryMealPlanCostForNight,
  resolveSelectedHotelAmount,
  resolveStoredHotelPayablePricing,
} from './utils/hotel-payable-pricing.util';
import { toDatabaseBusinessDate } from './utils/itinerary.utils';
import {
  selectAdminMatchingOccupancyRow,
  selectOfflineRoomRate,
} from './services/offline-hotel-catalog.service';
import {
  resolveItineraryExtraMarginConfig,
} from './utils/itinerary-extra-margin.util';
import { shouldSkipRepeatedHotelNight } from './utils/hotel-route-total.util';
import { resolveVehicleTermsCondition } from './utils/vehicle-terms.util';
import { getHotspotClosingGraceMinutes } from './utils/hotspot-closing-grace.util';
import {
  TimelineTravelDataService,
  resolveHouseboatSightseeingDay,
} from './engines/helpers/timeline-travel-data.service';
import { TimelineRoutePolicyService } from './engines/helpers/timeline-route-policy.service';
import { isPlanAirportDepartureRoute } from './engines/helpers/timeline-arrival-hotel-decision.service';
import { TimeConverter } from './engines/helpers/time-converter';
import { hotelDriveAfterWait } from './engines/helpers/timeline-hotel-wait-display';

// ---------------------------------------------------------------------------
// DTOs for Itinerary Details response (shared shape with frontend)
// ---------------------------------------------------------------------------

export interface VehicleCostBreakdownItemDto {
  label: string;
  amount: number;
}

/** Convert "HH:MM:SS" or Prisma TIME buffer "X Hours Y Min" label */
function formatHmsDuration(raw: string | null | undefined): string {
  if (!raw) return '0 Hours 0 Min';
 // Prisma TIME fields come back as Buffer bytes or as e.g. "02:49:00"
  const str = String(raw).trim();
  const match = str.match(/^(\d{1,3}):(\d{2})(?::\d{2})?$/);
  if (match) {
    const h = parseInt(match[1], 10);
    const m = parseInt(match[2], 10);
    return `${h} Hours ${m} Min`;
  }
  return '0 Hours 0 Min';
}

function normalizeVehicleOfferText(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function normalizeVehicleOfferAmount(value: unknown): string {
  const amount = Number.parseFloat(String(value ?? 0));
  return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
}

function roundCurrency(value: number): number {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

// The engine saves half-paise ties with toFixed(2). Reconcile the display only
// after pricing, since the calculated margin also feeds itinerary discounts.
export function vehicleForDisplay(vehicle: ItineraryVehicleRowDto, saved?: {
  vendor_margin_amount?: number | null; vendor_margin_gst_amount?: number | null;
  vendor_margin_gst_type?: number | null; vehicle_grand_total?: number | null;
}): ItineraryVehicleRowDto {
  const { subtotal, vehicleGstAmount, vendorMarginAmount: margin, vendorMarginGstAmount: gst } = vehicle;
  const total = saved?.vehicle_grand_total;
  if (!saved || total == null || !Number.isFinite(total) || total <= 0 ||
      subtotal == null || vehicleGstAmount == null || margin == null || gst == null) return vehicle;

  const base = subtotal + vehicleGstAmount;
  const quoted = roundCurrency(total);
  if (roundCurrency(Math.abs(roundCurrency(base + margin + gst) - quoted)) !== 0.01) return vehicle;
  const reconcile = (stored: number | null | undefined, calculated: number, other: number) => {
    if (stored == null || !Number.isFinite(stored) || stored < 0) return undefined;
    const amount = roundCurrency(stored);
    return roundCurrency(Math.abs(amount - calculated)) === 0.01 &&
      roundCurrency(base + other + amount) === quoted ? amount : undefined;
  };
  const savedGst = saved.vendor_margin_gst_type === 2
    ? reconcile(saved.vendor_margin_gst_amount, gst, margin) : undefined;
  if (savedGst !== undefined) return { ...vehicle, vendorMarginGstAmount: savedGst };
  const savedMargin = reconcile(saved.vendor_margin_amount, margin, gst);
  return savedMargin === undefined ? vehicle : { ...vehicle, vendorMarginAmount: savedMargin };
}

function buildVehicleOfferKey(row: any): string {
  const assignedEligibleId =
    Number(row?.itineary_plan_assigned_status || 0) === 1
      ? Number(
          row?.itinerary_plan_vendor_eligible_ID || 0,
        )
      : 0;

  return [
    Number(row?.vendor_id || 0),
    Number(row?.vendor_branch_id || 0),
    Number(row?.vehicle_type_id || 0),
    Number(row?.vendor_vehicle_type_id || 0),
    assignedEligibleId,
    normalizeVehicleOfferText(row?.vehicle_orign),
    normalizeVehicleOfferAmount(
      row?.vehicle_grand_total,
    ),
  ].join('|');
}

function buildVehicleDetailKey(row: any): string {
  const routeDateRaw = row?.itinerary_route_date;
  const routeDate =
    routeDateRaw instanceof Date
      ? routeDateRaw.toISOString().slice(0, 10)
      : String(routeDateRaw ?? '').slice(0, 10);
  return [
    Number(row?.itinerary_plan_vendor_eligible_ID || 0),
    Number(row?.itinerary_route_id || 0),
    Number(row?.vehicle_id || 0),
    routeDate,
  ].join('|');
}

function toSortableDateTime(value: unknown): number {
  if (!value) return 0;

  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : 0;
  }

  const parsed = new Date(value as string | number);
  const time = parsed.getTime();
  return Number.isFinite(time) ? time : 0;
}

export interface VehicleDayWisePricingDto {
 date: string; // "2025-12-26"
 dayLabel: string; // "Day 1 | 26 Dec 2025"
 route: string; // "Chennai Mahabalipuram"
  travelType?: 'Local' | 'Outstation' | 'Mixed';
  timeLimitId?: number;
  chargeableTimeLimitId?: number;
  kmsLimitId?: number;
  slabTitle?: string;
  chargeableSlabTitle?: string;
  originalSlabTitle?: string;
  slabUpgraded?: boolean;
  packageTitle?: string;
  slabHoursLimit?: number;
  slabKmLimit?: number;
  packageKmLimit?: number;
  pickupKms: number;
  pickupDurationMinutes?: number;
 travelKms: number; // Running KM per day
  travelDurationMinutes?: number;
 sightseeingKms: number; // Sightseeing KM per day
  sightseeingDurationMinutes?: number;
  dropDurationMinutes?: number;
  totalDurationMinutes?: number;
 totalKms: number; // Total KMS per day (pickup + travel + sightseeing + drop)
  rentalCharges: number;
  tollCharges: number;
  tollBreakupText?: string[];
  tollPlazaPreviews?: TollPlazaPreview[];
  parkingCharges: number;
  parkingBreakupText?: string[];
  driverCharges: number;
  permitCharges: number;
  extraHourCount: number;
  extraHourRate: number;
  extraHourCharges: number;
  extraKms: number;
  extraKmCharges: number;
  dropKms: number;
  totalCharges: number;
}

/**
 * THREE KMS COLUMNS EXPLANATION:
 *
 * col1Distance (Travel KM / Running KM):
 *   - Distance between city-to-city travel
 *   - Example: Chennai to Mahabalipuram = 55.60 KM
 *   - Source: total_running_km
 *
 * col2Distance (Sightseeing KM):
 *   - Local distance within a city for attractions/hotspots
 *   - Example: Local sightseeing in Mahabalipuram = 24.03 KM
 *   - Source: total_siteseeing_km
 *
 * col3Distance (Total KM):
 *   - Sum of Travel KM + Sightseeing KM
 *   - Example: 55.60 + 24.03 = 79.63 KM
 *   - Source: total_travelled_km
 *   - Used for: Extra KM charges, pricing calculations
 *
 * DAY-WISE KMS BREAKDOWN (in expanded row):
 *   - travelKms: total_running_km for that specific day
 *   - sightseeingKms: total_siteseeing_km for that specific day
 *   - totalKms: pickup + travel + sightseeing + drop for that specific day
 *   - Shows per-day breakdown, matching legacy PHP structure
 *
 * Example:
 *   Day 1: Travel 55.60 KM + Sightseeing 24.03 KM = Total 79.63 KM per day
 */
export interface ItineraryVehicleRowDto {
  vendorName: string | null;
  branchName: string | null;
  vehicleOrigin: string | null;
  totalQty: string;
  totalAmount: string;

 // IDs needed for vendor selection
  vehicleId?: number | null;
  vehicleIds?: number[];
  vehicleNumber?: string | null;
  vehicleNumbers?: string[];
  availableVehicleCount?: number;
  vehicleRegistrationNumber?: string | null;
  vehicleRegistrationStateCode?: string | null;
  vehicleRegistrationStateName?: string | null;
 vendorEligibleId?: number;
vendorId?: number;
vendorBranchId?: number;
vendorVehicleTypeId?: number;
vehicleTypeId?: number;
vehicleTypeName?: string;
isAssigned?: boolean;
  rateAvailable?: boolean;
  missingRateTypes?: Array<'Local' | 'Outstation'>;
  rateAvailabilityMessage?: string | null;
  selectedTimeLimitId?: number;
  availableSlabs?: Array<{
    timeLimitId: number;
    title: string;
    hoursLimit: number;
    kmLimit: number;
  }>;
  localTrip?: boolean;

 // Optional detailed charges can be filled from vendor-eligible table later
  rentalCharges?: number;
  tollCharges?: number;
  parkingCharges?: number;
  driverCharges?: number;
  permitCharges?: number;
  before6amDriver?: number;
  before6amVendor?: number;
  after8pmDriver?: number;
  after8pmVendor?: number;
  breakdown?: VehicleCostBreakdownItemDto[];

 // Day-wise pricing breakdown for expandable row
  dayWisePricing?: VehicleDayWisePricingDto[];

 // Summary totals for the PHP-style expanded panel
  totalDays?: number;
  totalCostOfVehicle?: number;
  totalPickupKm?: number;
  totalPickupDuration?: string;
  totalDropKm?: number;
  totalDropDuration?: string;
  totalUsedKm?: number;
  localUsedKm?: number;
  outstationUsedKm?: number;
  totalAllowedLocalKm?: number;
  totalAllowedOutstationKm?: number;
  totalAllowedKm?: number;
  localDaysCount?: number;
  outstationDaysCount?: number;
  outstationAllowedKmPerDay?: number;
  localAllowedKmBreakdown?: Array<{
    timeLimitId?: number;
    allowedKm: number;
    days: number;
    label?: string;
  }>;
  extraKms?: number;
  localExtraKms?: number;
  localExtraKmCharge?: number;
  outstationExtraKms?: number;
  outstationExtraKmCharge?: number;
  extraKmRate?: number;
  extraKmCharge?: number;
  extraHourCount?: number;
  extraHourRate?: number;
  extraHourCharge?: number;
  subtotal?: number;
  vehicleGstPercentage?: number;
  vehicleGstAmount?: number;
  vendorMarginPercentage?: number;
  vendorMarginAmount?: number;
  vendorMarginGstPercentage?: number;
  vendorMarginGstAmount?: number;
  grandTotal?: number;

 // Optional UI helper fields for the vehicle card
  dayLabel?: string;
  fromLabel?: string;
  toLabel?: string;
  packageLabel?: string;
  col1Distance?: string;
  col1Duration?: string;
  col2Distance?: string;
  col2Duration?: string;
  col3Distance?: string;
  col3Duration?: string;
  imageUrl?: string | null;
}

export interface CostBreakdownDto {
 // Hotel costs
  hotelPresentation?: {
    roomCount: number;
    roomPaxCount: number;
    roomRatePerNight: number;
    oneNightRoomCost: number;
    roomCost: number;
    roomCostPerPerson: number;
    breakfastCost: number;
    extraBedCount: number;
    extraBedCost: number;
    childWithBedCost: number;
    childWithoutBedCost: number;
    hotelMarginPercentage: number;
    hotelMarginCost: number;
    serviceTax: number;
    grandTotal: number;
  };
  totalRoomCost?: number;
  roomCostPerPerson?: number;
  hotelPaxCount?: number;
  totalAmenitiesCost?: number;
  extraBedCost?: number;
  childWithBedCost?: number;
  childWithoutBedCost?: number;
  hotelPricingSource?: 'selected_hotel_rate' | 'persisted_draft';
  selectedHotelRateTotal?: number;
  hotelRateBreakdown?: Array<{
    routeId: number;
    date?: string | null;
    provider: string;
    hotelCode: string;
    hotelName: string;
    rateOptionId?: string;
    optionKey?: string;
    bookingCode?: string;
    searchReference?: string;
    roomId?: string;
    rateId?: string;
    groupType?: number;
    roomType?: string;
    mealPlan?: string;
    checkInDate?: string;
    checkOutDate?: string;
    baseAmount: number;
    roomGstAmount: number;
    marginAmount: number;
    marginGstAmount: number;
    totalAmount: number;
    extraBedCount?: number;
    extraBedRate?: number;
    extraBedAmount?: number;
    childWithBedCount?: number;
    childWithBedRate?: number;
    childWithBedAmount?: number;
    childWithoutBedCount?: number;
    childWithoutBedRate?: number;
    childWithoutBedAmount?: number;
    extraChildCount?: number;
    extraChildRate?: number;
    extraChildAmount?: number;
    tboMapFallbackApplied?: boolean;
    tboMapFallbackDinnerRate?: number;
    tboMapFallbackDinnerTotal?: number;
  }>;
  hotelRoomBaseCost?: number;
  hotelRoomGstCost?: number;
  hotelMarginCost?: number;
  hotelMarginGstCost?: number;
  hotelMealPlanCost?: number;
  hotelMealPlanGstCost?: number;
  hotelMealPlanAllocatedCost?: number;
  tboMapFallbackDinnerRate?: number;
  /** TBO MAP dinner fallback only; already included in totalHotelAmount. */
  tboMapFallbackDinnerCost?: number;
  totalHotelAmount?: number;

 // Vehicle costs
  totalVehicleCost: number;
  totalVehicleAmount: number;
  totalVehicleQty?: number;

 // Activity/Guide costs
  totalGuideCost?: number;
  totalHotspotCost?: number;
  entryTicketBreakdown?: EntryTicketBreakdownDto[];
  totalActivityCost?: number;
  kmLimitWarning?: string;
  totalAllowedKm?: number;
  totalTravelledKm?: number;
  totalExtraKm?: number;
  totalAllowedLocalKm?: number;
  totalAllowedOutstationKm?: number;
  localUsedKm?: number;
  outstationUsedKm?: number;
  localExtraKms?: number;
  localExtraKmCharge?: number;
  outstationExtraKms?: number;
  outstationExtraKmCharge?: number;

 // Final calculations
  additionalMargin: number;
  totalAmount: number;
  couponDiscount: number;
  agentMargin: number;
  totalRoundOff: number;
  netPayable: number;
  companyName: string;
}

export type VehicleSelectionSourceDto =
  | "auto"
  | "manual";

export interface VehicleSelectionDto {
  vehicleTypeId: number;
  selectedVendorEligibleId: number | null;
  assignedVendorEligibleIds: number[];
  selectionSource: VehicleSelectionSourceDto;
}

// NOTE: Hotel fields removed hotels come from a separate endpoint now.
export interface ItineraryDetailsResponseDto {
  quoteRevision?: {
    historical: boolean;
    entries: Array<{ quoteId: string; number: number; reasons: string[]; changedAt: string; changedBy: string | null; overallCost: string | null; current: boolean }>;
  };
  quoteId: string;
  planId: number;
  selectedHotelGroupType?: number | null;
  agentSellingProfit?: number;

  // Continue Planning chain
  continuedFromPlanId?: number | null;
  continuedFromQuoteId?: string | null;
  continuationRootQuoteId?: string | null;

  routeFamilyBaseQuoteId?: string | null;
  routeVariantIndex?: number | null;
  routeOptions?: Array<{
    quoteId: string;
    label: string;
    planId: number;
    routeIndex: number;
  }>;
  siblingRoutes?: Array<{
    quoteId: string;
    label: string;
    planId: number;
    routeIndex: number;
  }>;
  suggestedRoutes?: Array<{
    quoteId: string;
    label: string;
    planId: number;
    routeIndex: number;
  }>;
  itineraryPreference?: number;
  itineraryType?: number;
  guideForItinerary?: number;
  preferred_hotel_category?: string | number[] | null;
  preferredHotelCategory?: string | number[] | null;
  hotel_facilities?: string[] | string | null;
  hotelFacilities?: string[] | string | null;
    isConfirmed?: boolean;

  confirmedVehiclePreviewRows?: Array<{
    vehicleTypeId: number;
    quantity: number;
    amount: number;
  }> | null;
 confirmed_itinerary_plan_ID?: number; // ID needed for /confirmed/:id endpoint
  special_instructions?: string | null;
  transport_trip_type?: TransportTripType;
  transport_local_package_hours?: number | null;
  transport_local_package_km?: number | null;
  specialInstructions?: string | null;
  special_instruction?: string | null;
  specialInstruction?: string | null;
  transport_early_arrival_option?: string | null;
  transport_early_arrival_hotel_name?: string | null;
transport_overnight_location_name?: string | null;
transport_early_arrival_location_name?: string | null;
  transport_early_arrival_rest_minutes?: number | null;
  earlyArrivalPreferenceMessage?: string | null;
  dateRange: string;
  dayCount: number;
  nightCount: number;
  roomCount: number;
  extraBed: number;
  childWithBed: number;
  childWithoutBed: number;
  adults: number;
  children: number;
  infants: number;
 overallCost: string;
meal_plan_code?: string | null;
mealPlanCode?: string | null;

// Guest food preference for frontend day-wise header
food_type?: string | null;
foodType?: string | null;
food_type_name?: string | null;
foodTypeName?: string | null;
guest_food_preference?: string | null;
guestFoodPreference?: string | null;
guest_food_preference_name?: string | null;
guestFoodPreferenceName?: string | null;

// DAY / ROUTE TIMELINE
days: {
  id: number;
  dayNumber: number;
  preferHouseboats?: boolean;
  vehicle_usage?: "ACTIVE" | "STANDBY";
  own_transport_confirmed?: boolean;
  hillStationLongJourney?: boolean;
  date: Date | string;
  locationId: number;
  departure: string;
  arrival: string;
  distance: string;
  intercityDistance: string;
  sightseeingDistance: string;
  /** Complete visible travel timeline; undefined for a legacy no-travel day. */
  timelineDistance?: string;
  startTime: string;
  endTime: string;
  viaRoutes: { id: number; name: string }[];
  viaSelectedHotspotIds?: number[];
  segments: any[];
}[]; // already shaped for FE (Start/Travel/Attraction/Return)

// VEHICLES
vehicles: ItineraryVehicleRowDto[];
vehicleSelections: VehicleSelectionDto[];
vehicleRateAvailability?: Array<{
    vehicleTypeId: number;
    vehicleTypeName: string;
    message: string;
  }>;

 // PACKAGE NOTES + COSTING
  packageIncludes: {
    description: string;
    houseBoatNote: string;
    rateNote: string;
    vehicleTermsCondition: string;
  };
  costBreakdown: CostBreakdownDto;
}

interface HotelCostOverride {
  source: 'selected_hotel_rate' | 'persisted_draft';
  rows: any[];
  breakdown?: CostBreakdownDto['hotelRateBreakdown'];
}

class HotelRateSnapshotMismatch extends BadRequestException {}

@Injectable()
export class ItineraryDetailsService {
  private readonly vehicleKmService = new ItineraryDetailsVehicleKmService();

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotelDetailsTboService: ItineraryHotelDetailsTboService,
    private readonly hotelAvailabilitySnapshotService: HotelAvailabilitySnapshotService,
    private readonly globalSettingsService: GlobalSettingsService,
  ) {}

  // Shared persistence for Agent-added profit. Requires the bundled SQL migration.
  async getAgentProfit(planId: number): Promise<{ profit: number; finalSellingPrice: number | null }> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      agent_profit: unknown;
      final_selling_price: unknown;
    }>>(
      'SELECT agent_profit, final_selling_price FROM dvi_itinerary_agent_pricing WHERE itinerary_plan_ID = ? LIMIT 1',
      planId,
    );
    const row = rows[0];
    return {
      profit: Number(row?.agent_profit ?? 0),
      finalSellingPrice: row?.final_selling_price == null ? null : Number(row.final_selling_price),
    };
  }

  async saveAgentProfit(planId: number, profit: number, finalSellingPrice: number) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO dvi_itinerary_agent_pricing
        (itinerary_plan_ID, agent_profit, final_selling_price)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         agent_profit = VALUES(agent_profit),
         final_selling_price = VALUES(final_selling_price)`,
      planId, profit, finalSellingPrice,
    );
    return { profit, finalSellingPrice };
  }

  private normalizeHotelSelectionEntries(
    selections: Record<string, any> | any[],
  ): any[] {
    return (Array.isArray(selections)
      ? selections
      : Object.entries(selections || {}).map(([routeId, selection]) => ({
          ...(selection || {}),
          routeId: Number((selection as any)?.routeId || routeId),
        })))
      .filter((selection: any) => selection && typeof selection === 'object');
  }

  private normalizeIdentity(value: unknown): string {
    return String(value ?? '').trim().toLowerCase();
  }

  private normalizeHotelName(value: unknown): string {
    return String(value ?? '')
      .replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  private async resolveOfflineRoomRatePerNight(
    selected: any,
    adults: number,
    roomCount: number,
  ): Promise<number> {
    if (String(selected?.provider || '').trim().toLowerCase() !== 'offline') return 0;
    const selectionKey = String(selected?.selectionKey || selected?.rateOptionId || '').trim();
    const keyParts = selectionKey.split(':');
    const hotelId = Number(
      selected?.canonicalHotelId || selected?.hotelId || selected?.hotel_id ||
      (keyParts[0] === 'offline' ? keyParts[1] : 0),
    );
    const roomId = Number(
      selected?.roomId || selected?.room_id ||
      (keyParts[0] === 'offline'
        ? (keyParts[4] === 'offline' ? keyParts[6] : keyParts[2])
        : 0),
    );
    const rateplanId = String(
      selected?.rateplanId || selected?.ratePlanId || selected?.rateplan_id ||
      (selected?.mealPlan ? `${String(selected.mealPlan).trim().toUpperCase()}_PLAN` : ''),
    ).trim();
    const date = String(selected?.routeDate || selected?.date || selected?.checkInDate || '').slice(0, 10);
    const occupancyModel = (this.prisma as any).dvi_hotel_occupancy_rate;
    if (!hotelId || !roomId || !rateplanId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !occupancyModel?.findMany) {
      return 0;
    }

    const rows = await occupancyModel.findMany({
      where: {
        hotel_id: hotelId,
        room_id: roomId,
        rateplan_id: rateplanId,
        start_date: { lte: toDatabaseBusinessDate(date) },
        end_date: { gte: toDatabaseBusinessDate(date) },
      },
      select: { occupancy_rates: true },
      orderBy: [{ start_date: 'desc' }, { received_at: 'desc' }],
    });
    const target = toDatabaseBusinessDate(date).getTime();
    const selectedRow = selectAdminMatchingOccupancyRow(rows, target);
    const rawRates = selectedRow?.occupancy_rates;
    let rates: Record<string, unknown> = {};
    try {
      rates = typeof rawRates === 'string' ? JSON.parse(rawRates) : (rawRates || {});
    } catch {
      return 0;
    }
    return selectOfflineRoomRate(rates, adults, roomCount);
  }

  private async resolveAxisRoomsRoomRatePerNight(
    selected: any,
    adults: number,
    roomCount: number,
  ): Promise<number> {
    if (String(selected?.provider || '').trim().toLowerCase() !== 'axisrooms') return 0;
    const reference = String(selected?.selectionKey || selected?.rateOptionId || selected?.bookingCode || '').trim();
    const match = reference.match(/(?:axisrooms:|AX-)([^:|-]+)[:|-]([^:|-]+)[:|-]([^:|-]+)/i);
    const hotelId = Number(selected?.canonicalHotelId || selected?.hotelId || selected?.hotel_id || match?.[1] || 0);
    const roomId = Number(selected?.roomId || selected?.room_id || match?.[2] || 0);
    const rateplanId = String(selected?.rateplanId || selected?.ratePlanId || selected?.rateplan_id || match?.[3] || '').trim();
    const date = String(selected?.routeDate || selected?.date || selected?.checkInDate || '').slice(0, 10);
    const occupancyModel = (this.prisma as any).dvi_hotel_occupancy_rate;
    if (!hotelId || !roomId || !rateplanId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !occupancyModel?.findMany) return 0;
    const rows = await occupancyModel.findMany({
      where: {
        hotel_id: hotelId,
        room_id: roomId,
        rateplan_id: rateplanId,
        start_date: { lte: toDatabaseBusinessDate(date) },
        end_date: { gte: toDatabaseBusinessDate(date) },
      },
      select: { occupancy_rates: true, received_at: true, start_date: true },
      orderBy: [{ received_at: 'desc' }, { start_date: 'desc' }],
    });
    const adultsPerRoom = Math.max(Math.ceil(Math.max(Number(adults || 0), 1) / Math.max(roomCount, 1)), 1);
    const occupancyKey = adultsPerRoom <= 1 ? 'SINGLE' : 'DOUBLE';
    for (const row of rows || []) {
      let rates: any;
      try { rates = typeof row.occupancy_rates === 'string' ? JSON.parse(row.occupancy_rates) : row.occupancy_rates || {}; } catch { continue; }
      const rate = Number(rates?.[occupancyKey]);
      if (Number.isFinite(rate) && rate > 0) return Number(rate.toFixed(2));
    }
    return 0;
  }

  private async buildSelectedHotelCostOverride(params: {
    planId: number;
    quoteId: string;
    selections: Record<string, any> | any[];
    groupType?: number;
  }): Promise<HotelCostOverride> {
    const selectedEntries = this.normalizeHotelSelectionEntries(params.selections)
      .filter((selection: any) => selection && !selection.__coveredByMultiNight);
    const snapshotRows = await this.hotelAvailabilitySnapshotService.getActiveRows(params.quoteId);
    if (!snapshotRows) {
      throw new HotelRateSnapshotMismatch({
        message: 'No persisted hotel availability snapshot exists. Reopen the itinerary to validate availability automatically.',
        code: 'HOTEL_AVAILABILITY_SNAPSHOT_MISSING',
      });
    }
    // A cached supplier hotel may contain several rate/meal-plan options in
    // `rateOptions`, while the parent row represents only the supplier's
    // default rate. Selection requests carry the nested rate identity (for
    // example MAP), so preview must compare against those concrete options.
    // Keep the parent row as well for legacy snapshots that do not have a
    // nested option list.
    const availableRows = snapshotRows.flatMap((row: any) => {
      const rateOptions = Array.isArray(row?.rateOptions) ? row.rateOptions : [];
      if (rateOptions.length === 0) return [row];

      return [row, ...rateOptions.map((option: any) => ({
        ...row,
        ...option,
        itineraryRouteId: row.itineraryRouteId ?? row.routeId,
        routeId: row.routeId ?? row.itineraryRouteId,
        date: option.date || option.checkInDate || row.date || row.checkInDate,
        checkInDate: option.checkInDate || row.checkInDate || row.date,
        checkOutDate: option.checkOutDate || row.checkOutDate,
        provider: option.provider || row.provider,
        hotelCode: row.hotelCode || row.providerHotelCode || option.hotelCode,
        hotelId: row.hotelId ?? option.hotelId,
        canonicalHotelId: row.canonicalHotelId ?? option.canonicalHotelId,
        hotelName: row.hotelName || option.hotelName,
        roomType: option.roomType || option.roomTypeName || row.roomType,
        mealPlan: option.mealPlan || option.mealPlanCode || option.ratePlanName || row.mealPlan,
        bookingCode: option.bookingCode || row.bookingCode,
        searchReference: option.searchReference || row.searchReference,
        rateOptionId: option.rateOptionId || option.rate_option_id || row.rateOptionId,
        optionKey: option.optionKey || option.option_key || row.optionKey,
        roomId: option.roomId || option.room_id || row.roomId,
        rateId: option.rateId || option.rate_id || option.rateOptionId || row.rateId,
        baseHotelCost: option.baseHotelCost ?? option.totalStayPrice ?? option.totalPrice ?? option.price ?? row.baseHotelCost,
        totalHotelCost: option.totalHotelCost ?? option.totalStayPrice ?? option.totalPrice ?? option.price ?? row.totalHotelCost,
        totalHotelTaxAmount: option.totalHotelTaxAmount ?? option.totalTax ?? row.totalHotelTaxAmount,
        hotelRoomGstAmount: option.hotelRoomGstAmount ?? row.hotelRoomGstAmount,
        hotelMealPlanCost: option.hotelMealPlanCost ?? row.hotelMealPlanCost,
        hotelMealPlanGstAmount: option.hotelMealPlanGstAmount ?? row.hotelMealPlanGstAmount,
      }))];
    });
    const selectedRows: any[] = [];
    const breakdown: NonNullable<CostBreakdownDto['hotelRateBreakdown']> = [];
    const usedRouteIds = new Set<number>();

    for (const selection of selectedEntries) {
      const routeIds = Array.isArray(selection.routeIds) && selection.routeIds.length > 0
        ? selection.routeIds.map(Number).filter((id: number) => Number.isFinite(id) && id > 0)
        : [Number(selection.routeId || 0)].filter((id: number) => Number.isFinite(id) && id > 0);
      if (routeIds.length === 0) continue;

      for (const routeId of routeIds) {
        if (usedRouteIds.has(routeId)) continue;

        const provider = this.normalizeIdentity(selection.provider || selection.hotel_provider);
        const selectionSnapshot = parseHotelSelectionSnapshot(selection) as any;
        const normalizeRateIdentity = (...values: unknown[]): string => {
          for (const value of values) {
            const normalized = this.normalizeIdentity(value);
            // Supplier hotel IDs are optional for TBO. A serialized zero is
            // not a usable property identity and must not block matching by
            // provider hotel code, booking code, or search reference.
            if (normalized && normalized !== '0' && normalized !== 'null' && normalized !== 'undefined') {
              return normalized;
            }
          }
          return '';
        };
        const hotelCode = normalizeRateIdentity(
          selection.hotelCode,
          selection.providerHotelCode,
          selection.provider_hotel_code,
          selection.hotel_code,
          selection.hotelId,
          selection.hotel_id,
        );
        const bookingCode = normalizeRateIdentity(
          selection.bookingCode,
          selection.booking_code,
          selection.searchReference,
          selection.search_reference,
        );
        const searchReference = normalizeRateIdentity(
          selection.searchReference,
          selection.search_reference,
          selection.bookingCode,
          selection.booking_code,
        );
        const roomId = normalizeRateIdentity(selection.roomId, selection.room_id);
        const rateOptionId = normalizeRateIdentity(
          selection.rateOptionId,
          selection.rate_option_id,
          selection.selectedRateOptionId,
          selection.selected_rate_option_id,
          selectionSnapshot?.rateOptionId,
          selectionSnapshot?.rate_option_id,
        );
        const rateId = normalizeRateIdentity(
          selection.rateId,
          selection.rate_id,
          selection.selectedRateId,
          selection.selected_rate_id,
          selectionSnapshot?.rateId,
          selectionSnapshot?.rate_id,
          rateOptionId,
        );
        const roomType = this.normalizeIdentity(selection.roomType || selection.room_type);
        const mealPlan = this.normalizeIdentity(selection.mealPlan || selection.meal_plan);
        const hotelName = this.normalizeHotelName(selection.hotelName || selection.hotel_name);
        const requestedOptionKey = normalizeRateIdentity(selection.optionKey, selection.option_key);
        // STAAH uses the rate-plan code (for example CP_PLAN) as the
        // bookingCode/searchReference sent by the confirmation form. The
        // persisted snapshot keeps the same value as rateOptionId, while its
        // supplier searchReference is date-specific. Treat the rate-plan
        // identity as rateOptionId/rateId, not as a supplier booking token.
        const isStaahRatePlanIdentity = provider === 'staah' && (
          (Boolean(rateOptionId) && [rateOptionId, rateId].includes(bookingCode)) ||
          // ConfirmQuotationDto historically received only CP_PLAN in both
          // bookingCode and searchReference. That value is STAAH's rate-plan
          // code, not a supplier booking token; the room/property/date fields
          // remain the identity in this legacy payload shape.
          (!rateOptionId && bookingCode === searchReference && /(?:^|[_-])PLAN$/i.test(bookingCode))
        );
        const effectiveBookingCode = isStaahRatePlanIdentity ? '' : bookingCode;
        const effectiveSearchReference = provider === 'staah' &&
          [rateOptionId, rateId].includes(searchReference)
          ? ''
          : searchReference;
        const requestedDate = String(
          selection.checkInDate || selection.check_in_date || selection.date || '',
        ).slice(0, 10);
        const hotelIdentityAliases = (value: unknown): string[] => {
          const normalized = this.normalizeIdentity(value);
          if (!normalized) return [];
          const aliases = new Set([normalized]);
          if (provider === 'axisrooms' || provider === 'ax') {
            const axisPropertyId = normalized.match(/^ax[_-]dvi[_-]hotel[_-](\d+)$/i)?.[1];
            if (axisPropertyId) aliases.add(axisPropertyId);
            if (/^\d+$/.test(normalized)) aliases.add(`ax_dvi_hotel_${normalized}`);
          }
          return Array.from(aliases);
        };
        const hotelIdentityMatches = (requested: string, candidateValues: unknown[]): boolean => {
          if (!requested) return true;
          const requestedAliases = new Set(hotelIdentityAliases(requested));
          return candidateValues
            .flatMap((value) => hotelIdentityAliases(value))
            .some((value) => requestedAliases.has(value));
        };
        const exactRouteCandidates = availableRows
          .filter((row: any) => Number(row.itineraryRouteId || 0) === routeId);
        const exactRouteAndDateCandidates = requestedDate
          ? exactRouteCandidates.filter((row: any) => {
              const rowDate = String(row.date || row.checkInDate || '').slice(0, 10);
              return !rowDate || rowDate === requestedDate;
            })
          : exactRouteCandidates;
        // A live search can rebuild route rows while preserving the same stay
        // dates. If the route id changed between the selection map and the
        // latest snapshot, use the date-scoped rows as a safe fallback; never
        // fall back to an unrestricted hotel list.
        const routeCandidates = exactRouteAndDateCandidates.length > 0
          ? exactRouteAndDateCandidates
          : requestedDate
            ? availableRows.filter((row: any) => String(row.date || row.checkInDate || '').slice(0, 10) === requestedDate)
            : [];
        const buildCandidates = (
          allowPerNightRateIdentityFallback = false,
          allowOptionKeyFallback = false,
        ) => routeCandidates
          // `groupType` is a package-level ownership hint, not a route-level
          // availability identity. A hotel selected from another package
          // must remain selectable in the active package even when its card
          // does not carry a complete rate identity. The matched row is still
          // written with the active target group below.
          .filter((row: any) => !provider || this.normalizeIdentity(row.provider) === provider)
          .filter((row: any) => {
            const rowOptionKey = this.normalizeIdentity(row.optionKey || this.hotelAvailabilitySnapshotService.optionKey(row));
            if (requestedOptionKey && !allowOptionKeyFallback && requestedOptionKey !== rowOptionKey) return false;
            const rowCodes = [
              row.hotelCode,
              row.providerHotelCode,
              row.provider_hotel_code,
              row.hotel_code,
              row.hotelId,
              row.hotel_id,
            ];
            if (hotelCode && !hotelIdentityMatches(hotelCode, rowCodes)) return false;
            const rowBookingCode = this.normalizeIdentity(row.bookingCode);
            const rowSearchReference = this.normalizeIdentity(row.searchReference);
            const rowRoomId = this.normalizeIdentity(row.roomId);
            const rowRateId = this.normalizeIdentity(row.rateId);
            const hasDifferentBookingIdentity = Boolean(
              (effectiveBookingCode && effectiveBookingCode !== rowBookingCode && effectiveBookingCode !== rowSearchReference) ||
              (effectiveSearchReference && effectiveSearchReference !== rowSearchReference && effectiveSearchReference !== rowBookingCode),
            );
            if (hasDifferentBookingIdentity && !allowPerNightRateIdentityFallback) return false;
            if (roomId && roomId !== rowRoomId) return false;
            if (rateId && rateId !== rowRateId) return false;
            if (hasDifferentBookingIdentity && allowPerNightRateIdentityFallback) {
              // A multi-night booking can have a different supplier booking
              // reference for each night. Keep the property/room identity,
              // but do not require night one’s rate reference on later rows.
              const rowRoomType = this.normalizeIdentity(row.roomType || row.room_type);
              const rowHotelName = this.normalizeHotelName(row.hotelName || row.hotel_name);
              if (roomType && rowRoomType && roomType !== rowRoomType) return false;
              if (!hotelCode && hotelName && rowHotelName && hotelName !== rowHotelName) return false;
            }
            return true;
          })
          .map((row: any) => {
            const rowBookingCode = this.normalizeIdentity(row.bookingCode);
            const rowSearchReference = this.normalizeIdentity(row.searchReference);
            const rowRoomId = this.normalizeIdentity(row.roomId);
            const rowRateId = this.normalizeIdentity(row.rateId);
            const rowRoomType = this.normalizeIdentity(row.roomType);
            const rowMealPlan = this.normalizeIdentity(row.mealPlan);
            let score = 0;
            if (effectiveBookingCode && effectiveBookingCode === rowBookingCode) score += 16;
            if (effectiveSearchReference && effectiveSearchReference === rowSearchReference) score += 16;
            if (roomId && roomId === rowRoomId) score += 8;
            if (rateId && rateId === rowRateId) score += 8;
            if (roomType && roomType === rowRoomType) score += 4;
            if (mealPlan && mealPlan === rowMealPlan) score += 2;
            return { row, score };
          })
          .sort((a: any, b: any) => b.score - a.score);

        let candidates = buildCandidates(false);
        if (candidates.length === 0 && routeIds.length > 1 && routeId !== routeIds[0]) {
          candidates = buildCandidates(true);
        }
        // optionKey is a derived display identity. Supplier booking/search
        // references are the authoritative rate identity and may differ in
        // casing or formatting after snapshot normalization. Permit that
        // derived key to fall back only after the route/property/rate fields
        // still match the current snapshot.
        if (candidates.length === 0) {
          candidates = buildCandidates(false, true);
        }
        // The supplier booking/search/rate option identity is authoritative.
        // A UI row can retain stale display metadata after a room or meal-plan
        // refresh (for example, MAP bookingCode with an older CP roomId). If
        // the exact supplier identity exists in the current snapshot, use that
        // row rather than rejecting the valid rate because of stale metadata.
        if (candidates.length === 0) {
          const authoritativeIds = [bookingCode, searchReference, rateOptionId]
            .filter(Boolean);
          if (authoritativeIds.length > 0) {
            candidates = routeCandidates
              .filter((row: any) => !provider || this.normalizeIdentity(row.provider) === provider)
              .filter((row: any) => {
                const rowCodes = [
                  row.hotelCode,
                  row.providerHotelCode,
                  row.provider_hotel_code,
                  row.hotel_code,
                  row.hotelId,
                  row.hotel_id,
                ];
                if (hotelCode && !hotelIdentityMatches(hotelCode, rowCodes)) return false;
                const rowIdentities = [
                  row.bookingCode,
                  row.searchReference,
                  row.rateOptionId,
                  row.rate_option_id,
                ].map((value) => this.normalizeIdentity(value));
                return authoritativeIds.some((identity) => rowIdentities.includes(identity));
              })
              .map((row: any) => ({ row, score: 1 }));
          }
        }
        // A card copied from another recommendation package can carry the
        // source package's stale supplier rate references. Once the exact
        // references fail, resolve the current snapshot by the stable
        // inventory identity (provider + property + room + meal plan). This
        // keeps cross-group selection valid while still avoiding a generic
        // property-only match.
        if (candidates.length === 0) {
          candidates = routeCandidates
            .filter((row: any) => !provider || this.normalizeIdentity(row.provider) === provider)
            .filter((row: any) => {
              const rowCodes = [
                row.hotelCode,
                row.providerHotelCode,
                row.provider_hotel_code,
                row.hotel_code,
                row.hotelId,
                row.hotel_id,
              ];
              if (hotelCode && !hotelIdentityMatches(hotelCode, rowCodes)) return false;
              const rowRoomType = this.normalizeIdentity(row.roomType || row.room_type);
              const rowMealPlan = this.normalizeIdentity(row.mealPlan || row.meal_plan || row.mealPlanCode);
              const rowHotelName = this.normalizeHotelName(row.hotelName || row.hotel_name);
              if (roomType && rowRoomType && roomType !== rowRoomType) return false;
              if (mealPlan && rowMealPlan && mealPlan !== rowMealPlan) return false;
              if (!hotelCode && hotelName && rowHotelName && hotelName !== rowHotelName) return false;
              return true;
            })
            .map((row: any) => {
              const rowRoomType = this.normalizeIdentity(row.roomType || row.room_type);
              const rowMealPlan = this.normalizeIdentity(row.mealPlan || row.meal_plan || row.mealPlanCode);
              let score = 0;
              if (roomType && roomType === rowRoomType) score += 4;
              if (mealPlan && mealPlan === rowMealPlan) score += 2;
              return { row, score };
            })
            .sort((a: any, b: any) => b.score - a.score);
        }

        const match = candidates[0]?.row;
        if (!match) {
          throw new HotelRateSnapshotMismatch({
            message: 'No current hotel availability for this stay',
            routeId,
            provider: selection.provider,
            hotelCode: selection.hotelCode,
          });
        }

        // For a manual VSR selection, the request contains the authoritative
        // rate returned by the supplier. The availability snapshot can still
        // contain the previous recommendation (or a payable amount copied
        // into its base field) until the next refresh. Prefer the submitted
        // VSR base/payable pair so the immediate response remains balanced:
        // base + margin = payable.
        const submittedBaseAmount = provider === 'tbo'
          ? Number(selection.basePricePerNight ?? selection.base_price_per_night ?? 0)
          : 0;
        const submittedPayableAmount = provider === 'tbo'
          ? Number(selection.pricePerNight ?? selection.price_per_night ?? 0)
          : 0;
        const baseAmount = roundCurrency(Number(
          submittedBaseAmount > 0
            ? submittedBaseAmount
            : match.basePricePerNight ??
              match.base_price_per_night ??
              match.baseHotelCost ??
              match.totalHotelCost ??
              0,
        ));
        const payableAmount = roundCurrency(Number(
          submittedPayableAmount > 0
            ? submittedPayableAmount
            : match.pricePerNight ??
              match.price_per_night ??
              match.totalPrice ??
              match.totalStayPrice ??
              match.totalHotelCost ??
              0,
        ));
        const marginAmount = roundCurrency(Number(
          match.hotelMarginAmount ??
          (payableAmount > 0 && baseAmount > 0
            ? payableAmount - baseAmount
            : (baseAmount * Number(match.hotelMarginPercentage || 0)) / 100),
        ));
        const roomGstAmount = roundCurrency(Number(match.hotelRoomGstAmount ?? 0));
        const marginGstAmount = roundCurrency(Number(match.hotelMarginGstAmount ?? 0));
        const mealPlanAmount = roundCurrency(Number(match.hotelMealPlanCost ?? 0));
        const mealPlanGstAmount = roundCurrency(Number(match.hotelMealPlanGstAmount ?? 0));
        const tboMapFallbackApplied = match.tboMapFallbackApplied === true;
        const tboMapFallbackDinnerTotal = tboMapFallbackApplied
          ? roundCurrency(Number(
              match.tboMapFallbackDinnerTotal ??
              match.totalHotelMealPlanCost ??
              match.hotelMealPlanCost ??
              0,
            ))
          : 0;
        const tboMapFallbackDinnerRate = tboMapFallbackApplied
          ? roundCurrency(Number(
              match.tboMapFallbackDinnerRate ??
              match.tboMapFallbackDinnerPerPerson ??
              0,
            ))
          : 0;
        const totalAmount = roundCurrency(
          payableAmount + Number(match.totalHotelTaxAmount || 0),
        );

        const targetGroupType = Number(selection.groupType || params.groupType || 0);
        selectedRows.push({
          itinerary_plan_id: params.planId,
          itinerary_route_id: routeId,
          group_type: targetGroupType,
          hotel_required: 1,
          deleted: 0,
          status: 1,
          total_hotel_cost: totalAmount,
          total_hotel_tax_amount: Number(match.totalHotelTaxAmount || 0),
          total_room_cost: baseAmount,
          total_room_gst_amount: roomGstAmount,
          hotel_margin_rate: marginAmount,
          hotel_margin_rate_tax_amt: marginGstAmount,
          total_hotel_meal_plan_cost: mealPlanAmount,
          total_hotel_meal_plan_cost_gst_amount: mealPlanGstAmount,
          hotel_dinner_cost: tboMapFallbackDinnerTotal,
          tboMapFallbackApplied,
          tboMapFallbackDinnerRate,
          tboMapFallbackDinnerTotal,
          total_extra_bed_cost: Number(match.extraBedAmount ?? match.extraBedCost ?? 0),
          total_extra_bed_cost_gst_amount: Number(match.extraBedGstAmount ?? 0),
          total_amenities_cost: 0,
          total_childwith_bed_cost: Number(match.childWithBedAmount ?? match.childWithBedCost ?? 0),
          total_childwithout_bed_cost: Number(match.childWithoutBedAmount ?? match.childWithoutBedCost ?? 0),
          early_checkin: match.earlyCheckIn ? 1 : 0,
          early_checkin_extra_payment_applicable: match.earlyCheckInExtraPaymentApplicable ? 1 : 0,
        });
        breakdown.push({
          routeId,
          date: match.date || null,
          provider: String(match.provider || selection.provider || '').trim().toLowerCase(),
          hotelCode: String(match.hotelCode || match.hotelId || selection.hotelCode || '').trim(),
          hotelName: String(match.hotelName || selection.hotelName || '').trim(),
          rateOptionId: String(match.rateOptionId || match.rate_option_id || selection.rateOptionId || '').trim() || undefined,
          optionKey: String(match.optionKey || match.option_key || selection.optionKey || '').trim() || undefined,
          bookingCode: String(match.bookingCode || selection.bookingCode || '').trim() || undefined,
          searchReference: String(match.searchReference || selection.searchReference || '').trim() || undefined,
          roomId: String(match.roomId || selection.roomId || '').trim() || undefined,
          rateId: String(match.rateId || selection.rateId || '').trim() || undefined,
          groupType: targetGroupType,
          roomType: String(match.roomType || selection.roomType || '').trim() || undefined,
          mealPlan: String(match.mealPlan || selection.mealPlan || '').trim() || undefined,
          checkInDate: String(match.checkInDate || match.date || selection.checkInDate || '').trim() || undefined,
          checkOutDate: String(match.checkOutDate || selection.checkOutDate || '').trim() || undefined,
          baseAmount,
          roomGstAmount,
          marginAmount,
          marginGstAmount,
          totalAmount,
          tboMapFallbackApplied,
          tboMapFallbackDinnerRate,
          tboMapFallbackDinnerTotal,
          extraBedCount: Number(match.extraBedCount ?? 0),
          extraBedRate: Number(match.extraBedRate ?? 0),
          extraBedAmount: Number(match.extraBedAmount ?? match.extraBedCost ?? 0),
          childWithBedCount: Number(match.childWithBedCount ?? 0),
          childWithBedRate: Number(match.childWithBedRate ?? 0),
          childWithBedAmount: Number(match.childWithBedAmount ?? match.childWithBedCost ?? 0),
          childWithoutBedCount: Number(match.childWithoutBedCount ?? 0),
          childWithoutBedRate: Number(match.childWithoutBedRate ?? 0),
          childWithoutBedAmount: Number(match.childWithoutBedAmount ?? match.childWithoutBedCost ?? 0),
          extraChildCount: Number(match.extraChildCount ?? 0),
          extraChildRate: Number(match.extraChildRate ?? 0),
          extraChildAmount: Number(match.extraChildAmount ?? match.extraChildCost ?? 0),
        });
        usedRouteIds.add(routeId);
      }
    }

    if (selectedRows.length === 0) {
      throw new BadRequestException('At least one current hotel rate must be selected before previewing pricing');
    }

    return {
      source: 'selected_hotel_rate',
      rows: selectedRows,
      breakdown,
    };
  }

 /** Calculate temporary totals from the backend-selected hotel-rate snapshot only. */
  async previewHotelSelectionCost(params: {
    planId: number;
    selections: Record<string, any> | any[];
    groupType?: number;
  }) {
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
      where: { itinerary_plan_ID: Number(params.planId), deleted: 0 },
      select: { itinerary_quote_ID: true },
    });

    if (!plan) throw new NotFoundException('Itinerary not found');

    const quoteId = String(plan.itinerary_quote_ID || '').trim();
    if (!quoteId) throw new NotFoundException('Itinerary quote not found');

    const override = await this.buildSelectedHotelCostOverride({
      planId: Number(params.planId),
      quoteId,
      selections: params.selections,
      groupType: params.groupType,
    });
    const itinerary = await this.getItineraryDetails(
      quoteId,
      params.groupType,
      undefined,
      override,
    );
    const projectedHotelAmount = Number(
      itinerary.costBreakdown.totalHotelAmount ?? itinerary.costBreakdown.totalRoomCost ?? 0,
    );

    return {
      temporary: true,
      pricingSource: override.source,
      projectedHotelAmount,
      selectedHotelBreakdown: override.breakdown,
      itinerary,
    };
  }

  /**
   * Build the details response from the just-persisted hotel selections.
   * The availability rows can still omit a newly restored Own Stay night.
   * The saved recommendation can be priced from the committed rows in that case.
   */
  async getItineraryDetailsForSelectedHotelRates(
    planId: number,
    quoteId: string,
    groupType: number,
    selections: Record<string, any> | any[],
  ): Promise<ItineraryDetailsResponseDto> {
    let override: HotelCostOverride;
    try {
      override = await this.buildSelectedHotelCostOverride({ planId, quoteId, selections, groupType });
    } catch (error) {
      if (!(error instanceof HotelRateSnapshotMismatch)) throw error;
      return this.getItineraryDetails(quoteId, groupType);
    }
    return this.getItineraryDetails(quoteId, groupType, undefined, override);
  }

  private parseRouteFamilyQuote(quoteId: string | undefined | null): {
    baseQuoteId: string;
    routeVariantIndex: number | null;
  } | null {
    const raw = String(quoteId || '').trim();
    if (!raw) return null;

    const match = raw.match(/^(.*)-R(\d+)$/i);
    if (!match) {
      return {
        baseQuoteId: raw,
        routeVariantIndex: null,
      };
    }

    const baseQuoteId = String(match[1] || '').trim();
    const routeVariantIndex = Number.parseInt(String(match[2] || ''), 10);

    if (!baseQuoteId || !Number.isFinite(routeVariantIndex) || routeVariantIndex <= 0) {
      return {
        baseQuoteId: raw,
        routeVariantIndex: null,
      };
    }

    return {
      baseQuoteId,
      routeVariantIndex,
    };
  }

  private async buildSiblingRouteOptions(quoteId: string): Promise<Array<{
    quoteId: string;
    label: string;
    planId: number;
    routeIndex: number;
  }>> {
    const parsed = this.parseRouteFamilyQuote(quoteId);
    const baseQuoteId = String(parsed?.baseQuoteId || '').trim();
    const currentRouteVariantIndex = Number(parsed?.routeVariantIndex || 0);
    if (!baseQuoteId || currentRouteVariantIndex <= 0) return [];

    const familyRows = await this.prisma.dvi_itinerary_plan_details.findMany({
      where: {
        deleted: 0,
        itinerary_quote_ID: { startsWith: `${baseQuoteId}-R` },
      },
      select: {
        itinerary_plan_ID: true,
        itinerary_quote_ID: true,
        createdon: true,
      },
      orderBy: [
        { createdon: 'asc' },
        { itinerary_plan_ID: 'asc' },
      ],
    });

    if (familyRows.length <= 1) {
      return [];
    }

    const rowsWithIndex = familyRows
      .map((row) => {
        const rowQuoteId = String(row.itinerary_quote_ID || '').trim();
        if (!rowQuoteId) return null;

        const rowParsed = this.parseRouteFamilyQuote(rowQuoteId);
        return {
          planId: Number(row.itinerary_plan_ID || 0),
          quoteId: rowQuoteId,
          routeIndex: rowParsed?.routeVariantIndex ?? 0,
          createdon: row.createdon ?? null,
        };
      })
      .filter((row): row is {
        planId: number;
        quoteId: string;
        routeIndex: number;
        createdon: Date | null;
      } => Boolean(row?.planId && row?.quoteId));

    const hasExplicitVariantIndexes = rowsWithIndex.some((row) => row.routeIndex > 0);
    const sortedRows = rowsWithIndex.sort((a, b) => {
      const aSortIndex = a.routeIndex > 0 ? a.routeIndex : Number.MAX_SAFE_INTEGER;
      const bSortIndex = b.routeIndex > 0 ? b.routeIndex : Number.MAX_SAFE_INTEGER;
      if (aSortIndex !== bSortIndex) return aSortIndex - bSortIndex;

      const aCreated = a.createdon ? new Date(a.createdon).getTime() : 0;
      const bCreated = b.createdon ? new Date(b.createdon).getTime() : 0;
      if (aCreated !== bCreated) return aCreated - bCreated;

      return a.planId - b.planId;
    });

    return sortedRows.map((row, index) => {
      const routeIndex = hasExplicitVariantIndexes
        ? (row.routeIndex > 0 ? row.routeIndex : index + 1)
        : index + 1;

      return {
        quoteId: row.quoteId,
        label: `Route ${routeIndex}`,
        planId: row.planId,
        routeIndex,
      };
    });
  }

  private logItineraryApiTiming(params: {
    api: 'itinerary_details' | 'itinerary_details_by_id';
    step: string;
    startedAt: number;
    stepStartedAt: number;
    planId?: number | null;
    quoteId?: string | null;
  }): number {
    const now = Date.now();
 console.log('[ITINERARY_API_TIMING]', {
      api: params.api,
      planId: params.planId ?? null,
      quoteId: params.quoteId ?? null,
      step: params.step,
      durationMs: now - params.stepStartedAt,
      totalElapsedMs: now - params.startedAt,
    });
    return now;
  }

 // TODO: remove after validation
  private logBookingRule(payload: Record<string, unknown>): void {
 console.log('[BOOKING_RULE]', payload);
  }

  private normalizePlaceLabel(value: any): string {
    return String(value ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private isGenericHotelLabel(value: any): boolean {
    const normalized = this.normalizePlaceLabel(value);
    return normalized === 'hotel' || normalized === 'check in hotel' || normalized === 'checkin hotel';
  }

  private isSamePlaceLike(a: any, b: any): boolean {
    const na = this.normalizePlaceLabel(a);
    const nb = this.normalizePlaceLabel(b);
    return !!na && !!nb && na === nb;
  }

 // ---------------------------------------------------------------------------
 // Low-level helpers
 // ---------------------------------------------------------------------------

private formatKm(value: number): string {
return `${value.toFixed(2)} KM`;
}

private parseFiniteNumber(value: unknown): number | null {
  const num = Number.parseFloat(String(value ?? '').trim());
  return Number.isFinite(num) ? num : null;
}

private parseStoredDistanceKm(value: unknown): number | null {
  const num = this.parseFiniteNumber(value);
  return num !== null && num >= 0 ? num : null;
}

private formatTravelDistance(distanceKm: number | null): string {
  return distanceKm !== null && Number.isFinite(distanceKm)
    ? `${distanceKm.toFixed(2)} KM`
    : '--';
}

private async getOsrmRouteDistanceKm(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): Promise<number | null> {
  if (
    !Number.isFinite(fromLat)
    || !Number.isFinite(fromLng)
    || !Number.isFinite(toLat)
    || !Number.isFinite(toLng)
  ) {
    return null;
  }

  try {
 const osrmBaseUrl = String(process.env.OSRM_BASE_URL || 'https://router.project-osrm.org/route/v1/driving').trim();
    const url = `${osrmBaseUrl}/${fromLng},${fromLat};${toLng},${toLat}?overview=false&alternatives=false&steps=false`;
    const response = await fetch(url, { method: 'GET' });
    if (!response.ok) return null;

    const body = await response.json();
    const route = Array.isArray(body?.routes) ? body.routes[0] : null;
    const meters = Number(route?.distance);
    if (!Number.isFinite(meters) || meters <= 0) return null;

    const km = meters / 1000;
    return Number.isFinite(km) && km > 0 ? km : null;
  } catch {
    return null;
  }
}

private isSuspiciousTravelDistance(params: {
  distanceKm: number | null;
  durationRaw?: Date | string | null;
  fromName?: string | null;
  toName?: string | null;
}): boolean {
  const { distanceKm, durationRaw, fromName, toName } = params;
  const samePlace = this.isSamePlaceLike(fromName, toName);
  if (samePlace) return false;
  if (distanceKm === null || !Number.isFinite(distanceKm) || distanceKm <= 0) return true;
  if (distanceKm <= 0.15) return true;

  const durationMin = this.durationToMinutes(durationRaw ?? null);
  if (durationMin !== null && durationMin >= 15 && distanceKm <= 0.5) {
    return true;
  }

  return false;
}

private async resolveTravelDistanceKm(params: {
  row: any;
  itemType: number;
  location: any;
  route: any;
  preferFromCoordinates?: boolean;
  preferredFromCoordinates?: { latitude: number; longitude: number } | null;
  preferToCoordinates?: boolean;
  preferredToCoordinates?: { latitude: number; longitude: number } | null;
  semanticFromHotspotId?: number | null;
  semanticToHotspotId?: number | null;
  fromName?: string | null;
  toName?: string | null;
  hotspotMap: Map<number, any>;
}): Promise<number | null> {
  const preferredFromLat = this.parseFiniteNumber(params.preferredFromCoordinates?.latitude);
  const preferredFromLng = this.parseFiniteNumber(params.preferredFromCoordinates?.longitude);
  const explicitPreferredToLat = this.parseFiniteNumber(params.preferredToCoordinates?.latitude);
  const explicitPreferredToLng = this.parseFiniteNumber(params.preferredToCoordinates?.longitude);
  const hasValidCoordinates = (latitude: number | null, longitude: number | null): boolean =>
    latitude !== null && longitude !== null &&
    latitude >= -90 && latitude <= 90 &&
    longitude >= -180 && longitude <= 180 &&
    !(latitude === 0 && longitude === 0);
  const preferredToHotspotId = Number(params.semanticToHotspotId || 0);
  const preferredToMaster = preferredToHotspotId > 0
    ? params.hotspotMap.get(preferredToHotspotId)
    : null;
  const preferredToLat = explicitPreferredToLat ?? this.parseFiniteNumber(preferredToMaster?.hotspot_latitude);
  const preferredToLng = explicitPreferredToLng ?? this.parseFiniteNumber(preferredToMaster?.hotspot_longitude);

  if (
    hasValidCoordinates(preferredFromLat, preferredFromLng)
    && hasValidCoordinates(preferredToLat, preferredToLng)
  ) {
    const osrmKm = await this.getOsrmRouteDistanceKm(
      preferredFromLat,
      preferredFromLng,
      preferredToLat,
      preferredToLng,
    );
    if (osrmKm !== null) return osrmKm;
    // This is a driving travel leg in the itinerary timeline. A straight-line
    // fallback would change the meaning of the displayed value, so omit this
    // leg's distance if OSRM cannot route between the selected endpoints.
    if (params.preferToCoordinates) return null;
    const straightLineKm = haversineKm(
      preferredFromLat,
      preferredFromLng,
      preferredToLat,
      preferredToLng,
    );
    if (straightLineKm !== null && Number.isFinite(straightLineKm)) return straightLineKm;
  }

  // When this leg is known to start at the selected hotel, never fall back to
  // a stored city-origin distance if the hotel's coordinates are unavailable.
  if (params.preferFromCoordinates) return null;

  // A return-to-hotel leg must use the selected hotel's actual coordinates.
  // Its stored distance can describe the route's city endpoint instead, so
  // return no distance when either endpoint cannot be resolved.
  if (params.preferToCoordinates) {
    const fromHotspotId = Number(params.semanticFromHotspotId || 0);
    const fromMaster = fromHotspotId > 0 ? params.hotspotMap.get(fromHotspotId) : null;
    const fromLat = this.parseFiniteNumber(fromMaster?.hotspot_latitude);
    const fromLng = this.parseFiniteNumber(fromMaster?.hotspot_longitude);
    const toLat = explicitPreferredToLat;
    const toLng = explicitPreferredToLng;
    if (!hasValidCoordinates(fromLat, fromLng) || !hasValidCoordinates(toLat, toLng)) return null;

    const osrmKm = await this.getOsrmRouteDistanceKm(fromLat, fromLng, toLat, toLng);
    if (osrmKm !== null) return osrmKm;
    return null;
  }
  const baseDistanceKm = this.parseStoredDistanceKm(params.row?.hotspot_travelling_distance);
  if (!this.isSuspiciousTravelDistance({
    distanceKm: baseDistanceKm,
    durationRaw: params.row?.hotspot_traveling_time ?? null,
    fromName: params.fromName,
    toName: params.toName,
  })) {
    return baseDistanceKm;
  }

  const toHotspotId = Number(params.semanticToHotspotId || 0);
  const fromHotspotId = Number(params.semanticFromHotspotId || 0);

    if (fromHotspotId > 0 && toHotspotId > 0 && fromHotspotId !== toHotspotId) {
      const fromMaster = params.hotspotMap.get(fromHotspotId);
      const toMaster = params.hotspotMap.get(toHotspotId);
      const fromLat = this.parseFiniteNumber(fromMaster?.hotspot_latitude);
      const fromLng = this.parseFiniteNumber(fromMaster?.hotspot_longitude);
      const toLat = this.parseFiniteNumber(toMaster?.hotspot_latitude);
      const toLng = this.parseFiniteNumber(toMaster?.hotspot_longitude);

      if (fromLat !== null && fromLng !== null && toLat !== null && toLng !== null) {
        const osrmKm = await this.getOsrmRouteDistanceKm(fromLat, fromLng, toLat, toLng);
        if (osrmKm !== null) return osrmKm;
        return haversineKm(Number(fromLat), Number(fromLng), Number(toLat), Number(toLng));
      }
    }

    if (toHotspotId > 0) {
    const toMaster = params.hotspotMap.get(toHotspotId);
      const toLat = this.parseFiniteNumber(toMaster?.hotspot_latitude);
      const toLng = this.parseFiniteNumber(toMaster?.hotspot_longitude);
      const sourceLat = this.parseFiniteNumber(params.location?.source_location_lattitude);
      const sourceLng = this.parseFiniteNumber(params.location?.source_location_longitude);

      if (sourceLat !== null && sourceLng !== null && toLat !== null && toLng !== null) {
        const osrmKm = await this.getOsrmRouteDistanceKm(sourceLat, sourceLng, toLat, toLng);
        if (osrmKm !== null) return osrmKm;
        return haversineKm(Number(sourceLat), Number(sourceLng), Number(toLat), Number(toLng));
      }
    }

  if (params.itemType === 2) {
    const storedRouteKm = this.parseStoredDistanceKm(params.location?.distance ?? params.route?.no_of_km);
    if (storedRouteKm !== null && storedRouteKm > 0) {
      return storedRouteKm;
    }
  }

  return baseDistanceKm;
}

private getFoodPreferenceLabel(value: unknown): string | null {
  const raw = String(value ?? '').trim();

  if (!raw || raw === '0' || raw.toLowerCase() === 'null') {
    return null;
  }

const foodTypeMap: Record<string, string> = {
  "1": "Vegetarian",
  "2": "Non Vegetarian",
  "3": "Jain",
  "4": "Vegan",
  "5": "Eggetarian",
  "6": "Both Veg and Non-Veg",
};

  return foodTypeMap[raw] || raw;
}

  private toBigIntOrZero(value?: number | string | bigint | null): bigint {
    if (typeof value === 'bigint') return value;
    if (value === null || value === undefined) return 0n;
    const n = Number(value);
    if (Number.isNaN(n)) return 0n;
    return BigInt(Math.trunc(n));
  }

  private parseDate(value?: string | Date | null): Date | null {
    if (!value) return null;
    if (value instanceof Date) return value;

    const str = String(value).trim();
    if (!str) return null;

 // "DD/MM/YYYY"
    if (str.includes('/') && !str.includes('T')) {
      const [dStr, mStr, yStr] = str.split('/');
      const d = parseInt(dStr ?? '0', 10);
      const m = parseInt(mStr ?? '0', 10);
      const y = parseInt(yStr ?? '0', 10);
      if (!d || !m || !y) return null;
      return new Date(y, m - 1, d, 0, 0, 0, 0);
    }

    const dt = new Date(str);
    return isNaN(dt.getTime()) ? null : dt;
  }

  private startOfDay(d: Date) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }

  private endOfDay(d: Date) {
    const x = new Date(d);
    x.setHours(23, 59, 59, 999);
    return x;
  }

  private toCsv(value: any): string {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) {
      return value
        .map((v) => String(v).trim())
        .filter(Boolean)
        .join(',');
    }

    const str = String(value).trim();
    if (!str) return '';

    if (str.startsWith('[') && str.endsWith(']')) {
      try {
        const parsed = JSON.parse(str);
        if (Array.isArray(parsed)) {
          return parsed
            .map((v) => String(v).trim())
            .filter(Boolean)
            .join(',');
        }
      } catch {
 // ignore
      }
    }

    return str;
  }

  private pad2(n: number) {
    return String(n).padStart(2, '0');
  }

 /**
   * YYYY-MM-DD from MySQL DATETIME without server timezone conversion.
   *
   * IMPORTANT:
   * - MySQL DATETIME is a wall-clock value.
   * - Prisma returns it as a JS Date like 2026-07-08T20:00:00.000Z.
   * - Do NOT use getFullYear/getMonth/getDate because that depends on server timezone.
   * - Use UTC getters so local and production both show the DB date consistently.
 */
  private formatDbDateOnly(value?: Date | string | null): string {
    if (!value) return '';

 // If DB/date value ever comes as string, preserve the YYYY-MM-DD part directly.
    if (typeof value === 'string') {
      const match = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (match) return `${match[1]}-${match[2]}-${match[3]}`;

      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) return '';

      return `${parsed.getUTCFullYear()}-${this.pad2(parsed.getUTCMonth() + 1)}-${this.pad2(
        parsed.getUTCDate(),
      )}`;
    }

    if (Number.isNaN(value.getTime())) return '';

    return `${value.getUTCFullYear()}-${this.pad2(value.getUTCMonth() + 1)}-${this.pad2(
      value.getUTCDate(),
    )}`;
  }

  private formatCreatedOn(d?: Date | string | null) {
    const dt = d instanceof Date ? d : d ? new Date(d) : null;
    if (!dt || isNaN(dt.getTime())) return '';
    const weekday = dt.toLocaleString('en-US', { weekday: 'short' });
    const month = dt.toLocaleString('en-US', { month: 'short' });
    return `${weekday}, ${month} ${this.pad2(dt.getDate())}, ${dt.getFullYear()}`;
  }

 /**
   * Extract TIME from DATETIME field and format as "hh:mm AM/PM".
   *
   * IMPORTANT:
   * - MySQL DATETIME stores wall-clock time without timezone (e.g., "2025-12-24 12:00:00").
   * - Prisma reads this as UTC, so "2025-12-24 12:00:00" becomes a JS Date with UTC time.
   * - We extract the time portion using UTC getters to get the original wall-clock time.
   * - This prevents timezone conversion (12:00 stays 12:00, not shifted to 17:30 IST).
 */
  private formatTripDateTime(d?: Date | string | null) {
    if (!d) return null;
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return null;

    let hh = dt.getUTCHours();
    const mm = this.pad2(dt.getUTCMinutes());

    const ampm = hh >= 12 ? 'PM' : 'AM';
    hh = hh % 12;
    if (hh === 0) hh = 12;

    return `${this.pad2(hh)}:${mm} ${ampm}`;
  }


 /**
   * FORMAT MySQL TIME (stored as IST wall-clock in DB) → "hh:mm AM/PM".
   *
   * IMPORTANT:
   * - MySQL TIME has no timezone.
   * - Prisma maps TIME to a JS Date (1970-01-01T12:00:00.000Z) in UTC.
   * - We must use UTC getters to read the time value without timezone conversion.
   * - Using local getters on an IST server would add +5:30 (12:00 → 17:30).
 */
  public formatTime(d?: Date | string | null): string | null {
    if (!d) return null;
    const dt = d instanceof Date ? d : new Date(d);
    if (isNaN(dt.getTime())) return null;

 let hh = dt.getUTCHours(); // Read UTC time value
    const mm = this.pad2(dt.getUTCMinutes());

    const ampm = hh >= 12 ? 'PM' : 'AM';
    hh = hh % 12;
    if (hh === 0) hh = 12;

    return `${this.pad2(hh)}:${mm} ${ampm}`;
  }

 /** Convert a TIME duration (stored as Date) to "X Hours" / "Y Min" */
  private formatDuration(d?: Date | string | null): string | null {
    if (!d) return null;
    let totalMinutes: number | null = null;

    if (d instanceof Date) {
      if (isNaN(d.getTime())) return null;
      totalMinutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    } else if (typeof d === 'string') {
      const raw = d.trim();
      const hhmmss = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);

      if (hhmmss) {
        totalMinutes = Number(hhmmss[1]) * 60 + Number(hhmmss[2]);
      } else {
        const dt = new Date(raw);
        if (!isNaN(dt.getTime())) {
          totalMinutes = dt.getUTCHours() * 60 + dt.getUTCMinutes();
        }
      }
    }

    if (totalMinutes === null) return null;
    if (totalMinutes <= 0) return null;

    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;

    if (h > 0 && m > 0) return `${h} Hours ${m} Min`;
    if (h > 0) return `${h} Hours`;
    return `${m} Min`;
  }

 /** Convert a TIME duration value to total minutes. */
  private durationToMinutes(d?: Date | string | null): number | null {
    if (!d) return null;

    if (d instanceof Date) {
      if (isNaN(d.getTime())) return null;
      const total = d.getUTCHours() * 60 + d.getUTCMinutes();
      return total > 0 ? total : null;
    }

    if (typeof d === 'string') {
      const raw = d.trim();
      const hhmmss = raw.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
      if (hhmmss) {
        const total = Number(hhmmss[1]) * 60 + Number(hhmmss[2]);
        return total > 0 ? total : null;
      }

      const dt = new Date(raw);
      if (!isNaN(dt.getTime())) {
        const total = dt.getUTCHours() * 60 + dt.getUTCMinutes();
        return total > 0 ? total : null;
      }
    }

    return null;
  }

 /** Convert time string "HH:MM AM/PM" to minutes since midnight */
  private timeToMinutes(timeStr: string | null): number {
    if (!timeStr) return 0;

    const match = timeStr.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!match) return 0;

    let hours = parseInt(match[1]);
    const minutes = parseInt(match[2]);
    const ampm = match[3].toUpperCase();

    if (ampm === 'PM' && hours !== 12) hours += 12;
    if (ampm === 'AM' && hours === 12) hours = 0;

    return hours * 60 + minutes;
  }

  private parseDisplayTimeMinutesStrict(timeStr: string | null): number | null {
    if (!timeStr) return null;
    const match = timeStr.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
    if (!match) return null;

    let hours = parseInt(match[1], 10);
    const minutes = parseInt(match[2], 10);
    const ampm = match[3].toUpperCase();

    if (ampm === 'PM' && hours !== 12) hours += 12;
    if (ampm === 'AM' && hours === 12) hours = 0;

    return hours * 60 + minutes;
  }

  private minutesToDisplayTime(minutes: number): string {
    const normalized = ((Math.round(minutes) % 1440) + 1440) % 1440;
    let hh = Math.floor(normalized / 60);
    const mm = normalized % 60;
    const ampm = hh >= 12 ? 'PM' : 'AM';
    hh = hh % 12;
    if (hh === 0) hh = 12;
    return `${this.pad2(hh)}:${this.pad2(mm)} ${ampm}`;
  }

  private orderedTimeRange(startTimeText: string | null, endTimeText: string | null): string | null {
    if (!startTimeText || !endTimeText) return null;

    const startMins = this.parseDisplayTimeMinutesStrict(startTimeText);
    const endMins = this.parseDisplayTimeMinutesStrict(endTimeText);

    if (startMins === null || endMins === null) {
      return `${startTimeText} - ${endTimeText}`;
    }

    if (startMins <= endMins) {
      return `${startTimeText} - ${endTimeText}`;
    }

    return `${endTimeText} - ${startTimeText}`;
  }

  private getTravelTimeRangeWithDuration(
    startTimeText: string | null,
    endTimeText: string | null,
    durationRaw?: Date | string | null,
  ): string | null {
    const normalized = this.orderedTimeRange(startTimeText, endTimeText);
    if (!startTimeText) {
      return normalized;
    }

    const durationMinutes = this.durationToMinutes(durationRaw ?? null);
    if (!durationMinutes || durationMinutes <= 0) {
      return normalized;
    }

    const startMinutes = this.parseDisplayTimeMinutesStrict(startTimeText);
    const endMinutes = endTimeText ? this.parseDisplayTimeMinutesStrict(endTimeText) : null;
    if (startMinutes === null) {
      return normalized;
    }

 // When DB stores equal/blank end time for travel rows, derive the end from duration.
    if (endMinutes === null || endMinutes === startMinutes) {
      const computedEnd = this.minutesToDisplayTime(startMinutes + durationMinutes);
      return this.orderedTimeRange(startTimeText, computedEnd);
    }

    return normalized;
  }

  private formatDurationFromDisplayRange(startTimeText: string | null, endTimeText: string | null): string | null {
    if (!startTimeText || !endTimeText) return null;

    const startMins = this.parseDisplayTimeMinutesStrict(startTimeText);
    const endMins = this.parseDisplayTimeMinutesStrict(endTimeText);
    if (startMins === null || endMins === null) return null;

    let delta = endMins - startMins;
    if (delta < 0) {
      delta += 1440;
    }
    if (delta <= 0) return null;

    const h = Math.floor(delta / 60);
    const m = delta % 60;
    if (h > 0 && m > 0) return `${h} Hours ${m} Min`;
    if (h > 0) return `${h} Hours`;
    return `${m} Min`;
  }

  private extractRangeFromSegment(seg: any): {
    field: 'timeRange' | 'visitTime';
    suffix: string;
    start: number;
    end: number;
  } | null {
    if (!seg) return null;

    const field: 'timeRange' | 'visitTime' | null =
      seg.type === 'attraction' ? 'visitTime' :
      (seg.type === 'start' || seg.type === 'travel' || seg.type === 'return' || seg.type === 'break') ? 'timeRange' :
      null;

    if (!field || typeof seg[field] !== 'string') return null;

    const raw = String(seg[field]);
    const suffixStart = raw.indexOf(' (');
    const core = (suffixStart >= 0 ? raw.slice(0, suffixStart) : raw).trim();
    const suffix = suffixStart >= 0 ? raw.slice(suffixStart) : '';
    const parts = core.split(' - ').map((p) => p.trim());
    if (parts.length !== 2) return null;

    const start = this.parseDisplayTimeMinutesStrict(parts[0]);
    const end = this.parseDisplayTimeMinutesStrict(parts[1]);
    if (start === null || end === null) return null;

    return { field, suffix, start, end };
  }

 private normalizeSegmentChronology(segments: any[]): void {
  let previousEnd: number | null = null;

  for (const seg of segments) {
 /**
     * Check-in rows have only `time`, not `timeRange` / `visitTime`.
     * Keep the old behavior for check-in, but do not let it affect attraction DB times.
 */
    if (seg?.type === 'checkin' && typeof seg.time === 'string') {
      const checkinTime = this.parseDisplayTimeMinutesStrict(String(seg.time).trim());

      if (checkinTime !== null) {
        const normalizedCheckinTime =
          previousEnd !== null && checkinTime < previousEnd
            ? previousEnd
            : checkinTime;

        seg.time = this.minutesToDisplayTime(normalizedCheckinTime);
        previousEnd = normalizedCheckinTime;
      }

      continue;
    }

    const parsed = this.extractRangeFromSegment(seg);
    if (!parsed) continue;

    let start = parsed.start;
    let end = parsed.end;

 /**
     * Do NOT swap start/end blindly.
     * If end < start, treat it as an overnight segment.
     * Example:
     * 11:30 PM - 12:35 AM
 */
    if (end < start) {
      end += 24 * 60;
    }

 /**
     * VERY IMPORTANT FIX:
     *
     * Attraction visitTime comes from:
     * dvi_itinerary_route_hotspot_details.hotspot_start_time
     * dvi_itinerary_route_hotspot_details.hotspot_end_time
     *
     * This is already the source of truth.
     *
     * Do NOT mutate attraction visitTime here.
     *
     * Earlier bug:
     * Mullakkal was correctly stored as 05:00 PM - 06:00 PM,
     * but normalizeSegmentChronology shifted it to 10:30 PM - 11:30 PM
     * because a previous travel/break segment ended later.
 */
    if (seg?.type === 'attraction') {
      previousEnd = end;
      continue;
    }

 /**
     * For break rows:
     * If a break overlaps a previous segment, adjust only the break start.
     * Do NOT preserve the original break duration and push the break forward,
     * because that can push later priority hotspots outside valid timing.
     *
     * Example:
     * Revi Museum ends at 02:13 PM.
     * Break row starts at 12:51 PM and ends at 05:00 PM.
     *
     * Correct normalized break:
     * 02:13 PM - 05:00 PM
     *
     * Wrong old behavior:
     * 02:13 PM - 06:22 PM
 */
    if (seg?.type === 'break') {
      // Lunch is a fixed persisted reservation, not a flexible waiting gap.
      if (seg.location === 'Lunch Break') {
        previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
        continue;
      }

      if (previousEnd !== null && start < previousEnd) {
        start = previousEnd;
      }

      if (end < start) {
        end = start;
      }

      seg[parsed.field] = `${this.minutesToDisplayTime(start)} - ${this.minutesToDisplayTime(end)}${parsed.suffix}`;
      previousEnd = end;
      continue;
    }

 /**
     * For travel/start/return rows:
     * Keep chronology normalization, because these rows are display helper rows.
     * If they overlap a previous segment, preserve their duration and move forward.
 */
    if (previousEnd !== null && start < previousEnd) {
      const duration = Math.max(0, end - start);
      start = previousEnd;
      end = start + duration;
    }

    seg[parsed.field] = `${this.minutesToDisplayTime(start)} - ${this.minutesToDisplayTime(end)}${parsed.suffix}`;
    previousEnd = end;
  }
}

  /** A final hotel transfer can be split into two persisted type-5 rows by lunch. */
  private resolveFinalTransferDisplayParts(
    rows: readonly any[],
    sourceName: string,
    destinationName: string,
  ): Map<number, 'before-lunch' | 'after-lunch' | 'direct'> {
    const parts = new Map<number, 'before-lunch' | 'after-lunch' | 'direct'>();
    if (!sourceName.trim() || !destinationName.trim() ||
        this.isGenericHotelLabel(sourceName) || this.isGenericHotelLabel(destinationName) ||
        this.isSamePlaceLike(sourceName, destinationName)) return parts;

    const type = (row: any) => Number(row?.item_type ?? 0);
    const start = (row: any) => this.formatTime(row?.hotspot_start_time ?? null);
    const end = (row: any) => this.formatTime(row?.hotspot_end_time ?? null);
    const sameTime = (a: string | null, b: string | null) => !!a && a === b;
    const sameOrder = (a: any, b: any) => Number(a?.hotspot_order) === Number(b?.hotspot_order);
    const validTransfer = (row: any) => {
      const km = this.parseStoredDistanceKm(row?.hotspot_travelling_distance);
      const id = Number(row?.route_hotspot_ID);
      const from = start(row);
      const to = end(row);
      return type(row) === 5 && Number(row?.is_conflict ?? 0) !== 1 &&
        Number.isSafeInteger(id) && id > 0 && km !== null && km > 0 &&
        !!from && !!to && this.timeToMinutes(from) < this.timeToMinutes(to);
    };
    const finalCheckin = (travel: any, checkin: any) => type(checkin) === 6 &&
      sameOrder(travel, checkin) && sameTime(end(travel), start(checkin));

    for (let i = 0; i + 3 < rows.length; i += 1) {
      const [before, lunch, after, checkin] = rows.slice(i, i + 4);
      if (i + 4 !== rows.length || !validTransfer(before) || !validTransfer(after) ||
          type(lunch) !== 3 || Number(lunch.allow_break_hours) !== 1 ||
          String(lunch.via_location_name ?? '').trim() !== 'Lunch Break' ||
          !sameOrder(before, after) || !sameTime(end(before), start(lunch)) ||
          !sameTime(end(lunch), start(after)) || !finalCheckin(after, checkin)) continue;
      parts.set(Number(before.route_hotspot_ID), 'before-lunch');
      parts.set(Number(after.route_hotspot_ID), 'after-lunch');
      return parts;
    }

    // A direct city-to-city transfer must not disappear just because both
    // accommodation labels are the generic string "Hotel".
    const movements = rows.filter(row => [2, 3, 5, 7].includes(type(row)) &&
      Number(row?.allow_break_hours ?? 0) !== 1);
    if (!rows.some(row => type(row) === 4) && movements.length === 1 &&
        validTransfer(movements[0]) && rows.length >= 2 &&
        rows[rows.length - 2] === movements[0] && finalCheckin(movements[0], rows[rows.length - 1])) {
      parts.set(Number(movements[0].route_hotspot_ID), 'direct');
    }
    return parts;
  }

  /** Recognise a persisted sightseeing journey split around lunch. */
  private resolveSightseeingLunchParts(rows: readonly any[]) {
    const parts = new Map<number, { side: 'before-lunch' | 'after-lunch'; venue?: string }>();
    const minutes = (value: any) => {
      const text = this.formatTime(value ?? null);
      return text ? this.timeToMinutes(text) : -1;
    };
    const travel = (row: any) => Number(row?.item_type) === 3 &&
      Number(row?.allow_break_hours ?? 0) === 0 && Number(row?.is_conflict ?? 0) !== 1 &&
      Number(row?.route_hotspot_ID) > 0 && (this.parseStoredDistanceKm(row?.hotspot_travelling_distance) ?? 0) > 0;
    const toHotspot = (row: any) => travel(row) && Number(row.allow_via_route ?? 0) === 0 && Number(row.hotspot_ID) > 0;
    const isBreak = (row: any) => Number(row?.item_type) === 3 && Number(row?.allow_break_hours) === 1;
    for (let i = 1; i + 1 < rows.length; i++) {
      const [preceding, lunch, after] = rows.slice(i - 1, i + 2);
      const lunchStart = minutes(lunch.hotspot_start_time);
      const lunchEnd = minutes(lunch.hotspot_end_time);
      if (!isBreak(lunch) || String(lunch.via_location_name ?? '').trim() !== LUNCH_LABEL ||
          !isFullLunch(lunchStart, lunchEnd) ||
          !toHotspot(after) || minutes(after.hotspot_start_time) !== lunchEnd || minutes(after.hotspot_end_time) <= lunchEnd ||
          !rows.slice(i + 2).some(visit => Number(visit?.item_type) === 4 &&
            Number(visit.hotspot_ID) === Number(after.hotspot_ID) &&
            minutes(visit.hotspot_start_time) >= minutes(after.hotspot_end_time))) continue;

      // Smart Add can arrive at a named lunch waypoint before the break starts.
      const arrival = isBreak(preceding) && !preceding.via_location_name &&
        minutes(preceding.hotspot_end_time) === lunchStart ? rows[i - 2] : preceding;
      const named = arrival && travel(arrival) && Number(arrival.allow_via_route) === 1 &&
        Number(arrival.hotspot_ID ?? 0) === 0 && savedLunchVenue(arrival.via_location_name);
      if (!named && (lunchStart !== LUNCH_START_SECONDS / 60 || lunchEnd !== LUNCH_END_SECONDS / 60)) continue;
      const before = named ? arrival : preceding;
      const arrivalTime = minutes(before.hotspot_end_time);
      const expectedArrival = named && arrival !== preceding ? minutes(preceding.hotspot_start_time) : lunchStart;
      const start = minutes(before.hotspot_start_time);
      if (start < 0 || start >= arrivalTime || arrivalTime !== expectedArrival || arrivalTime > lunchStart ||
          (!named && (!toHotspot(before) || Number(before.hotspot_ID) !== Number(after.hotspot_ID)))) continue;
      const venue = named ? named.name.replace(/^Lunch at /, '') : undefined;
      parts.set(Number(before.route_hotspot_ID), { side: 'before-lunch', venue });
      parts.set(Number(after.route_hotspot_ID), { side: 'after-lunch', venue });
    }
    return parts;
  }

  private normalizeConfirmedTravelLabelsFromSequence(
    segments: any[],
    fallbackHotelName?: string | null,
    fixedTransferLabels?: { has(row: object): boolean },
  ): any[] {
    const rows = Array.isArray(segments) ? segments : [];
    if (rows.length === 0) return rows;

    const cleanName = (value?: string | null): string => normalizeHotelDisplayName(value);
    const lower = (value?: string | null): string => cleanName(value).toLowerCase();
    const canonicalStopName = (value?: string | null): string => {
      const raw = cleanName(value);
      if (!raw) return '';
      return raw
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\s*\([^)]*\)\s*$/g, '')
        .trim();
    };

    const getAttractionName = (row: any): string => canonicalStopName(row?.name || row?.text);
    const getCheckinName = (row: any): string => cleanName(row?.hotelName) || cleanName(fallbackHotelName) || 'Hotel';
    const getTravelFrom = (row: any): string =>
      cleanName(row?.from)
      || cleanName(row?.fromName)
      || cleanName(row?.displayFromName);
    const getTravelTo = (row: any): string =>
      cleanName(row?.to)
      || cleanName(row?.toName)
      || cleanName(row?.displayToName);

    const isAttraction = (row: any): boolean => row?.type === 'attraction';
    const isTravel = (row: any): boolean => row?.type === 'travel';
    const isCheckin = (row: any): boolean => row?.type === 'checkin';

    const findPreviousVisibleStopName = (fromIndex: number): string => {
      for (let i = fromIndex - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (isAttraction(row)) {
          const name = getAttractionName(row);
          if (name) return name;
        }
        if (isCheckin(row)) {
          const name = getCheckinName(row);
          if (name) return name;
        }
      }
      return '';
    };

    const findNextSemanticStop = (fromIndex: number): { type: 'attraction' | 'checkin'; name: string } | null => {
      for (let i = fromIndex + 1; i < rows.length; i += 1) {
        const row = rows[i];
        if (isAttraction(row)) {
          const name = getAttractionName(row);
          if (name) return { type: 'attraction', name };
        }
        if (isCheckin(row)) {
          const name = getCheckinName(row);
          if (name) return { type: 'checkin', name };
        }
      }
      return null;
    };

    let previousStopName = '';

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];

      if (row?.hotelName) row.hotelName = cleanName(row.hotelName);
      if (row?.anchorFrom) row.anchorFrom = cleanName(row.anchorFrom);
      if (row?.anchorTo) row.anchorTo = cleanName(row.anchorTo);

      if (isAttraction(row)) {
        const attractionName = getAttractionName(row);
        if (attractionName) {
          previousStopName = attractionName;
        }
        continue;
      }

      if (isCheckin(row)) {
        const checkinName = getCheckinName(row);
        if (checkinName) {
          previousStopName = checkinName;
        }
        continue;
      }

      if (!isTravel(row)) continue;

      // A measured transfer interrupted by lunch has an intermediate stop,
      // not two arrivals at the hotel. Its persisted display endpoints are
      // already resolved below and must survive sequence normalization.
      if (fixedTransferLabels?.has(row)) {
        previousStopName = getTravelTo(row);
        continue;
      }

      const persistedFrom = getTravelFrom(row);
      const persistedTo = getTravelTo(row);

      if (!previousStopName) {
        previousStopName = persistedFrom || findPreviousVisibleStopName(index) || '';
      }

      const nextStop = findNextSemanticStop(index);
      const nextName = cleanName(nextStop?.name);

      let resolvedFrom = cleanName(previousStopName) || persistedFrom || 'Route Start';
      let resolvedTo = '';

      if (nextStop?.type === 'attraction' && nextName) {
        resolvedTo = nextName;
      } else if (nextStop?.type === 'checkin' && nextName) {
        resolvedTo = nextName;
      } else {
        resolvedTo = persistedTo || cleanName(fallbackHotelName) || 'Hotel';
      }

 // Guard: non-final travel should not keep destination as route/city/hotel label
 // when the immediate next visible stop is an attraction.
      if (
        nextStop?.type === 'attraction'
        && nextName
        && lower(resolvedTo) === lower(cleanName(fallbackHotelName) || '')
      ) {
        resolvedTo = nextName;
      }

 // First-leg guard: if the persisted origin is only the city label (for example "Munnar")
 // but the route hotel is more specific (for example "Munnar Queen"), prefer hotel label.
      if (
        nextStop?.type === 'attraction'
        && cleanName(fallbackHotelName)
        && resolvedFrom
        && lower(resolvedFrom) !== lower(cleanName(fallbackHotelName))
        && lower(cleanName(fallbackHotelName)).includes(lower(resolvedFrom))
      ) {
        resolvedFrom = cleanName(fallbackHotelName);
      }

      row.from = resolvedFrom;
      row.to = resolvedTo;
      row.fromName = resolvedFrom;
      row.toName = resolvedTo;
      row.displayFromName = resolvedFrom;
      row.displayToName = resolvedTo;
      row.text = `Travelling from ${resolvedFrom} to ${resolvedTo}`;

      previousStopName = resolvedTo;
    }

    return rows;
  }

 // ---------------------------------------------------------------------------
 // Itinerary DETAILS (parity-ish with PHP, WITHOUT hotels)
 // ---------------------------------------------------------------------------

 /**
   * Helper method to get planId from quoteId
 */
  async getPlanIdFromQuoteId(quoteId: string): Promise<number | null> {
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
      where: { itinerary_quote_ID: quoteId, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' },
      select: { itinerary_plan_ID: true },
    });
    return plan ? plan.itinerary_plan_ID : null;
  }

  async pricePendingRevision(tx: Prisma.TransactionClient, quote: string, groupType: number) {
    const transactionDetails = new ItineraryDetailsService(
      tx as PrismaService, this.hotelDetailsTboService, this.hotelAvailabilitySnapshotService, this.globalSettingsService,
    );
    return transactionDetails.getItineraryDetails(quote, groupType, undefined, undefined, true);
  }

  async getItineraryDetails(
    quoteId: string,
    groupType?: number,
    viewerRole?: unknown,
    hotelCostOverride?: HotelCostOverride,
    pendingRevision = false,
  ): Promise<ItineraryDetailsResponseDto> {
    const apiStartedAt = Date.now();
    let stepStartedAt = apiStartedAt;

 // ------------------------------ PLAN ------------------------------
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
      where: { itinerary_quote_ID: quoteId, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' },
      include: { quote_revision: true },
    });

 if (!plan) {
  throw new NotFoundException('Itinerary not found');
}

const planId = plan.itinerary_plan_ID;
 const revision = plan.quote_revision;
 const historical = Boolean(revision?.superseded_at);

const itineraryTextSettings = await this.globalSettingsService.getItineraryTextSettings();

const continuedFromPlanId =
  Number((plan as any).continued_from_plan_ID || 0);

const continuedFromPlan =
  continuedFromPlanId > 0
    ? await this.prisma.dvi_itinerary_plan_details.findFirst({
        where: {
          itinerary_plan_ID: continuedFromPlanId,
          deleted: 0,
        },
        select: {
          itinerary_quote_ID: true,
        },
      })
    : null;

const continuedFromQuoteId =
  String(
    continuedFromPlan?.itinerary_quote_ID || '',
  ).trim() || null;

const parsedRouteFamilyQuote = this.parseRouteFamilyQuote(
  plan.itinerary_quote_ID,
);

const siblingRouteOptions = await this.buildSiblingRouteOptions(
  String(plan.itinerary_quote_ID || ''),
);
    const itineraryPreference = Number((plan as any).itinerary_preference || 0);
    const isVehicleOnly = itineraryPreference === 2;
    const proofQuoteEnabled = false;

    const confirmedPlan = await this.prisma.dvi_confirmed_itinerary_plan_details.findFirst({
      where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
    });
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'plan_lookup',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

 // ------------------------- ROUTES + HOTSPOTS ----------------------
   const routes = await this.prisma.dvi_itinerary_route_details.findMany({
  where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
  orderBy: { itinerary_route_ID: 'asc' },
});

const vehicleKmByRouteId = await this.vehicleKmService.load(this.prisma, planId);
    const appliedDays = await loadAppliedItineraryDays(this.prisma, quoteId, planId, undefined, true);
    const manualRouteKm = new Map<number, { date: string; roadKm: number }>();
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'routes_lookup',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    const entryTicketCostRows = await this.prisma.dvi_itinerary_route_hotspot_entry_cost_details.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1 },
      select: {
        route_hotspot_id: true,
        traveller_type: true,
        entry_ticket_cost: true,
      },
      orderBy: { hotspot_cost_detail_id: 'asc' },
    });
    const entryTicketRowsByRouteHotspotId = new Map<number, Array<{
      traveller_type: number;
      entry_ticket_cost: number;
    }>>();
    for (const row of entryTicketCostRows) {
      const routeHotspotId = Number(row.route_hotspot_id || 0);
      if (!routeHotspotId) continue;
      const rows = entryTicketRowsByRouteHotspotId.get(routeHotspotId) || [];
      rows.push({
        traveller_type: Number(row.traveller_type || 0),
        entry_ticket_cost: Number(row.entry_ticket_cost || 0),
      });
      entryTicketRowsByRouteHotspotId.set(routeHotspotId, rows);
    }

    const allHotelRows = hotelCostOverride?.rows ?? await this.prisma.dvi_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1 },
    });
    const persistedHotelGroups = [...new Set(allHotelRows.map((row) => Number(row.group_type || 0)))]
      .filter((value) => value > 0)
      .sort((a, b) => a - b);
    const savedHotelGroupType = plan.selected_hotel_group_type;
    const selectedHotelGroupType = savedHotelGroupType && persistedHotelGroups.includes(savedHotelGroupType)
      ? savedHotelGroupType
      : null;
    const activeHotelGroupType = groupType ?? selectedHotelGroupType ?? persistedHotelGroups[0];

 // ------------------------- HOTELS FOR TIMELINE ----------------------
    let timelineHotelRows: any[] = [];

    if (confirmedPlan) {
 // If confirmed, fetch from confirmed hotels table
      const confirmedHotelWhere: any = { itinerary_plan_id: planId, deleted: 0 };

      timelineHotelRows = await this.prisma.dvi_confirmed_itinerary_plan_hotel_details.findMany({
        where: confirmedHotelWhere,
        select: {
          hotel_id: true,
          hotel_code: true,
          itinerary_route_id: true,
          group_type: true,
        }
      });

 console.log(`[Timeline Hotels] Fetched ${timelineHotelRows.length} hotels from CONFIRMED table`);
    } else {
 // If draft, fetch from draft hotels table
      const timelineHotelWhere: any = { itinerary_plan_id: planId, deleted: 0 };
      timelineHotelWhere.group_type = groupType ?? selectedHotelGroupType ?? 1;

      timelineHotelRows = await this.prisma.dvi_itinerary_plan_hotel_details.findMany({
        where: timelineHotelWhere,
        select: {
          hotel_id: true,
          hotel_code: true,
          itinerary_route_id: true,
          group_type: true,
        }
      });

 console.log(`[Timeline Hotels] Fetched ${timelineHotelRows.length} hotels from DRAFT table with group_type=${timelineHotelWhere.group_type}`);
    }

 // Build route -> hotel map
 // For TBO/ResAvenue hotels, we'll get names from the live search API later
    const routeHotelRowMap = new Map(
      timelineHotelRows.map((h) => [h.itinerary_route_id, h]),
    );

 // Try to get hotel names from dvi_hotel master (for local hotels)
    const hotelIds = Array.from(
      new Set(
        timelineHotelRows
          .map((h) => Number(h.hotel_id ?? 0))
          .filter((id) => id > 0),
      ),
    );
    const hotelMasters = hotelIds.length > 0
      ? await this.prisma.dvi_hotel.findMany({
          where: { hotel_id: { in: hotelIds } },
          select: {
            hotel_id: true,
            hotel_name: true,
            hotel_address: true,
            hotel_latitude: true,
            hotel_longitude: true,
          },
        })
      : [];

    const hotelMasterMap = new Map(hotelMasters.map(h => [h.hotel_id, h]));

 // For TBO hotels, also try to look up from tbo_hotel_booking_confirmation
    const tboConfirmationRows = await this.prisma.tbo_hotel_booking_confirmation.findMany({
      where: {
        itinerary_plan_ID: planId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        tbo_hotel_code: true,
      },
      distinct: ['itinerary_route_ID'],
    });

    const tboConfirmationMap = new Map(
      tboConfirmationRows.map((r: any) => [Number(r.itinerary_route_ID), r.tbo_hotel_code]),
    );

    const tboHotelCodes = Array.from(
      new Set(
        [
          ...timelineHotelRows.map((h: any) => String(h?.hotel_code ?? '').trim()),
          ...tboConfirmationRows.map((r: any) => String(r?.tbo_hotel_code ?? '').trim()),
        ].filter((code) => code.length > 0),
      ),
    );

    const tboHotelMasters = tboHotelCodes.length
      ? await this.prisma.tbo_hotel_master.findMany({
          where: { tbo_hotel_code: { in: tboHotelCodes } },
          select: {
            tbo_hotel_code: true,
            hotel_name: true,
            hotel_address: true,
            hotel_latitude: true,
            hotel_longitude: true,
          },
        })
      : [];

    const tboHotelMasterMap = new Map(
      tboHotelMasters.map((h) => [h.tbo_hotel_code, h]),
    );

    const liveRouteHotelFallbackMap = new Map<
      number,
      { hotel_name: string; hotel_address: string | null; hotel_code: string | null; price: number }
    >();

 // Build final map with hotel info
 // If hotel not in master, we'll fetch from TBO/ResAvenue search results
    const routeHotelMap = new Map();
    for (const [routeId, hotelRow] of routeHotelRowMap.entries()) {
      const hotelIdNum = Number((hotelRow as any)?.hotel_id ?? 0);
      const masterInfo = hotelMasterMap.get(hotelIdNum);

      let hotelCode = String((hotelRow as any)?.hotel_code ?? '').trim();
 // Fallback: check if there's a TBO confirmation for this route
      if (!hotelCode && tboConfirmationMap.has(routeId)) {
        hotelCode = String(tboConfirmationMap.get(routeId) ?? '').trim();
      }

      const liveFallback = liveRouteHotelFallbackMap.get(Number(routeId));
      if (!hotelCode && liveFallback?.hotel_code) {
        hotelCode = String(liveFallback.hotel_code).trim();
      }

      const tboInfo = hotelCode.length ? tboHotelMasterMap.get(hotelCode) : null;

      routeHotelMap.set(routeId, {
        hotel_id: hotelIdNum,
        hotel_name: liveFallback?.hotel_name ?? masterInfo?.hotel_name ?? tboInfo?.hotel_name ?? null,
        hotel_address: liveFallback?.hotel_address ?? masterInfo?.hotel_address ?? tboInfo?.hotel_address ?? null,
        hotel_code: hotelCode,
        hotel_latitude: masterInfo?.hotel_latitude ?? tboInfo?.hotel_latitude ?? null,
        hotel_longitude: masterInfo?.hotel_longitude ?? tboInfo?.hotel_longitude ?? null,
      });
    }

 // Some quotes have no persisted hotel rows in plan tables; use live fallback by route.
    for (const route of routes) {
      const routeIdNum = Number((route as any)?.itinerary_route_ID ?? 0);
      if (!routeIdNum || routeHotelMap.has(routeIdNum)) continue;

      const liveFallback = liveRouteHotelFallbackMap.get(routeIdNum);
      if (!liveFallback) continue;

      routeHotelMap.set(routeIdNum, {
        hotel_id: 0,
        hotel_name: liveFallback.hotel_name,
        hotel_address: liveFallback.hotel_address,
        hotel_code: liveFallback.hotel_code ?? '',
        hotel_latitude: null,
        hotel_longitude: null,
      });
    }

    if (isVehicleOnly) {
      for (const route of routes) {
        const routeIdNum = Number((route as any)?.itinerary_route_ID ?? 0);
        if (!routeIdNum) continue;
        const existing = routeHotelMap.get(routeIdNum) || {};
        routeHotelMap.set(routeIdNum, {
          ...existing,
          hotel_name: 'Hotel',
          hotel_address: null,
        });
      }
    }
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'hotel_details_lookup',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    const days: any[] = [];
    const entryTicketBreakdown: EntryTicketBreakdownDto[] = [];
    const timelineTravelData = new TimelineTravelDataService();
    const timelineRoutePolicy = new TimelineRoutePolicyService();

    for (let index = 0; index < routes.length; index++) {
      const route = routes[index];
      // Match the persisted draft timeline, not a temporary recommendation preview.
      // Keep confirmed and transport-only lookups on their existing preference path.
      const selectedRouteHotel = confirmedPlan || isVehicleOnly || route.prefer_houseboats === true
        ? null
        : await timelineTravelData.getHotelDetailsForRoute(
            this.prisma,
            planId,
            route.itinerary_route_ID,
            savedHotelGroupType ?? 1,
          );
      const isHouseboatDay = resolveHouseboatSightseeingDay(
        route.prefer_houseboats,
        selectedRouteHotel,
      );
      const finalTerminalDepartureText = getFinalTerminalDepartureText({
        routeIndex: index,
        routeCount: routes.length,
        destination: String(
          route.next_visiting_location ?? plan.departure_location ?? '',
        ).trim(),
        configuredText: itineraryTextSettings.returnLabel,
      });

 // from/to locations (dvi_stored_locations)
      const location =
        route.location_id && route.location_id !== BigInt(0)
          ? await this.prisma.dvi_stored_locations.findFirst({
              where: {
                location_ID: route.location_id,
                deleted: 0,
              },
            })
          : null;

      // Identify long hill-station journeys for the itinerary message.
      const baseRouteKm = Number(
        String(route.no_of_km ?? '').trim(),
      );

      const destinationKey = timelineRoutePolicy.canonicalCityKey(
        String(route.next_visiting_location || ''),
      );

      const storedDestinationMatches =
        !destinationKey ||
        [
          location?.destination_location,
          location?.destination_location_city,
        ].some(
          (name) =>
            timelineRoutePolicy.canonicalCityKey(
              String(name || ''),
            ) === destinationKey,
        );

      const destinationCityId =
        location &&
        Number(location.status) === 1 &&
        storedDestinationMatches
          ? Number(location.destination_city_id || 0)
          : 0;

      const hillStationCity =
        !isHouseboatDay &&
        (itineraryPreference === 2 || itineraryPreference === 3) &&
        destinationCityId > 0 &&
        Number.isFinite(baseRouteKm) &&
        baseRouteKm > 250
          ? await this.prisma.dvi_cities.findFirst({
              where: {
                id: destinationCityId,
                deleted: 0,
                is_hill_station: true,
              },
              select: {
                id: true,
              },
            })
          : null;

      const hillStationLongJourney = hillStationCity !== null;

 // route-hotspot rows
      const routeHotspots =
        await this.prisma.$queryRawUnsafe(`
          SELECT
            route_hotspot_ID,
            itinerary_plan_ID,
            itinerary_route_ID,
            item_type,
            hotspot_order,
            hotspot_ID,
            hotspot_adult_entry_cost,
            hotspot_child_entry_cost,
            hotspot_infant_entry_cost,
            hotspot_foreign_adult_entry_cost,
            hotspot_foreign_child_entry_cost,
            hotspot_foreign_infant_entry_cost,
            hotspot_amout,
            CAST(hotspot_traveling_time AS CHAR) as hotspot_traveling_time,
            CAST(itinerary_travel_type_buffer_time AS CHAR) as itinerary_travel_type_buffer_time,
            hotspot_travelling_distance,
            hotspot_start_time,
            hotspot_end_time,
            allow_break_hours,
            allow_via_route,
            via_location_name,
            hotspot_plan_own_way,
            selection_source,
            selection_evidence,
            is_conflict,
            conflict_reason,
            createdby,
            createdon,
            updatedon,
            status,
            deleted
          FROM dvi_itinerary_route_hotspot_details
          WHERE itinerary_plan_ID = ${planId}
            AND itinerary_route_ID = ${route.itinerary_route_ID}
            AND deleted = 0
            AND status = 1
          ORDER BY hotspot_order ASC
        `) as any[];

      const appliedDay = appliedDays.get(route.itinerary_route_ID);
      const approvedDay = matchingAppliedDay(appliedDay, route.itinerary_route_date?.toISOString().slice(0, 10), routeHotspots);
      if (approvedDay?.manualFit && route.vehicle_usage === 'ACTIVE') {
        manualRouteKm.set(route.itinerary_route_ID, approvedDay);
      }

 // Build response segments in actual chronological order.
 // hotspot_order is a persistence grouping key, not a reliable presentation order,
 // because travel rows are often stored after their attraction rows.
      routeHotspots.sort((a: any, b: any) => {
        const aStart = this.formatTime((a as any).hotspot_start_time ?? null);
        const bStart = this.formatTime((b as any).hotspot_start_time ?? null);
        const aStartMins = aStart ? this.timeToMinutes(aStart) : Number.MAX_SAFE_INTEGER;
        const bStartMins = bStart ? this.timeToMinutes(bStart) : Number.MAX_SAFE_INTEGER;
        if (aStartMins !== bStartMins) return aStartMins - bStartMins;

        const aEnd = this.formatTime((a as any).hotspot_end_time ?? null);
        const bEnd = this.formatTime((b as any).hotspot_end_time ?? null);
        const aEndMins = aEnd ? this.timeToMinutes(aEnd) : Number.MAX_SAFE_INTEGER;
        const bEndMins = bEnd ? this.timeToMinutes(bEnd) : Number.MAX_SAFE_INTEGER;
        if (aEndMins !== bEndMins) return aEndMins - bEndMins;

        const itemDiff = Number(a.item_type ?? 0) - Number(b.item_type ?? 0);
        if (itemDiff !== 0) return itemDiff;

        return Number(a.hotspot_order ?? 0) - Number(b.hotspot_order ?? 0);
      });

      const hotspotIds = Array.from(
        new Set(
          routeHotspots
            .map((h) => h.hotspot_ID)
            .filter((id) => typeof id === 'number' && id > 0),
        ),
      );

      const hotspotMasters = hotspotIds.length
        ? await this.prisma.dvi_hotspot_place.findMany({
            where: {
              hotspot_ID: { in: hotspotIds },
              deleted: 0,
            },
          })
        : [];

      const displayName = await learnVenueNames(this.prisma, hotspotIds);
      const hotspotMap = new Map(hotspotMasters.map((h) => [h.hotspot_ID, h]));
      const normalizeLookupName = (value?: string | null): string =>
        String(value ?? '')
          .replace(/&amp;/gi, '&')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/\s*\([^)]*\)\s*$/g, '')
          .trim()
          .toLowerCase();
      const hotspotNameToIdMap = new Map<string, number>();
      for (const hotspot of hotspotMasters) {
        const name = normalizeLookupName((hotspot as any)?.hotspot_name);
        if (name && !hotspotNameToIdMap.has(name)) {
          hotspotNameToIdMap.set(name, Number((hotspot as any)?.hotspot_ID || 0));
        }
      }

 // Fetch hotspot timing data for opening hours
      const hotspotTimings = hotspotIds.length
        ? await this.prisma.dvi_hotspot_timing.findMany({
            where: {
              hotspot_ID: { in: hotspotIds },
              deleted: 0,
              status: 1,
            },
          })
        : [];

      const hotspotTimingMap = new Map<number, any[]>();
      for (const t of hotspotTimings) {
        if (!hotspotTimingMap.has(t.hotspot_ID)) {
          hotspotTimingMap.set(t.hotspot_ID, []);
        }
        hotspotTimingMap.get(t.hotspot_ID)!.push(t);
      }

 // Bulk fetch hotspot gallery images
      const hotspotGalleryRows = hotspotIds.length
        ? await this.prisma.dvi_hotspot_gallery_details.findMany({
            where: { hotspot_ID: { in: hotspotIds }, deleted: 0 },
            orderBy: { hotspot_gallery_details_id: 'asc' },
            select: { hotspot_ID: true, hotspot_gallery_name: true },
          })
        : [];
      const hotspotGalleryMap = new Map<number, string[]>();
      for (const g of hotspotGalleryRows) {
        const name = (g.hotspot_gallery_name ?? '').toString().trim();
        if (!name) continue;
        const urls = hotspotGalleryMap.get(g.hotspot_ID) ?? [];
        urls.push(`/uploads/hotspot_gallery/${name}`);
        hotspotGalleryMap.set(g.hotspot_ID, urls);
      }

      const segments: any[] = [];
      const fixedTransferLabels = new WeakSet<object>();
      const transferSourceName = String(location?.source_location ?? route.location_name ?? plan.arrival_location ?? '').trim();
      const transferDestinationName = String(location?.destination_location ?? route.next_visiting_location ?? plan.departure_location ?? '').trim();
      const finalTransferParts = this.resolveFinalTransferDisplayParts(
        routeHotspots, transferSourceName, transferDestinationName,
      );
      const sightseeingLunchParts = this.resolveSightseeingLunchParts(routeHotspots);
      let travelAnchorIndex = 0;

 // Push CTA immediately before the upcoming travel segment so it renders:
 // Attraction CTA Travel Attraction CTA Travel
    const pushHotspotAnchorPlaceholder = (payload: {
  from: string;
  to: string;
  timeRange: string | null;
}) => {
  if (isHouseboatDay) {
    return;
  }

  segments.push({
          type: 'hotspot' as const,
          text: 'Click to Add Hotspot',
          locationId: route.location_id ? Number(route.location_id) : null,
          anchorType: 'after_travel' as const,
          anchorIndex: travelAnchorIndex,
          anchorFrom: payload.from,
          anchorTo: payload.to,
          anchorTimeRange: payload.timeRange,
        });
        travelAnchorIndex += 1;
      };

      let previousStopName =
        location?.source_location ??
        route.location_name ??
        plan.arrival_location ??
        "";

 // If starting from "Hotel", use the hotel name from the previous day's stay
      if (previousStopName === "Hotel" && index > 0) {
        const prevHotelInfo = routeHotelMap.get(
          routes[index - 1].itinerary_route_ID,
        );
        if (prevHotelInfo?.hotel_name) {
          previousStopName = prevHotelInfo.hotel_name;
        }
      }

      let totalDistanceKm = 0;
      let seenAttraction = false;
      let emittedTravelBeforeFirstAttraction = false;

 // FIX #3: Track hotel arrival time for checkin anchoring
      let hotelArrivalTime: string | null = null;
      let emittedTerminalSegment = false;
      const suppressedLastRouteOrders = new Set<number>();
      const routeEndMins = this.timeToMinutes(this.formatTime(route.route_end_time as any) ?? '00:00 AM');

      const normalizeName = (value?: string | null) =>
        (value ?? '').trim().toLowerCase();

      const isForcedManualConflictAttractionRow = (row: any): boolean => {
        if (Number((row as any)?.item_type ?? 0) !== 4) return false;
        const isConflict = Number((row as any)?.is_conflict ?? (row as any)?.isConflict ?? 0) === 1;
        if (!isConflict) return false;
        const reason = String((row as any)?.conflict_reason ?? (row as any)?.conflictReason ?? '');
        return /forced manual insertion after user confirmation/i.test(reason);
      };

      const pendingForcedManualConflictRows = (routeHotspots || [])
        .filter((row: any) => isForcedManualConflictAttractionRow(row))
        .filter((row: any) => Number((row as any)?.hotspot_ID ?? 0) > 0);
      const insertedForcedManualConflictHotspotIds = new Set<number>();

      const getRouteHotelName = () => {
        const hotelInfo = routeHotelMap.get(route.itinerary_route_ID);
        return hotelInfo?.hotel_name ?? 'Hotel';
      };

      const findNextSemanticDestinationName = (
        rows: any[],
        currentIndex: number,
      ): string | null => {
        for (let nextIndex = currentIndex + 1; nextIndex < rows.length; nextIndex++) {
          const nextRow = rows[nextIndex];
          const nextItemType = Number((nextRow as any).item_type ?? 0);

          if (nextItemType === 4) {
            if (isForcedManualConflictAttractionRow(nextRow)) {
              continue;
            }
            const nextMaster = nextRow.hotspot_ID
              ? hotspotMap.get(nextRow.hotspot_ID as number) || null
              : null;
            const nextHotspotName = nextMaster?.hotspot_name?.trim();
            if (nextHotspotName) {
              return nextHotspotName;
            }
            continue;
          }

          if (nextItemType === 5 || nextItemType === 6) {
 // Skip hotel-related rows; continue looking for next activity destination
            continue;
          }

          if (nextItemType === 2 || nextItemType === 7) {
            const nextLocationName =
              route.next_visiting_location ??
              location?.destination_location ??
              plan.departure_location ??
              null;
            if (!nextLocationName) {
              continue;
            }
            return nextLocationName === 'Hotel'
              ? getRouteHotelName()
              : nextLocationName;
          }

          if (nextItemType === 3) {
            if (Number((nextRow as any).allow_break_hours ?? 0) === 1) {
              continue;
            }

            const nextViaLocationName = (nextRow as any).via_location_name?.trim();
            if (
              Number((nextRow as any).allow_via_route ?? 0) === 1 &&
              nextViaLocationName
            ) {
              return nextViaLocationName;
            }

            if (Number((nextRow as any).hotspot_ID ?? 0) === 0) {
              const nextLocationName =
                route.next_visiting_location ??
                location?.destination_location ??
                plan.departure_location ??
                null;
              if (!nextLocationName) {
                continue;
              }
              return nextLocationName === 'Hotel'
                ? getRouteHotelName()
                : nextLocationName;
            }
          }
        }

        return null;
      };

      const inferHotspotIdFromLabel = (label?: string | null): number | null => {
        const normalized = normalizeLookupName(label);
        if (!normalized) return null;
        const exact = hotspotNameToIdMap.get(normalized);
        if (exact && exact > 0) return exact;
        for (const [name, id] of hotspotNameToIdMap.entries()) {
          if (name.includes(normalized) || normalized.includes(name)) {
            return id > 0 ? id : null;
          }
        }
        return null;
      };

 // Find item_type 1 (START/BREAK) to get actual start time
      const startHotspot = routeHotspots.find(
        (rh) =>
          Number((rh as any).item_type ?? 0) === 1 &&
          Number((rh as any).allow_break_hours ?? 0) !== 1,
      );

 // ====== SEMANTIC RECONSTRUCTION ALGORITHM ======
 // Reconstruct true origin/destination for each travel row by analyzing:
 // 1. The hotspot_ID in the travel row (destination)
 // 2. The sequence of visits and their times
 // 3. Looking back for the actual "from" location
 //
 // Key insight: item_type=3 rows appear in DB after their corresponding
 // item_type=4 attractions (due to hotspot_order sorting), but chronologically
 // they represent TRAVEL TO those attractions. The "from" is the previous
 // different location we visited.

      const buildTravelSegmentSemantics = (): Map<number, {
        from: string;
        to: string;
        fromHotspotId: number | null;
        toHotspotId: number | null;
      }> => {
        const travelSemantics = new Map<number, {
          from: string;
          to: string;
          fromHotspotId: number | null;
          toHotspotId: number | null;
        }>();

 // First pass: collect all attractions and their visit order
        const visitSequence: Array<{hotspotId: number; hotspotName: string}> = [];
        let routeStartLoc =
          location?.source_location ??
          route.location_name ??
          plan.arrival_location ??
          '';

 // If this day starts from "Hotel" (previous-night stay), resolve the
 // actual hotel name so the first travel segment reads
 // "From PLA Residency, Thanjavur" instead of the bare city name.
        if (index > 0) {
          const prevRouteHotelInfo = routeHotelMap.get(
            routes[index - 1].itinerary_route_ID,
          );
          if (prevRouteHotelInfo?.hotel_name) {
            routeStartLoc = prevRouteHotelInfo.hotel_name;
          }
        }

 // Track the last unique location we're at
        let lastUniqueLocation = routeStartLoc;

        const getHotelCheckinTimeMinutes = (row: any): number | null => {
          const start = this.formatTime((row as any)?.hotspot_start_time ?? null);
          const end = this.formatTime((row as any)?.hotspot_end_time ?? null);
          const checkInTime = end || start;
          return checkInTime ? this.timeToMinutes(checkInTime) : null;
        };

        const hasPriorHotelCheckinBeforeTravel = (travelRow: any): boolean => {
          const travelStart = this.formatTime((travelRow as any)?.hotspot_start_time ?? null);
          if (!travelStart) return false;
          const travelStartMins = this.timeToMinutes(travelStart);

          return routeHotspots.some((candidate) => {
            const candidateType = Number((candidate as any).item_type ?? 0);
            if (candidateType !== 6) return false;
            const checkInMins = getHotelCheckinTimeMinutes(candidate);
            return checkInMins !== null && checkInMins <= travelStartMins;
          });
        };

 // Build visit sequence by collecting all attractions
        for (const row of routeHotspots) {
          const itemType = Number((row as any).item_type ?? 0);
          const hotspotId = Number(row.hotspot_ID ?? 0);

          if (itemType === 4 && hotspotId > 0) {
            if (isForcedManualConflictAttractionRow(row)) {
              continue;
            }
            const master = hotspotMap.get(hotspotId);
            if (master?.hotspot_name?.trim()) {
              visitSequence.push({hotspotId, hotspotName: master.hotspot_name});
              lastUniqueLocation = master.hotspot_name;
            }
          }
        }

 // Second pass: determine origin for each travel row
        for (const row of routeHotspots) {
          const itemType = Number((row as any).item_type ?? 0);
          const hotspotId = Number(row.hotspot_ID ?? 0);

          if (itemType === 3 && hotspotId > 0) {
 // This is a travel row - determine its origin and destination
            const destMaster = hotspotMap.get(hotspotId);
            const destination = destMaster?.hotspot_name ?? lastUniqueLocation;

 // Find the origin by looking at what comes before this destination in visit sequence
 let origin = routeStartLoc; // Safe fallback

 // Find this hotspotId in the visit sequence
            const destIndex = visitSequence.findIndex(v => v.hotspotId === hotspotId);

            if (destIndex > 0) {
 // There's a previous visit - that's where we came from
              origin = visitSequence[destIndex - 1].hotspotName;
            } else if (destIndex === 0 && visitSequence.length > 0) {
 // First destination: in hotel-first flows, first sightseeing starts from hotel.
              origin = hasPriorHotelCheckinBeforeTravel(row)
                ? getRouteHotelName()
                : routeStartLoc;
            } else {
 // Destination not found in visits (shouldn't happen, but safe)
              origin = routeStartLoc;
            }

            travelSemantics.set(row.route_hotspot_ID, {
              from: origin,
              to: destination,
              fromHotspotId: destIndex > 0 ? visitSequence[destIndex - 1].hotspotId : null,
              toHotspotId: hotspotId > 0 ? hotspotId : null,
            });
          }
        }

        return travelSemantics;
      };

 // Build the semantic map once, before main loop
      const travelSegmentSemantics = buildTravelSegmentSemantics();

 // Only add START segment if item_type 1 exists (match PHP behavior)
 // Exception: suppress START on late-arrival Day 1 that has no attractions
      const hasAttractions = routeHotspots.some(
        (rh) => Number((rh as any).item_type ?? 0) === 4,
      );
      const destinationLocationName = String(
        location?.destination_location ??
        route.next_visiting_location ??
        plan.departure_location ??
        '',
      ).trim();
      const isTerminalDepartureDay =
        /(airport|air\s*port|railway|rail\s*way|station|bus\s*stand|bus\s*station|terminal|terminus|junction|stn)\b/i
          .test(destinationLocationName);
      const isLateArrivalDay1 = index === 0 && (() => {
        const planStartTime = (plan as any).trip_start_date_and_time;
        if (planStartTime instanceof Date) {
          const h = planStartTime.getUTCHours();
          return h >= 17 || h === 0;
        }
 // Fallback to route start time for this route
        const routeStart = typeof route.route_start_time === 'string'
          ? route.route_start_time
          : route.route_start_time && typeof route.route_start_time === 'object'
          ? `${String((route.route_start_time as any).getUTCHours()).padStart(2, '0')}:00`
          : null;
        if (routeStart) {
          const h = parseInt(routeStart.split(':')[0], 10);
          return h >= 17 || h === 0;
        }
        return false;
      })();

      if (!(isLateArrivalDay1 && !hasAttractions) && !shouldOmitSyntheticDepartureStart({
        routeIndex: index, routeCount: routes.length, rows: routeHotspots,
      })) {
        let startTimeRange: string | null = null;

        if (startHotspot) {
          startTimeRange = `${this.formatTime((startHotspot as any).hotspot_start_time ?? null)} - ${this.formatTime((startHotspot as any).hotspot_end_time ?? null)}`;
        } else {
          const routeStartText = this.formatTime(route.route_start_time as any);
          const firstTimelineStartText = this.formatTime((routeHotspots[0] as any)?.hotspot_start_time ?? null);

          if (routeStartText && isTerminalDepartureDay && !hasAttractions) {
 // Transfer-only departure days should show the exact transfer start,
 // not a borrowed start from stale or unrelated timeline rows.
            startTimeRange = routeStartText;
          } else if (routeStartText && firstTimelineStartText) {
            const orderedStartRange = this.orderedTimeRange(routeStartText, firstTimelineStartText);
            startTimeRange = orderedStartRange ?? `${routeStartText} - ${firstTimelineStartText}`;
          } else if (routeStartText) {
            const routeStartMins = this.timeToMinutes(routeStartText);
            const fallbackEndText = this.minutesToDisplayTime(routeStartMins + 60);
            startTimeRange = `${routeStartText} - ${fallbackEndText}`;
          }
        }

        if (startTimeRange) {
          segments.push({
            type: 'start' as const,
            title:
              index === 0
                ? itineraryTextSettings.firstDayStartLabel || 'Start your Journey'
                : itineraryTextSettings.otherDayStartLabel || 'Start Your Day',
            timeRange: startTimeRange,
          });
        }
      }

      for (const rh of routeHotspots) {
 // NEW FILTER: Skip hotel rows marked as appearing before route start
 // These are previous-day checkout rows incorrectly attached to current day
        const isConflictMarked = (rh as any).is_conflict === 1 || (rh as any).isConflict === true;
        const conflictReason = String((rh as any).conflict_reason || (rh as any).conflictReason || '');

        if (isConflictMarked && conflictReason.includes('HOTEL_ROW_BEFORE_ROUTE_START')) {
 // Log the suppression for proof
          if (proofQuoteEnabled) {
 console.log('[HotelDayBoundaryAPI][PROOF] Suppressing hotel row before route start', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              itemType: (rh as any).item_type,
              itemTypeName: (rh as any).item_type === 5 ? 'TRAVEL_TO_HOTEL' : ((rh as any).item_type === 6 ? 'CHECKIN' : 'OTHER'),
              startTime: this.formatTime((rh as any).hotspot_start_time ?? null),
              endTime: this.formatTime((rh as any).hotspot_end_time ?? null),
              conflictReason,
              action: 'SKIPPED_FROM_RESPONSE',
            });
          }
 continue; // Skip this row, don't add segment to response
        }

        const master = rh.hotspot_ID
          ? hotspotMap.get(rh.hotspot_ID as number) || null
          : null;

        const itemType = Number((rh as any).item_type ?? 0);

        let distanceNum = this.parseStoredDistanceKm((rh as any).hotspot_travelling_distance) ?? 0;
        let travelDistance = this.formatTravelDistance(distanceNum);

        const startTimeText = this.formatTime(
          (rh as any).hotspot_start_time ?? null,
        );
        const endTimeText = this.formatTime(
          (rh as any).hotspot_end_time ?? null,
        );
        const travelDuration = approvedDay && [3, 5, 7].includes(itemType) && Number(rh.allow_break_hours) !== 1 &&
          startTimeText && endTimeText ? TimeConverter.secondsToDate(60 * (this.timeToMinutes(endTimeText) - this.timeToMinutes(startTimeText))) :
          (rh as any).hotspot_traveling_time ?? null;

 // ---------------- ITEM TYPE HANDLING (match PHP) ----------------
        if (itemType === 1) {
          const allowBreakHours = Number((rh as any).allow_break_hours ?? 0);

          if (allowBreakHours === 1) {
            // Hotel-first rest rows use item_type=1 with allow_break_hours=1.
            // They must be emitted as a real break; otherwise this row is
            // mistaken for the generic journey-start marker and the UI shows
            // the rest interval as a vehicle segment.
            const breakLocation =
              String((rh as any).via_location_name || '').trim() ||
              getRouteHotelName() ||
              'Hotel';
            segments.push({
              type: 'break' as const,
              location: breakLocation,
              duration: this.formatDuration(travelDuration),
              timeRange: this.orderedTimeRange(startTimeText, endTimeText),
            });
            previousStopName = breakLocation;
            continue;
          }

 // PHP doesn't actually show a separate row here; we already pushed
 // the generic "Start your Journey" above, so just update previousStop.
          const newPreviousStopName =
            location?.source_location ??
            route.location_name ??
            plan.arrival_location ??
            '';

 // [PROOF] Log START processing
          if (proofQuoteEnabled) {
 console.log('[ItemType1Start][PROOF]', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              hotspotOrder: (rh as any).hotspot_order,
              sourceLocation: location?.source_location ?? 'N/A',
              routeLocationName: route.location_name ?? 'N/A',
              planArrivalLocation: plan.arrival_location ?? 'N/A',
              derivedStartLocation: newPreviousStopName,
              timeRange: `${startTimeText} - ${endTimeText}`,
              previousStopNameBefore: previousStopName,
            });
          }

          previousStopName = newPreviousStopName;
          continue;
        }

        if (itemType === 2) {
 // TRAVEL row (from source to next location)
          let toName =
            route.next_visiting_location ??
            location?.destination_location ??
            plan.departure_location ??
            "";

          if (toName === "Hotel") {
            const hotelInfo = routeHotelMap.get(route.itinerary_route_ID);
            if (hotelInfo?.hotel_name) {
              toName = hotelInfo.hotel_name;
            }
          }

 // Skip travel segment if from and to locations are the same
          if (previousStopName.trim() === toName.trim()) {
 // Still update previousStopName to maintain consistency
            previousStopName = toName;
            continue;
          }

          const resolvedDistanceKm = await this.resolveTravelDistanceKm({
            row: rh,
            itemType,
            location,
            route,
            fromName: previousStopName,
            toName,
            hotspotMap,
          });
          distanceNum = resolvedDistanceKm ?? 0;
          travelDistance = this.formatTravelDistance(resolvedDistanceKm);

          if (Number.isFinite(distanceNum) && distanceNum > 0) {
            totalDistanceKm += distanceNum;
          }

          const travelRange = this.getTravelTimeRangeWithDuration(startTimeText, endTimeText, travelDuration);

          pushHotspotAnchorPlaceholder({
            from: previousStopName,
            to: toName,
            timeRange: travelRange,
          });
          segments.push({
            type: "travel" as const,
            from: previousStopName,
            to: toName,
            timeRange: travelRange,
            distance: travelDistance,
            duration: this.formatDuration(travelDuration),
            note: "This may vary due to traffic conditions",
          });

          if (!seenAttraction) {
            emittedTravelBeforeFirstAttraction = true;
          }

          previousStopName = toName;
          continue;
        }

        if (itemType === 3) {
 // Item type 3 can be: break hours, via route, or lunch break
          const allowBreakHours = (rh as any).allow_break_hours ?? 0;
          const allowViaRoute = (rh as any).allow_via_route ?? 0;
          const viaLocationName = (rh as any).via_location_name?.trim();

 // [PROOF] Log item_type=3 entry state
          if (proofQuoteEnabled) {
 console.log('[ItemType3Entry][PROOF]', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              hotspotOrder: (rh as any).hotspot_order,
              hotspotId: rh.hotspot_ID,
              hotspotName: master?.hotspot_name ?? 'N/A',
              allowBreakHours,
              allowViaRoute,
              viaLocationName,
              previousStopNameBeforeProcessing: previousStopName,
              rowTimeStart: startTimeText,
              rowTimeEnd: endTimeText,
              rowDistance: travelDistance,
              rowDuration: (rh as any).hotspot_traveling_time,
            });
          }

          const sightseeingLunchPart = sightseeingLunchParts.get(Number(rh.route_hotspot_ID));
          const target = master?.hotspot_name?.trim();
          if (sightseeingLunchPart && (target || (sightseeingLunchPart.side === 'before-lunch' && sightseeingLunchPart.venue))) {
            const semantic = travelSegmentSemantics.get(rh.route_hotspot_ID);
            const lunchStop = sightseeingLunchPart.venue ?? `Lunch stop (en route to ${target})`;
            const from = sightseeingLunchPart.side === 'after-lunch' ? lunchStop :
              ((sightseeingLunchPart.venue ? previousStopName : semantic?.from) || previousStopName || transferSourceName);
            const to = sightseeingLunchPart.side === 'before-lunch' ? lunchStop : target!;
            const travelSegment = {
              type: 'travel' as const, from, to, fromName: from, toName: to,
              displayFromName: from, displayToName: to,
              text: `Travelling from ${from} to ${to}`,
              timeRange: this.orderedTimeRange(startTimeText, endTimeText),
              distance: travelDistance, duration: this.formatDuration(travelDuration),
              note: sightseeingLunchPart.venue ? 'This may vary due to traffic conditions' :
                'Split distance is a planning estimate; actual route may vary',
              isConflict: false, conflictReason: null,
            };
            // Never remeasure either part as the full source-to-hotspot leg.
            totalDistanceKm += distanceNum;
            fixedTransferLabels.add(travelSegment);
            segments.push(travelSegment);
            if (!seenAttraction) emittedTravelBeforeFirstAttraction = true;
            previousStopName = to;
            continue;
          }
          if (allowBreakHours === 1) {
 // BREAK HOURS (Lunch break, waiting time, etc.)
            const toName = master?.hotspot_name ?? viaLocationName ?? previousStopName;
            const breakRange = this.orderedTimeRange(startTimeText, endTimeText);

            // A persisted lunch break is not an opening-hours waiting gap.
            if (viaLocationName === 'Lunch Break') {
              segments.push({
                type: 'break' as const,
                location: 'Lunch Break',
                duration: this.formatDuration(travelDuration),
                timeRange: breakRange,
              });
              continue;
            }

 // If the guest is already travelling from the selected hotel to this hotspot,
 // leave the hotel late enough to arrive when the hotspot opens. Do not expose
 // an avoidable waiting block in the API timeline.
            const precedingTravelIndex = (() => {
              for (let segmentIndex = segments.length - 1; segmentIndex >= 0; segmentIndex -= 1) {
                if (segments[segmentIndex]?.type === 'travel') return segmentIndex;
                if (segments[segmentIndex]?.type !== 'hotspot') break;
              }
              return -1;
            })();
            const precedingTravel = precedingTravelIndex >= 0
              ? segments[precedingTravelIndex]
              : null;
            const routeHotelName = getRouteHotelName();
            const normalizeTimelineName = (value?: string | null) =>
              String(value ?? '').trim().toLowerCase();
            const isTravelFromRouteHotel = Boolean(
              precedingTravel?.type === 'travel' &&
              normalizeTimelineName(precedingTravel.from) === normalizeTimelineName(routeHotelName) &&
              normalizeTimelineName(precedingTravel.to) === normalizeTimelineName(toName),
            );

            if (!approvedDay && isTravelFromRouteHotel && breakRange) {
              const travelRange = String(precedingTravel.timeRange || '').split(' - ');
              const travelStart = travelRange[0]?.trim() || null;
              const travelEnd = travelRange[1]?.trim() || null;
              const travelStartMinutes = this.parseDisplayTimeMinutesStrict(travelStart);
              const travelEndMinutes = this.parseDisplayTimeMinutesStrict(travelEnd);
              const breakStartMinutes = this.parseDisplayTimeMinutesStrict(startTimeText);
              const breakEndMinutes = this.parseDisplayTimeMinutesStrict(endTimeText);

              const shifted = hotelDriveAfterWait(travelStartMinutes, travelEndMinutes, breakStartMinutes, breakEndMinutes);
              if (shifted) {
                const shiftedTravelRange = `${this.minutesToDisplayTime(shifted.start)} - ${this.minutesToDisplayTime(shifted.end)}`;
                precedingTravel.timeRange = shiftedTravelRange;

                for (let segmentIndex = precedingTravelIndex - 1; segmentIndex >= 0; segmentIndex -= 1) {
                  if (segments[segmentIndex]?.type === 'hotspot') {
                    segments[segmentIndex].anchorTimeRange = shiftedTravelRange;
                    break;
                  }
                  if (segments[segmentIndex]?.type !== 'hotspot') break;
                }

                continue;
              }
            }

            segments.push({
              type: 'break' as const,
              location: toName,
              duration: this.formatDuration(travelDuration),
              timeRange: breakRange,
            });
          } else if (allowViaRoute === 1 && viaLocationName) {
 // VIA ROUTE (Travel via a location)
            const toName = viaLocationName;
            const resolvedDistanceKm = await this.resolveTravelDistanceKm({
              row: rh,
              itemType,
              location,
              route,
              fromName: previousStopName,
              toName,
              hotspotMap,
            });
            distanceNum = resolvedDistanceKm ?? 0;
            travelDistance = this.formatTravelDistance(resolvedDistanceKm);
            const travelRange = this.getTravelTimeRangeWithDuration(startTimeText, endTimeText, travelDuration);

            if (Number.isFinite(distanceNum) && distanceNum > 0) {
              totalDistanceKm += distanceNum;
            }

            pushHotspotAnchorPlaceholder({
              from: previousStopName,
              to: toName,
              timeRange: travelRange,
            });
            segments.push({
              type: 'travel' as const,
              from: previousStopName,
              to: toName,
              timeRange: travelRange,
              distance: travelDistance,
              duration: this.formatDuration(travelDuration),
              note: 'This may vary due to traffic conditions',
            });

            if (!seenAttraction) {
              emittedTravelBeforeFirstAttraction = true;
            }

            previousStopName = toName;
          } else {
            if (suppressedLastRouteOrders.has(Number((rh as any).hotspot_order || 0))) {
              continue;
            }

 // Regular travel to hotspot - use precomputed semantic mapping
            const semanticMapping = travelSegmentSemantics.get(rh.route_hotspot_ID);
            let fromName = semanticMapping?.from ?? previousStopName; // Fallback only if not in map
            let toName = semanticMapping?.to ??
              master?.hotspot_name ??
              viaLocationName ??
              (rh.hotspot_ID === 0 ? route.next_visiting_location : null) ??
              previousStopName;

 // In force-conflict mode, keep the manually inserted conflict hotspot in sequence:
 // Hotel -> [manual conflict hotspot] -> next scheduled attraction.
            if (pendingForcedManualConflictRows.length > 0) {
              for (const forcedRow of pendingForcedManualConflictRows) {
                const forcedHotspotId = Number((forcedRow as any)?.hotspot_ID ?? 0);
                if (!forcedHotspotId || insertedForcedManualConflictHotspotIds.has(forcedHotspotId)) {
                  continue;
                }

                const forcedMaster = hotspotMap.get(forcedHotspotId);
                const forcedName = String(forcedMaster?.hotspot_name ?? '').trim();
                if (!forcedName) {
                  insertedForcedManualConflictHotspotIds.add(forcedHotspotId);
                  continue;
                }

                const preManualStart =
                  this.formatTime((startHotspot as any)?.hotspot_start_time ?? null) ||
                  this.formatTime(route.route_start_time as any) ||
                  startTimeText;
                const preManualEnd = startTimeText || preManualStart;
                const preManualRange = this.orderedTimeRange(preManualStart, preManualEnd);
                const forcedDurationMinutes = this.durationToMinutes((forcedMaster as any)?.hotspot_duration ?? null);
                const conflictVisitStart = preManualEnd || preManualStart;
                const conflictVisitStartMinutes = this.parseDisplayTimeMinutesStrict(conflictVisitStart);
                const conflictVisitEnd =
                  conflictVisitStartMinutes !== null && forcedDurationMinutes !== null
                    ? this.minutesToDisplayTime(conflictVisitStartMinutes + forcedDurationMinutes)
                    : conflictVisitStart;
                const conflictVisitRange = this.orderedTimeRange(conflictVisitStart, conflictVisitEnd);
                const conflictVisitTime = conflictVisitRange
                  ? `${conflictVisitRange} (Manual override)`
                  : 'Manual override';

                const previousDayHotelName =
                  index > 0
                    ? routeHotelMap.get(routes[index - 1].itinerary_route_ID)?.hotel_name ?? null
                    : null;
                const travelFrom = previousDayHotelName || previousStopName?.trim() || fromName;
                if (travelFrom && normalizeName(travelFrom) !== normalizeName(forcedName)) {
                  pushHotspotAnchorPlaceholder({
                    from: travelFrom,
                    to: forcedName,
                    timeRange: preManualRange,
                  });

                  segments.push({
                    type: 'travel' as const,
                    from: travelFrom,
                    to: forcedName,
                    timeRange: preManualRange,
                    distance: '--',
                    duration:
                      this.formatDurationFromDisplayRange(preManualStart, preManualEnd) ||
                      this.formatDuration('00:00:00'),
                    note: 'This may vary due to traffic conditions',
                    isConflict: true,
                    conflictReason: 'Forced manual insertion after user confirmation.',
                  });
                }

                segments.push({
                  type: 'attraction' as const,
                  name: forcedName,
                  description: forcedMaster?.hotspot_description ?? '',
                  disclaimer: forcedMaster?.hotspot_disclaimer ?? null,
                  visitTime: conflictVisitTime,
                  duration: this.formatDuration((forcedMaster as any)?.hotspot_duration ?? null),
                  amount: null,
                  timings: '',
                  image: (hotspotGalleryMap.get(forcedHotspotId) ?? [])[0] ?? null,
                  galleryImages: hotspotGalleryMap.get(forcedHotspotId) ?? [],
                  videoUrl: forcedMaster?.hotspot_video_url ?? null,
                  planOwnWay: true,
                  activities: [],
                  hasAvailableActivities: false,
                  hotspotId: forcedHotspotId,
                  routeHotspotId: (forcedRow as any)?.route_hotspot_ID,
                  locationId: route.location_id ? Number(route.location_id) : null,
                  priority: Number((forcedMaster as any)?.hotspot_priority || 9999),
                  isConflict: true,
                  conflictReason: 'Forced manual insertion after user confirmation.',
                  isManual: true,
                  isDeleted: false,
                });

                insertedForcedManualConflictHotspotIds.add(forcedHotspotId);
                previousStopName = forcedName;
                fromName = forcedName;
                seenAttraction = true;
                emittedTravelBeforeFirstAttraction = true;
              }
            }

            if (toName === "Hotel") {
              const hotelInfo = routeHotelMap.get(route.itinerary_route_ID);
              if (hotelInfo?.hotel_name) {
                toName = hotelInfo.hotel_name;
              }
            }

            const initiallyDerivedToName = toName;
            let nextSemanticDestinationChosen: string | null = null;
            let usedNextSemanticDestination = false;

            if (proofQuoteEnabled) {
 console.log('[Item3RegularTravelBeforeLookahead][PROOF]', {
                quoteId,
                routeId: route.itinerary_route_ID,
                routeHotspotId: rh.route_hotspot_ID,
                hotspotOrder: (rh as any).hotspot_order,
                hotspotId: Number(rh.hotspot_ID ?? 0),
                semanticMappingFound: !!semanticMapping,
                derivedFromName: fromName,
                derivedToNameInitial: initiallyDerivedToName,
                rowTimes: `${startTimeText} - ${endTimeText}`,
                rowDistance: travelDistance,
              });
            }

            if (normalizeName(fromName) === normalizeName(toName)) {
              const currentIndex = routeHotspots.indexOf(rh);
              nextSemanticDestinationChosen =
                currentIndex >= 0
                  ? findNextSemanticDestinationName(routeHotspots, currentIndex)
                  : null;

              if (nextSemanticDestinationChosen) {
                toName = nextSemanticDestinationChosen;
                usedNextSemanticDestination = true;
              }
            }

            if (proofQuoteEnabled) {
 console.log('[Item3LookaheadResult][PROOF]', {
                quoteId,
                routeId: route.itinerary_route_ID,
                routeHotspotId: rh.route_hotspot_ID,
                fromEqualToCondition: normalizeName(fromName) === normalizeName(initiallyDerivedToName),
                nextSemanticDestinationChosen,
                usedNextSemanticDestination,
                finalToName: toName,
              });
            }

            const currentRowIndex = routeHotspots.indexOf(rh);
            const hasUpcomingHotelSegment =
              currentRowIndex >= 0 &&
              routeHotspots
                .slice(currentRowIndex + 1)
                .some((nextRow) => {
                  const nextType = Number((nextRow as any).item_type ?? 0);
                  return nextType === 5 || nextType === 6;
                });

            const routeHotelName = getRouteHotelName();
            const currentRouteHotelInfo = routeHotelMap.get(route.itinerary_route_ID);
            const destinationCityLabel =
              route.next_visiting_location ??
              location?.destination_location ??
              null;

 // When this is the terminal city-level travel right before hotel rows,
 // prefer the resolved hotel name so travel + checkin are consistent.
            if (
              hasUpcomingHotelSegment &&
              Number(rh.hotspot_ID ?? 0) === 0 &&
              destinationCityLabel &&
              normalizeName(toName) === normalizeName(destinationCityLabel) &&
              normalizeName(routeHotelName) !== '' &&
              normalizeName(routeHotelName) !== 'hotel' &&
              normalizeName(routeHotelName) !== normalizeName(destinationCityLabel)
            ) {
              toName = routeHotelName;
            }

            const preferCurrentRouteHotelDestination =
              hasUpcomingHotelSegment &&
              Number(rh.hotspot_ID ?? 0) === 0 &&
              Boolean(currentRouteHotelInfo?.hotel_name) &&
              normalizeName(toName) === normalizeName(currentRouteHotelInfo.hotel_name);
            const preferredCurrentHotelCoordinates = preferCurrentRouteHotelDestination
              ? {
                  latitude: currentRouteHotelInfo.hotel_latitude,
                  longitude: currentRouteHotelInfo.hotel_longitude,
                }
              : null;

            if (proofQuoteEnabled) {
 console.log('[TravelSegment][PROOF]', {
                quoteId,
                routeId: route.itinerary_route_ID,
                routeHotspotId: rh.route_hotspot_ID,
                hotspotOrder: (rh as any).hotspot_order,
                itemType: 3,
                hotspotId: rh.hotspot_ID,
                semanticFrom: fromName,
                initiallyDerivedToName,
                nextSemanticDestinationChosen,
                finalFrom: fromName,
                finalTo: toName,
                fallbackUsed: !usedNextSemanticDestination,
              });
            }

            const previousNightHotelInfo = index > 0
              ? routeHotelMap.get(routes[index - 1].itinerary_route_ID)
              : null;
            const preferPreviousNightHotelOrigin =
              !seenAttraction
              && usedNextSemanticDestination
              && Number(rh.hotspot_ID ?? 0) === 0
              && Boolean(previousNightHotelInfo);
            const preferredHotelOriginCoordinates = preferPreviousNightHotelOrigin
              ? {
                  latitude: previousNightHotelInfo.hotel_latitude,
                  longitude: previousNightHotelInfo.hotel_longitude,
                }
              : null;

            const resolvedDistanceKm = await this.resolveTravelDistanceKm({
              row: rh,
              itemType,
              location,
              route,
              preferFromCoordinates: preferPreviousNightHotelOrigin,
              preferredFromCoordinates: preferredHotelOriginCoordinates,
              preferToCoordinates: preferCurrentRouteHotelDestination,
              preferredToCoordinates: preferredCurrentHotelCoordinates,
              semanticFromHotspotId:
                semanticMapping?.fromHotspotId
                ?? inferHotspotIdFromLabel(fromName)
                ?? null,
              semanticToHotspotId:
                semanticMapping?.toHotspotId
                ?? inferHotspotIdFromLabel(toName)
                ?? (Number(rh.hotspot_ID ?? 0) || null),
              fromName,
              toName,
              hotspotMap,
            });
            distanceNum = resolvedDistanceKm ?? 0;
            travelDistance = this.formatTravelDistance(resolvedDistanceKm);

            if (Number.isFinite(distanceNum) && distanceNum > 0) {
              totalDistanceKm += distanceNum;
            }

            if (proofQuoteEnabled) {
 console.log('[Item3SegmentEmitted][PROOF]', {
                quoteId,
                routeId: route.itinerary_route_ID,
                routeHotspotId: rh.route_hotspot_ID,
                type: 'travel',
                from: fromName,
                to: toName,
                timeRange: this.orderedTimeRange(startTimeText, endTimeText),
                distance: travelDistance,
                duration: this.formatDuration(travelDuration),
              });
            }

            const travelRange = this.orderedTimeRange(startTimeText, endTimeText);

            pushHotspotAnchorPlaceholder({
              from: fromName,
              to: toName,
              timeRange: travelRange,
            });
            segments.push({
              type: "travel" as const,
              from: fromName,
              to: toName,
              timeRange: travelRange,
              distance: travelDistance,
              duration: this.formatDuration(travelDuration),
              note: "This may vary due to traffic conditions",
              isConflict: (rh as any).is_conflict === 1,
              conflictReason: (rh as any).conflict_reason ?? null,
            });

            if (!seenAttraction) {
              emittedTravelBeforeFirstAttraction = true;
            }

            previousStopName = toName;
          }
          continue;
        }

        if (itemType === 4) {
 // ATTRACTION / HOTSPOT visit
          if (!master || !master.hotspot_name?.trim()) {
            continue;
          }

          const isForcedManualConflictAttraction = isForcedManualConflictAttractionRow(rh);

          if (!isForcedManualConflictAttraction && !seenAttraction && !emittedTravelBeforeFirstAttraction) {
            const syntheticFrom = previousStopName?.trim() ||
              location?.source_location ||
              route.location_name ||
              plan.arrival_location ||
              '';
            const syntheticTo = master.hotspot_name?.trim() || '';

            const syntheticStart = this.formatTime((startHotspot as any)?.hotspot_start_time ?? null)
              || this.formatTime(route.route_start_time as any)
              || startTimeText;
            const syntheticEnd = startTimeText || syntheticStart;
            const syntheticRange = this.orderedTimeRange(syntheticStart, syntheticEnd);

            const startMins = syntheticStart ? this.timeToMinutes(syntheticStart) : 0;
            const endMins = syntheticEnd ? this.timeToMinutes(syntheticEnd) : startMins;
            const durationMins = Math.max(0, endMins - startMins);
            const durationH = Math.floor(durationMins / 60);
            const durationM = durationMins % 60;
            const durationHms = `${this.pad2(durationH)}:${this.pad2(durationM)}:00`;

            if (
              syntheticFrom &&
              syntheticTo &&
              normalizeName(syntheticFrom) !== normalizeName(syntheticTo)
            ) {
              pushHotspotAnchorPlaceholder({
                from: syntheticFrom,
                to: syntheticTo,
                timeRange: syntheticRange,
              });

              segments.push({
                type: 'travel' as const,
                from: syntheticFrom,
                to: syntheticTo,
                timeRange: syntheticRange,
                distance: '0.00 KM',
                duration: this.formatDuration(durationHms),
                note: 'This may vary due to traffic conditions',
                isConflict: false,
                conflictReason: null,
              });
            }

            emittedTravelBeforeFirstAttraction = true;
          }

          if (index === routes.length - 1) {
            const attractionEndMins = endTimeText ? this.timeToMinutes(endTimeText) : 0;
            const overrunDropOffRow = routeHotspots.find((candidate: any) => {
              const candidateType = Number((candidate as any).item_type ?? 0);
              if (candidateType !== 7) return false;

              const candidateStartText = this.formatTime((candidate as any).hotspot_start_time ?? null);
              const candidateEndText = this.formatTime((candidate as any).hotspot_end_time ?? null);
              const candidateStartMins = candidateStartText ? this.timeToMinutes(candidateStartText) : 0;
              const candidateEndMins = candidateEndText ? this.timeToMinutes(candidateEndText) : 0;

              return candidateStartMins === attractionEndMins && candidateEndMins > routeEndMins;
            });

            if (overrunDropOffRow) {
              suppressedLastRouteOrders.add(Number((rh as any).hotspot_order || 0));
              continue;
            }
          }

          const stayDuration = (master as any).hotspot_duration ?? null;
          const hotspotAmount = (rh as any).hotspot_amout ?? 0;
          const hotspotPlanOwnWay = (rh as any).hotspot_plan_own_way ?? 0;
          const hotspotVideoUrl = master.hotspot_video_url ?? null;

          const rawP = (master as any).hotspot_priority ?? (master as any).priority ?? 0;
          const priority = Number(rawP) === 0 ? 9999 : Number(rawP);

 // Check if master catalog has activities for this hotspot
          const catalogActivityCount = rh.hotspot_ID
            ? await this.prisma.dvi_activity.count({
                where: { hotspot_id: rh.hotspot_ID as number, deleted: 0, status: 1 },
              })
            : 0;
          const hasAvailableActivities = catalogActivityCount > 0;

 // Fetch activities for this hotspot
          const activities = await this.prisma.dvi_itinerary_route_activity_details.findMany({
            where: {
              itinerary_plan_ID: planId,
              itinerary_route_ID: route.itinerary_route_ID,
              route_hotspot_ID: rh.route_hotspot_ID,
              hotspot_ID: rh.hotspot_ID as number,
              deleted: 0,
              status: 1,
            },
            orderBy: { activity_order: 'asc' },
          });

 // Fetch activity masters for details
          const activityIds = activities.map(a => a.activity_ID).filter(id => id > 0);
          const activityMasters = activityIds.length
            ? await this.prisma.dvi_activity.findMany({
                where: {
                  activity_id: { in: activityIds },
                  deleted: 0,
                },
              })
            : [];

          const activityMap = new Map(activityMasters.map(a => [a.activity_id, a]));

 // Bulk fetch activity gallery images for this hotspot's activities
          const activityGalleryRows = activityIds.length
            ? await this.prisma.dvi_activity_image_gallery_details.findMany({
                where: { activity_id: { in: activityIds }, deleted: 0 },
                orderBy: { activity_image_gallery_details_id: 'asc' },
                select: { activity_id: true, activity_image_gallery_name: true },
              })
            : [];
          const activityGalleryMap = new Map<number, string[]>();
          for (const g of activityGalleryRows) {
            const id = g.activity_id ?? 0;
            const name = (g.activity_image_gallery_name ?? '').toString().trim();
            if (!name || !id) continue;
            const urls = activityGalleryMap.get(id) ?? [];
            urls.push(`/uploads/activity_gallery/${name}`);
            activityGalleryMap.set(id, urls);
          }

          const activityList = activities.map(actDetail => {
            const actMaster = activityMap.get(actDetail.activity_ID);
            const actGallery = activityGalleryMap.get(actDetail.activity_ID) ?? [];
            return {
              id: actDetail.route_activity_ID,
              activityId: actDetail.activity_ID,
              title: actMaster?.activity_title ?? '',
              description: actMaster?.activity_description ?? '',
              amount: Number(actDetail.activity_amout || 0),
              startTime: this.formatTime(actDetail.activity_start_time as any),
              endTime: this.formatTime(actDetail.activity_end_time as any),
              duration: this.formatDuration(actDetail.activity_traveling_time as any),
              image: actGallery[0] ?? null,
              galleryImages: actGallery,
            };
          });

 // Check if there's wait time due to opening hours
          const orderedVisitRange = this.orderedTimeRange(startTimeText, endTimeText);
          let visitTimeDisplay = orderedVisitRange;
          const approvedOpening = approvedDay?.opening.find(entry => entry.id === rh.hotspot_ID);

          let timingValidationExecuted = false;
          let timingValidationPassed = false;
          let timingValidationSkippedReason: string | null = null;

          if (!approvedOpening && visitTimeDisplay && rh.hotspot_ID && route.itinerary_route_date) {
            timingValidationExecuted = true;
            const timings = hotspotTimingMap.get(rh.hotspot_ID as number) || [];
 const dayOfWeek = (route.itinerary_route_date.getDay() + 6) % 7; // Mon=0 style

            const dayTimings = timings.filter(t => Number(t.hotspot_timing_day) === dayOfWeek);
            const todayTimings = dayTimings.filter(t => t.hotspot_closed !== 1);

            if (dayTimings.length > 0 && todayTimings.length === 0) {
              visitTimeDisplay = orderedVisitRange
                ? `${orderedVisitRange} (closed on this day)`
                : null;
            }

            if (todayTimings.length > 0) {
              const isOpenAllTime = todayTimings.some(t => t.hotspot_open_all_time === 1);

              if (!isOpenAllTime) {
                const visitStartText = orderedVisitRange
                  ? String(orderedVisitRange).split(' - ')[0]?.trim()
                  : startTimeText;
                const visitEndText = orderedVisitRange
                  ? String(orderedVisitRange).split(' - ')[1]?.trim()
                  : endTimeText;

                const arrivalMins = this.timeToMinutes(visitStartText);
                const departureMins = this.timeToMinutes(visitEndText);

 // Check if visit fits in ANY window
                const fitsInAnyWindow = todayTimings.some(t => {
                  const opStart = this.timeToMinutes(this.formatTime(t.hotspot_start_time as any));
                  const opEnd = this.timeToMinutes(this.formatTime(t.hotspot_end_time as any));
                  const normalizedDepartureMins = departureMins < arrivalMins
                    ? departureMins + (24 * 60)
                    : departureMins;
                  const normalizedOpEnd = opEnd < opStart ? opEnd + (24 * 60) : opEnd;
                  const closingGraceMinutes = getHotspotClosingGraceMinutes(
                    arrivalMins,
                    normalizedDepartureMins,
                  );
                  return arrivalMins >= opStart
                    && normalizedDepartureMins <= normalizedOpEnd + closingGraceMinutes;
                });

                if (!fitsInAnyWindow) {
 // Find the next opening time after arrival
                  const nextOpening = todayTimings
                    .map(t => this.formatTime(t.hotspot_start_time as any))
                    .filter(ot => this.timeToMinutes(ot) > arrivalMins)
                    .sort((a, b) => this.timeToMinutes(a) - this.timeToMinutes(b))[0];

                  if (nextOpening) {
                    visitTimeDisplay = orderedVisitRange
                      ? `${orderedVisitRange} (opens at ${nextOpening})`
                      : null;
                  } else {
                    visitTimeDisplay = orderedVisitRange
                      ? `${orderedVisitRange} (outside operating hours)`
                      : null;
                  }
                }
                timingValidationPassed = fitsInAnyWindow;
              } else {
                timingValidationPassed = true;
              }
            } else {
              timingValidationSkippedReason = 'No open timings configured for the route day';
            }
          } else {
            timingValidationSkippedReason = 'Missing visit range, hotspot id, or route date';
          }

          if (isForcedManualConflictAttraction) {
 // These rows are rendered via the synthetic sequence injected before regular travel.
 // Skipping raw rows here prevents duplicate conflict attractions in timeline output.
            continue;
          }

 // Format operating hours (timings)
          let operatingHours = '';
          const timings = rh.hotspot_ID ? hotspotTimingMap.get(rh.hotspot_ID as number) || [] : [];
          const dayOfWeek = route.itinerary_route_date ? (route.itinerary_route_date.getDay() + 6) % 7 : 0;
          const dayTimings = timings.filter(t => Number(t.hotspot_timing_day) === dayOfWeek);
          const todayTimings = dayTimings.filter(t => t.hotspot_closed !== 1);

          if (approvedOpening) {
            operatingHours = approvedOpening.windows.map(window =>
              `${this.minutesToDisplayTime(window.start)} - ${this.minutesToDisplayTime(window.end)}`).join(', ');
          } else if (dayTimings.length > 0 && todayTimings.length === 0) {
            operatingHours = 'Closed';
          } else if (todayTimings.length > 0) {
            if (todayTimings.some(t => t.hotspot_open_all_time === 1)) {
              operatingHours = 'Open 24 Hours';
            } else {
              operatingHours = todayTimings
                .map(t => `${this.formatTime(t.hotspot_start_time as any)} - ${this.formatTime(t.hotspot_end_time as any)}`)
                .join(', ');
            }
          }

          const entryTicket = buildEntryTicketBreakdown({
            dayNumber: index + 1,
            date: route.itinerary_route_date,
            locationId: Number(route.location_id || 0),
            locationName: displayName(master.hotspot_ID,master.hotspot_name),
            routeHotspot: { ...rh, ...master },
            persistedRows: entryTicketRowsByRouteHotspotId.get(Number(rh.route_hotspot_ID || 0)),
            adults: Number(plan.total_adult || 0),
            children: Number(plan.total_children || 0),
            infants: Number(plan.total_infants || 0),
            nationality: Number(plan.nationality || 0),
            entryTicketRequired: Number(plan.entry_ticket_required || 0) === 1,
          });
          if (entryTicket) entryTicketBreakdown.push(entryTicket);

          segments.push({
            type: 'attraction' as const,
            name: master.hotspot_name,
            description: master.hotspot_description ?? '',
            disclaimer: master.hotspot_disclaimer ?? null,
            visitTime: visitTimeDisplay,
            duration: this.formatDuration(stayDuration),
            amount: hotspotAmount > 0 ? Number(hotspotAmount) : null,
            timings: operatingHours,
            image: (hotspotGalleryMap.get(rh.hotspot_ID as number) ?? [])[0] ?? null,
            galleryImages: hotspotGalleryMap.get(rh.hotspot_ID as number) ?? [],
            videoUrl: hotspotVideoUrl,
            planOwnWay: hotspotPlanOwnWay === 1,
            activities: activityList,
            hasAvailableActivities,
            hotspotId: rh.hotspot_ID as number,
            routeHotspotId: rh.route_hotspot_ID,
            locationId: route.location_id ? Number(route.location_id) : null,
            priority,

            isConflict: (rh as any).is_conflict === 1,
            conflictReason: (rh as any).conflict_reason ?? null,
            isManual: hotspotPlanOwnWay === 1,
            smartAddManual: rh.selection_source === 'elastic-manual',
            ...(savedVisitAdmissionPending(rh.selection_evidence, route.itinerary_route_date) && { admissionPending: true }),
            isDeleted: (rh as any).deleted === 1,
          });

 // [PROOF] Log attraction processing
          if (proofQuoteEnabled) {
 console.log('[AttractionProcessing][PROOF]', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              hotspotOrder: (rh as any).hotspot_order,
              hotspotId: rh.hotspot_ID,
              hotspotName: master.hotspot_name,
              visitTime: visitTimeDisplay,
              previousStopNameBefore: previousStopName,
            });
          }

          if (!isForcedManualConflictAttraction) {
            previousStopName = master.hotspot_name;
            seenAttraction = true;
          }

          continue;
        }

        if (itemType === 5) {
 // TRAVEL TO HOTEL segment
 // Derive origin by chronology (latest attraction that ended at/before this travel start).
 // Do NOT rely on row order; route rows are grouped by hotspot_order/item_type and can
 // place future attractions before this travel-to-hotel row in the array.

          const transferPart = finalTransferParts.get(Number(rh.route_hotspot_ID));
          const hotelInfo = routeHotelMap.get(route.itinerary_route_ID);
          const toName =
            isVehicleOnly
              ? 'Hotel'
              : (
                hotelInfo?.hotel_name ??
                hotelInfo?.hotel_city ??
                location?.destination_location ??
                route.next_visiting_location ??
                'Hotel'
              );

          const normalizeLabel = (value?: string | null) =>
            String(value ?? '').trim().toLowerCase();
          const sourceCityName = location?.source_location ?? route.location_name ?? '';
          const destinationCityName = location?.destination_location ?? route.next_visiting_location ?? '';
          const isSameCityRoute =
            normalizeLabel(sourceCityName) !== '' &&
            normalizeLabel(sourceCityName) === normalizeLabel(destinationCityName);
          const isCityFallbackDestination =
            !hotelInfo?.hotel_name &&
            normalizeLabel(toName) !== '' &&
            normalizeLabel(toName) === normalizeLabel(destinationCityName);

          const travelStartMins = startTimeText ? this.timeToMinutes(startTimeText) : null;
          const previousNightHotelInfo = index > 0
            ? routeHotelMap.get(routes[index - 1].itinerary_route_ID)
            : null;
          let bestAttractionName: string | null = null;
          let hasPriorAttraction = false;

 // Find the chronologically last attraction that actually happened before this row.
 // Fallback: use previous day's hotel name (if any), otherwise city name.
          const prevDayHotelForItem5 = index > 0
            ? routeHotelMap.get(routes[index - 1].itinerary_route_ID)?.hotel_name ?? null
            : null;

          let fromName =
            prevDayHotelForItem5 ??
            location?.source_location ??
            route.location_name ??
            plan.arrival_location ??
 ""; // Safe fallback

          if (travelStartMins !== null) {
            let bestAttractionEnd = -1;

            for (const candidate of routeHotspots) {
              const candidateType = Number((candidate as any).item_type ?? 0);
              if (candidateType !== 4 || Number(candidate.hotspot_ID ?? 0) <= 0) continue;

              const candidateEndText = this.formatTime((candidate as any).hotspot_end_time ?? null);
              if (!candidateEndText) continue;
              const candidateEndMins = this.timeToMinutes(candidateEndText);

              if (candidateEndMins <= travelStartMins) {
                hasPriorAttraction = true;
              }

              if (candidateEndMins <= travelStartMins && candidateEndMins >= bestAttractionEnd) {
                const candidateMaster = hotspotMap.get(candidate.hotspot_ID as number);
                if (candidateMaster?.hotspot_name?.trim()) {
                  bestAttractionName = candidateMaster.hotspot_name;
                  bestAttractionEnd = candidateEndMins;
                }
              }
            }

            if (bestAttractionName) {
              fromName = bestAttractionName;
            }
          }

          // This item_type=5 row can represent the first hotel-to-sightseeing leg
          // on a later day. Its persisted distance may be based on the city center,
          // while normalizeConfirmedTravelLabelsFromSequence labels it hotel-to-attraction.
          // Recalculate that one leg from the previous night's selected hotel.
          const nextAttraction = travelStartMins === null
            ? null
            : routeHotspots
              .filter((candidate: any) => {
                if (Number(candidate?.item_type ?? 0) !== 4 || Number(candidate?.hotspot_ID ?? 0) <= 0) {
                  return false;
                }
                const candidateStart = this.formatTime(candidate?.hotspot_start_time ?? null);
                return candidateStart !== null && this.timeToMinutes(candidateStart) >= travelStartMins;
              })
              .sort((left: any, right: any) => {
                const leftStart = this.timeToMinutes(this.formatTime(left?.hotspot_start_time ?? null) ?? '00:00');
                const rightStart = this.timeToMinutes(this.formatTime(right?.hotspot_start_time ?? null) ?? '00:00');
                return leftStart - rightStart;
              })[0] ?? null;
          const isFirstSightseeingTransfer =
            !hasPriorAttraction
            && !bestAttractionName
            && Boolean(previousNightHotelInfo)
            && Boolean(nextAttraction);

          if (!transferPart && isFirstSightseeingTransfer && nextAttraction) {
            const resolvedDistanceKm = await this.resolveTravelDistanceKm({
              row: rh,
              itemType,
              location,
              route,
              preferFromCoordinates: true,
              preferredFromCoordinates: {
                latitude: previousNightHotelInfo.hotel_latitude,
                longitude: previousNightHotelInfo.hotel_longitude,
              },
              semanticToHotspotId: Number(nextAttraction.hotspot_ID),
              fromName,
              toName: hotspotMap.get(Number(nextAttraction.hotspot_ID))?.hotspot_name ?? null,
              hotspotMap,
            });
            distanceNum = resolvedDistanceKm ?? 0;
            travelDistance = this.formatTravelDistance(resolvedDistanceKm);
          }

 // Only suppress same-city hotel travel when the segment collapses into a redundant
 // city-to-same-city label because the hotel could not be resolved beyond the city name.
          if (
            isSameCityRoute &&
            isCityFallbackDestination &&
            normalizeLabel(fromName) !== '' &&
            normalizeLabel(fromName) === normalizeLabel(toName)
          ) {
            continue;
          }

          if (proofQuoteEnabled) {
 console.log('[ItemType5TravelToHotel][PROOF]', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              hotspotOrder: (rh as any).hotspot_order,
              derivedFromName: fromName,
              derivedToName: toName,
              rowTimeStart: startTimeText,
              rowTimeEnd: endTimeText,
              rowDistance: travelDistance,
            });
          }

          if (!Number.isNaN(distanceNum)) {
            totalDistanceKm += distanceNum;
          }

 // Handle reversed times in DB for item_type=5
          let travelToHotelTimeRange: string | null = null;
          if (startTimeText && endTimeText) {
            const startMins = this.timeToMinutes(startTimeText);
            const endMins = this.timeToMinutes(endTimeText);
            if (startMins > endMins) {
              travelToHotelTimeRange = `${endTimeText} - ${startTimeText}`;

 // FIX #3: Store the actual ARRIVAL time (which is after reversal)
              hotelArrivalTime = startTimeText;

              if (proofQuoteEnabled) {
 console.log('[Item5TimeReversal][PROOF]', {
                  quoteId,
                  routeId: route.itinerary_route_ID,
                  routeHotspotId: rh.route_hotspot_ID,
                  storageOrder: `${startTimeText} - ${endTimeText}`,
                  emitOrder: travelToHotelTimeRange,
                  fromLocation: fromName,
                  toLocation: toName,
                  storedHotelArrivalTime: hotelArrivalTime,
                });
              }

 console.log('[TravelMapping][PROOF] item_type=5 reversed time range normalised', {
                quoteId,
                routeHotspotId: rh.route_hotspot_ID,
                from: fromName,
                to: toName,
                storedRange: `${startTimeText} - ${endTimeText}`,
                emittedRange: travelToHotelTimeRange,
              });
            } else {
              travelToHotelTimeRange = `${startTimeText} - ${endTimeText}`;

 // FIX #3: Store the actual ARRIVAL time
              hotelArrivalTime = endTimeText;
            }

            const sameTimeRange = startMins === endMins;
            if (sameTimeRange) {
              const derivedRange = this.getTravelTimeRangeWithDuration(startTimeText, endTimeText, travelDuration);
              if (derivedRange) {
                travelToHotelTimeRange = derivedRange;
                const parts = derivedRange.split(' - ');
                if (parts.length === 2) {
                  hotelArrivalTime = parts[1].trim();
                }
              }
            }
          }

          const lunchStopName = `Lunch stop (en route to ${transferDestinationName})`;
          const displayOrigin = transferPart === 'after-lunch'
            ? lunchStopName
            : transferPart && (!fromName.trim() || this.isGenericHotelLabel(fromName))
              ? transferSourceName : fromName;
          const displayDestination = transferPart === 'before-lunch'
            ? lunchStopName
            : transferPart && this.isGenericHotelLabel(toName)
              ? transferDestinationName : toName;
          const travelSegment = {
            type: "travel" as const,
            from: displayOrigin,
            to: displayDestination,
            timeRange: travelToHotelTimeRange,
            distance: travelDistance,
            duration:
              this.formatDurationFromDisplayRange(startTimeText, endTimeText) ??
              this.formatDuration(travelDuration),
            note: "This may vary due to traffic conditions",
            isConflict: (rh as any).is_conflict === 1,
            conflictReason: (rh as any).conflict_reason ?? null,
          };
          if (transferPart) {
            Object.assign(travelSegment, {
              fromName: displayOrigin,
              toName: displayDestination,
              displayFromName: displayOrigin,
              displayToName: displayDestination,
              text: `Travelling from ${displayOrigin} to ${displayDestination}`,
            });
            fixedTransferLabels.add(travelSegment);
          }
          segments.push(travelSegment);

          previousStopName = displayDestination;
          continue;
        }

        if (itemType === 6) {
 // HOTEL CHECK-IN / RETURN segment
          const hotelInfo = routeHotelMap.get(route.itinerary_route_ID);
          const hotelName =
            isVehicleOnly
              ? 'Hotel'
              : (
                hotelInfo?.hotel_name ??
                hotelInfo?.hotel_city ??
                location?.destination_location ??
                route.next_visiting_location ??
                'Hotel'
              );
          const hotelAddress = hotelInfo?.hotel_address ?? "";

 // FIX #3: Use hotel arrival time (from travel-to-hotel) if available
 // Otherwise fallback to endTimeText from this checkin row, then startTimeText, then route end time
          const checkInTime =
            hotelArrivalTime ??
            endTimeText ??
            startTimeText ??
            this.formatTime(route.route_end_time as any) ??
            null;

 // [PROOF] Log checkin derivation
          if (proofQuoteEnabled) {
 console.log('[ItemType6CheckinEntry][PROOF]', {
              quoteId,
              routeId: route.itinerary_route_ID,
              routeHotspotId: rh.route_hotspot_ID,
              hotspotOrder: (rh as any).hotspot_order,
              hotspotId: rh.hotspot_ID,
              hotspotEndTimeRaw: (rh as any).hotspot_end_time,
              hotspotStartTimeRaw: (rh as any).hotspot_start_time,
              routeEndTime: route.route_end_time,
              formattedEndTime: endTimeText,
              formattedStartTime: startTimeText,
              formattedRouteEndTime: this.formatTime(route.route_end_time as any),
              usedHotelArrivalTime: !!hotelArrivalTime,
              hotelArrivalTime,
              selectedCheckInTime: checkInTime,
              segmentIndexBeforeCheckin: segments.length,
              previousStopNameAtThisPoint: previousStopName,
              hotelNameResolved: hotelName,
            });
          }

          segments.push({
            type: "checkin" as const,
            hotelName: hotelName,
            hotelAddress: hotelAddress,
            time: checkInTime,
          });
          emittedTerminalSegment = true;

          previousStopName = hotelName;
          continue;
        }

        if (itemType === 7) {
 // DROP OFF - final travel to airport/departure point
          const toName = route.next_visiting_location ?? plan.departure_location ?? 'Departure Point';

          if (!Number.isNaN(distanceNum)) {
            totalDistanceKm += distanceNum;
          }

 // FIX #2: Validate that DROP_OFF doesn't exceed route end time
          const dropOffEndMins = endTimeText ? this.timeToMinutes(endTimeText) : 0;

          const airportDeadlineConflict = dropOffEndMins > routeEndMins && Number(plan.departure_type) === 1 && /\bairport\b/i.test(String(toName));
          if (dropOffEndMins > routeEndMins) {
 // DROP_OFF row exceeds route end time - suppress it from normal segments
            if (proofQuoteEnabled) {
 console.log('[RouteEndValidation][DROPOFF_SUPPRESSED][PROOF]', {
                quoteId,
                routeId: route.itinerary_route_ID,
                routeHotspotId: rh.route_hotspot_ID,
                dropOffEndTime: endTimeText,
                dropOffEndMins,
                routeEndMins,
                exceedsByMins: dropOffEndMins - routeEndMins,
                reason: 'DROP_OFF exceeds route end time - segment suppressed',
              });
            }
 // Keep late airport travel visible as a conflict, not a synthetic full-day transfer.
            if (!airportDeadlineConflict) continue;
          }

          const previousRoute = routes[index - 1];
          const isEstimatedPickup = conflictReason.includes('Airport pickup estimate from saved route location');
          const isUnscheduledPickup = isConflictMarked && rh.hotspot_travelling_distance == null;
          const pickupRoute = previousRoute && !isVehicleOnly && index === routes.length - 1 &&
            isPlanAirportDepartureRoute(route, plan) &&
            timelineRoutePolicy.isSameCity(previousRoute.next_visiting_location ?? '', route.location_name ?? '')
            ? previousRoute : null;
          let pickupName = pickupRoute ? routeHotelMap.get(pickupRoute.itinerary_route_ID)?.hotel_name : null;
          if (pickupRoute && !pickupName && !confirmedPlan && !isEstimatedPickup && !isConflictMarked) {
            try {
              pickupName = (await resolveSupplierAirportPickup(this.prisma, planId, pickupRoute.itinerary_route_ID)).name;
            } catch (error) {
              if (!isUnresolvedSupplierPickup(error)) throw error;
            }
          }
          const hotelPickup = resolveDirectAirportHotelPickup(routeHotspots, pickupName, isEstimatedPickup);

          segments.push({
            type: 'travel' as const,
            from: hotelPickup ?? previousStopName,
            to: toName,
            timeRange: isUnscheduledPickup ? null : this.getTravelTimeRangeWithDuration(startTimeText, endTimeText, travelDuration),
            distance: isUnscheduledPickup ? null : travelDistance,
            duration: isUnscheduledPickup ? null : this.formatDuration(travelDuration),
            note: isUnscheduledPickup ? 'Airport transfer is unscheduled.' : isEstimatedPickup
              ? 'Estimated pickup from saved route location. Verify hotel pickup before booking.' : 'This may vary due to traffic conditions',
            departureText: finalTerminalDepartureText,
            isConflict: airportDeadlineConflict || isConflictMarked,
            conflictReason: conflictReason || (airportDeadlineConflict ? 'Airport reporting deadline exceeded' : null),
          });
          emittedTerminalSegment = true;

          previousStopName = toName;
          continue;
        }
      }

 // RETURN block at the end of the day (only if no item_type 6 or 7 exists)
      const hasReturnOrDropOff = emittedTerminalSegment;
      const dayStartTimeText = this.formatTime(route.route_start_time as any);
      const dayEndTimeText = this.formatTime(route.route_end_time as any);
      const terminalDestinationName = String(
        route.next_visiting_location ??
        plan.departure_location ??
        'Departure Point',
      ).trim();
      const isTerminalDeparture =
        /(airport|air\s*port|railway|rail\s*way|station|bus\s*stand|bus\s*station|terminal|terminus|junction|stn)\b/i
          .test(terminalDestinationName);

      if (!hasReturnOrDropOff) {
        if (isTerminalDeparture) {
          segments.push({
            type: 'travel' as const,
            from: previousStopName,
            to: terminalDestinationName,
            timeRange:
              dayStartTimeText && dayEndTimeText
                ? `${dayStartTimeText} -> ${dayEndTimeText}`
                : dayEndTimeText || dayStartTimeText || '',
            distance: this.formatTravelDistance(Number(route.no_of_km ?? 0) || null),
            duration:
              dayStartTimeText && dayEndTimeText
                ? this.formatDurationFromDisplayRange(dayStartTimeText, dayEndTimeText) ??
                  this.formatDuration('00:00:00')
                : this.formatDuration('00:00:00'),
            note: 'Airport transfer',
            departureText: finalTerminalDepartureText,
            isConflict: false,
            conflictReason: null,
          });
        } else {
          segments.push({
            type: 'return' as const,
            title: itineraryTextSettings.returnLabel || 'Return to Origin and Relax',
            time: dayEndTimeText,
            note: null,
          });
        }
      }




// ================= FIXED DISTANCE CALCULATION =================

// Fetch via routes FIRST
const viaRoutes = await this.prisma.dvi_itinerary_via_route_details.findMany({
  where: {
    itinerary_plan_ID: planId,
    itinerary_route_ID: route.itinerary_route_ID,
    deleted: 0,
  },
  orderBy: { itinerary_via_route_ID: 'asc' },
});

const viaRoutesList = viaRoutes.map((vr) => ({
  id: Number(vr.itinerary_via_location_ID),
  name: String(vr.itinerary_via_location_name || '').trim(),
}));

const storedIntercityDistanceNum =
  parseFloat(String((route as any).no_of_km ?? 0)) || 0;

const sourceName =
  location?.source_location ??
  route.location_name ??
  plan.arrival_location ??
  '';

const destinationName =
  location?.destination_location ??
  route.next_visiting_location ??
  plan.departure_location ??
  '';

// Build FULL route chain
const routeChain = [
  sourceName,
  ...viaRoutesList.map((v) => v.name),
  destinationName,
]
  .map((v) => String(v || '').trim())
  .filter(Boolean);

// Remove duplicates (VERY IMPORTANT FIX)
const cleanedRouteChain = routeChain.filter(
  (value, index, self) =>
    index === 0 || value.toLowerCase() !== self[index - 1].toLowerCase()
);

let viaRouteDistanceNum = 0;

for (let i = 0; i < cleanedRouteChain.length - 1; i++) {
  const from = cleanedRouteChain[i];
  const to = cleanedRouteChain[i + 1];

 // Try exact match first
  let storedRoute = await this.prisma.dvi_stored_locations.findFirst({
    where: {
      deleted: 0,
      source_location: from,
      destination_location: to,
    } as any,
  });

 // Try reverse match
  if (!storedRoute) {
    storedRoute = await this.prisma.dvi_stored_locations.findFirst({
      where: {
        deleted: 0,
        source_location: to,
        destination_location: from,
      } as any,
    });
  }

  const segmentKm =
    parseFloat(
      String(
        (storedRoute as any)?.distance ??
          (storedRoute as any)?.no_of_km ??
          (storedRoute as any)?.location_distance ??
          0
      )
    ) || 0;

  viaRouteDistanceNum += segmentKm;
}



// Sightseeing distance
// Sightseeing distance
const vehicleKmForRoute = vehicleKmByRouteId.get(
  Number(route.itinerary_route_ID || 0)
);

const sightseeingDistanceNum = Number(vehicleKmForRoute?.sightseeingKm || 0);

// Fallback travel segment distance
const travelSegmentDistanceNum = segments.reduce((sum, segment: any) => {
  if (segment?.type !== 'travel') return sum;

  const distanceNum =
    parseFloat(String(segment?.distance ?? '').replace(/[^0-9.]/g, '')) || 0;

  return sum + distanceNum;
}, 0);

// Direct non-sightseeing days use the visible travel rows so the day header
// and the detailed route agree even when a persisted route distance is stale.
// Hotspot days retain the existing via/stored-route precedence because their
// travel rows also include sightseeing movement.
const intercityDistanceNum = resolveIntercityDisplayDistanceKm({
  viaRouteDistanceKm: viaRouteDistanceNum,
  storedIntercityDistanceKm: storedIntercityDistanceNum,
  travelSegmentDistanceKm: travelSegmentDistanceNum,
  sightseeingDistanceKm: sightseeingDistanceNum,
  hasHotspotSegments: segments.some((segment: any) => (
    segment?.type === 'attraction' || segment?.type === 'hotspot'
  )),
});

// Total day distance = intercity + sightseeing
const totalDistanceNum = intercityDistanceNum + sightseeingDistanceNum;

const intercityDistance = this.formatKm(intercityDistanceNum);
const sightseeingDistance = this.formatKm(sightseeingDistanceNum);
const dayDistance = this.formatKm(totalDistanceNum);


// ================= END FIX =================



 // FIX #1: Sort segments chronologically.
 // Strategy:
 // 1. Lift out all anchor CTAs (type=hotspot) along with the index of the segment they
 // were inserted after (their preceding non-CTA neighbour index in the unsorted list).
 // 2. Sort only the non-CTA segments by time.
 // 3. Re-insert each CTA immediately after the sorted position of its preceding neighbour.
 // This guarantees: Travel Attraction CTA Travel Attraction CTA

 // Step 1: extract CTAs and remember which non-CTA segment each followed.
      type CtaEntry = { cta: any; afterSegmentRef: any | null };
      const ctaEntries: CtaEntry[] = [];
      const nonCtaSegments: any[] = [];

      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        if (seg?.type === 'hotspot' && seg?.anchorType === 'after_travel') {
 // Find the most recent non-CTA segment before this one.
          let afterRef: any | null = null;
          for (let j = i - 1; j >= 0; j--) {
            if (!(segments[j]?.type === 'hotspot' && segments[j]?.anchorType === 'after_travel')) {
              afterRef = segments[j];
              break;
            }
          }
          ctaEntries.push({ cta: seg, afterSegmentRef: afterRef });
        } else {
          nonCtaSegments.push(seg);
        }
      }

 // Step 2: sort the non-CTA segments by time.
      const typeOrder: Record<string, number> = {
        'start': 0,
        'travel': 1,
        'attraction': 2,
        'break': 3,
        'checkin': 4,
        'return': 5,
      };

      const getSegMinutes = (seg: any): number => {
        let timeStr: string | null = null;
        if (seg.type === 'start' || seg.type === 'travel' || seg.type === 'return' || seg.type === 'break') {
          timeStr = seg.timeRange ? String(seg.timeRange).split(' - ')[0] : null;
        } else if (seg.type === 'attraction') {
          timeStr = seg.visitTime ? String(seg.visitTime).split(' - ')[0] : null;
        } else if (seg.type === 'checkin') {
          timeStr = seg.time ? String(seg.time).split(' - ')[0] : null;
        }
        const normalized = timeStr?.split('(')[0]?.trim() || null;
        if (normalized) {
          const strict = this.parseDisplayTimeMinutesStrict(normalized);
          if (strict !== null) return strict;
        }
        return 1440;
      };

      const getSegEndMinutes = (seg: any): number => {
        let timeStr: string | null = null;
        if (seg.type === 'start' || seg.type === 'travel' || seg.type === 'return' || seg.type === 'break') {
          timeStr = seg.timeRange ? String(seg.timeRange).split(' - ')[1] : null;
        } else if (seg.type === 'attraction') {
          timeStr = seg.visitTime ? String(seg.visitTime).split(' - ')[1] : null;
        } else if (seg.type === 'checkin') {
          timeStr = seg.time ? String(seg.time).split(' - ')[0] : null;
        }

        const normalized = timeStr?.split('(')[0]?.trim();
        if (normalized) {
          const strict = this.parseDisplayTimeMinutesStrict(normalized);
          if (strict !== null) return strict;
        }
        return 1440;
      };

      nonCtaSegments.sort((a: any, b: any) => {
        const aStart = getSegMinutes(a);
        const bStart = getSegMinutes(b);
        const diff = aStart - bStart;
        if (diff !== 0) return diff;

        const aEnd = getSegEndMinutes(a);
        const bEnd = getSegEndMinutes(b);
        const endDiff = aEnd - bEnd;
        if (endDiff !== 0) return endDiff;

 // Same-minute tie-break for dirty overlap data:
 // if travel starts from an attraction location at the exact same minute,
 // show the attraction first, then departure travel.
        if (a?.type === 'travel' && b?.type === 'attraction') {
          const aFrom = normalizeName(a?.from);
          const aTo = normalizeName(a?.to);
          const bName = normalizeName(b?.name);

          if (aFrom.length > 0 && bName.length > 0 && aFrom === bName) {
            return 1;
          }
          if (aTo.length > 0 && bName.length > 0 && aTo === bName) {
            return -1;
          }
        }

        if (a?.type === 'attraction' && b?.type === 'travel') {
          const bFrom = normalizeName(b?.from);
          const bTo = normalizeName(b?.to);
          const aName = normalizeName(a?.name);

          if (bFrom.length > 0 && aName.length > 0 && bFrom === aName) {
            return -1;
          }
          if (bTo.length > 0 && aName.length > 0 && bTo === aName) {
            return 1;
          }
        }

        return (typeOrder[a.type] ?? 99) - (typeOrder[b.type] ?? 99);
      });

 // Step 3: splice each CTA back in right after its reference segment.
 // Process in reverse anchorIndex order so earlier insertions don't shift later positions.
      const sortedCtaEntries = [...ctaEntries].reverse();
      for (const { cta, afterSegmentRef } of sortedCtaEntries) {
 let insertAt = nonCtaSegments.length; // default: append
        if (afterSegmentRef !== null) {
          const refIdx = nonCtaSegments.indexOf(afterSegmentRef);
          if (refIdx !== -1) {
            insertAt = refIdx + 1;
          }
        }
        nonCtaSegments.splice(insertAt, 0, cta);
      }

 // Replace segments in-place with the correctly ordered result.
      segments.length = 0;
      segments.push(...nonCtaSegments);

 // In hotel-first flows, place start before check-in
 // so the sequence reads: travel to hotel -> Start your Journey -> checkin.
      const getSegmentStartMinutes = (seg: any): number | null => {
        if (!seg) return null;

        if (seg.type === 'start' || seg.type === 'travel' || seg.type === 'return' || seg.type === 'break') {
          if (seg.timeRange) {
            const start = String(seg.timeRange).split(' - ')[0]?.trim();
            return start ? this.timeToMinutes(start) : null;
          }
          return null;
        }

        if (seg.type === 'attraction') {
          if (seg.visitTime) {
            const start = String(seg.visitTime).split(' - ')[0]?.trim();
            return start ? this.timeToMinutes(start) : null;
          }
          return null;
        }

        if (seg.type === 'checkin') {
          if (seg.time) {
            const start = String(seg.time).split(' - ')[0]?.trim();
            return start ? this.timeToMinutes(start) : null;
          }
          return null;
        }

        return null;
      };

      const routeHotelNameForDay = getRouteHotelName();
      const routeHotelNameNormalized = normalizeName(routeHotelNameForDay);

 // Final response-level sanitizer: prevent excluded hotspots and no-op travels from leaking.
      const excludedIds = new Set<number>(
        Array.isArray((route as any)?.excluded_hotspot_ids)
          ? (route as any).excluded_hotspot_ids
              .map((id: any) => Number(id))
              .filter((id: number) => Number.isFinite(id) && id > 0)
          : [],
      );
      const excludedNames = new Set<string>();
      for (const hid of excludedIds.values()) {
        const m = hotspotMap.get(hid as any);
        const n = this.normalizePlaceLabel((m as any)?.hotspot_name || '');
        if (n) excludedNames.add(n);
      }
      const textMentionsExcluded = (...values: any[]): boolean => {
        const hay = this.normalizePlaceLabel(values.filter(Boolean).join(' '));
        if (!hay) return false;
        for (const n of excludedNames.values()) {
          if (n && hay.includes(n)) return true;
        }
        return false;
      };
      const sanitizeSegments = (rows: any[]): any[] => {
        const filtered = (Array.isArray(rows) ? rows : []).filter((seg: any) => {
          const type = String(seg?.type || '').toLowerCase();
          if (type === 'attraction') {
            const sid = Number(seg?.hotspotId ?? seg?.locationId ?? 0);
            if (sid > 0 && excludedIds.has(sid)) return false;
            if (textMentionsExcluded(seg?.name, seg?.text, seg?.description)) return false;
            return true;
          }
          if (type === 'hotspot') {
            if (textMentionsExcluded(seg?.anchorFrom, seg?.anchorTo, seg?.text, seg?.name)) return false;
            return true;
          }
          if (type === 'travel') {
            if (textMentionsExcluded(seg?.from, seg?.to, seg?.fromName, seg?.toName, seg?.displayFromName, seg?.displayToName, seg?.text, seg?.name)) return false;
            if (this.isGenericHotelLabel(seg?.from) && this.isGenericHotelLabel(seg?.to)) return false;
            if (this.isSamePlaceLike(seg?.from, seg?.to)) return false;
            return true;
          }
          return true;
        });
        return filtered;
      };
      segments.splice(0, segments.length, ...sanitizeSegments(segments));

      const refreshedStartIndex = segments.findIndex((seg: any) => seg?.type === 'start');
      const refreshedCheckinIndex = segments.findIndex((seg: any) => seg?.type === 'checkin');

      const firstHotelDepartureTravel = segments.find((seg: any) => {
        if (seg?.type !== 'travel') return false;
        const fromNormalized = normalizeName(seg?.from);
        const toNormalized = normalizeName(seg?.to);

        return (
          routeHotelNameNormalized.length > 0 &&
          fromNormalized === routeHotelNameNormalized &&
          toNormalized !== routeHotelNameNormalized
        );
      });

      const checkinStartMins =
        refreshedCheckinIndex >= 0 ? getSegmentStartMinutes(segments[refreshedCheckinIndex]) : null;
      const firstHotelDepartureStartMins = getSegmentStartMinutes(firstHotelDepartureTravel);

      const isHotelFirstFlow =
        refreshedCheckinIndex >= 0 &&
        !!firstHotelDepartureTravel &&
        checkinStartMins !== null &&
        firstHotelDepartureStartMins !== null &&
        checkinStartMins <= firstHotelDepartureStartMins;

      if (isHotelFirstFlow && refreshedStartIndex >= 0 && refreshedStartIndex < refreshedCheckinIndex) {
        const [startSegment] = segments.splice(refreshedStartIndex, 1);
        const refreshedCheckinIndex = segments.findIndex((seg: any) => seg?.type === 'checkin');

        if (refreshedCheckinIndex >= 0) {
 // Insert START before CHECKIN
          segments.splice(refreshedCheckinIndex, 0, startSegment);
        } else {
          segments.unshift(startSegment);
        }
      }

      this.normalizeConfirmedTravelLabelsFromSequence(
        segments,
        routeHotelNameForDay,
        fixedTransferLabels,
      );
      segments.splice(0, segments.length, ...sanitizeSegments(segments));

 // Ensure timeline never moves backward when source rows contain overlaps/reversed ranges.
      if (route.vehicle_usage === 'STANDBY') {
        const start = this.formatTime(route.route_start_time as any);
        const end = this.formatTime(route.route_end_time as any);
        const ownTransfer = String(route.location_name ?? '').trim().toLowerCase() !== String(route.next_visiting_location ?? '').trim().toLowerCase();
        segments.splice(0, segments.length, {
          type: 'break', location: ownTransfer
            ? `No Vehicle — Own transport: ${route.location_name} → ${route.next_visiting_location}`
            : 'No Vehicle — Free day / own arrangements',
          duration: ownTransfer ? '' : start && end ? this.formatDurationFromDisplayRange(start, end) ?? '' : '',
          timeRange: ownTransfer ? null : start && end ? this.orderedTimeRange(start, end) : null,
        });
        // Guests arrange their own arrival; don't fabricate a check-in time.
        const stay = routeHotelMap.get(route.itinerary_route_ID);
        if (ownTransfer && itineraryPreference === 3 && stay?.hotel_name) {
          segments.push({ type: 'checkin', hotelName: stay.hotel_name, hotelAddress: stay.hotel_address ?? '', time: null });
        }
      }
      this.normalizeSegmentChronology(segments);

      // Sum the final visible travel rows, not the city master or vehicle tariff KM.
      // Never add the persisted sightseeing subtotal to this already-inclusive sum.
      const timelineDistance = approvedDay ? this.formatKm(approvedDay.roadKm) : route.vehicle_usage === 'STANDBY' ? '0.00 KM' : resolveTimelineDistance(
        segments,
        viaRoutesList.length > 0 ||
          !this.isSamePlaceLike(sourceName, destinationName) ||
          segments.some((segment) => segment?.type === 'attraction'),
      );

      if (proofQuoteEnabled) {
 console.log('[SegmentChronology][SORT_APPLIED][PROOF]', {
          quoteId,
          routeId: route.itinerary_route_ID,
          dayNumber: index + 1,
          totalSegments: segments.length,
          segmentOrder: segments.map((s: any) => {
            const timeStr = s.timeRange ? s.timeRange.split(' - ')[0] : 'NO-TIME';
            const label = s.type === 'travel' ? `${s.from}→${s.to}` : (s.name || s.hotelName || s.text || '');
            return `${s.type}(${timeStr})[${label}]`;
          }),
        });
      }

days.push({
  id: route.itinerary_route_ID,
  dayNumber: index + 1,
  preferHouseboats: isHouseboatDay,
  vehicle_usage: route.vehicle_usage,
  own_transport_confirmed: route.own_transport_confirmed,
  hillStationLongJourney,
  date: route.itinerary_route_date,
  locationId: Number(route.location_id || 0),
  departure:
    location?.source_location ??
    route.location_name ??
    plan.arrival_location ??
    '',
  arrival:
    location?.destination_location ??
    route.next_visiting_location ??
    plan.departure_location ??
    '',
  // Scheduled road distance must not add the already-inclusive vehicle
  // sightseeing subtotal to a city-master distance. Keep the legacy fallback
  // only for no-movement days; do not conceal an incomplete travel timeline.
  distance: timelineDistance ?? dayDistance,
  timelineDistance,
intercityDistance,
sightseeingDistance, // local sightseeing separately
      startTime: dayStartTimeText,
  endTime: dayEndTimeText,
  departureTime: this.formatTime(plan.trip_end_date_and_time as any),
  airportLeisureFitHereEligible: await canOfferAirportLeisureFitHere(this.prisma, planId, Number(route.itinerary_route_ID), routeHotspots),
  viaRoutes: viaRoutesList,
  viaSelectedHotspotIds: Array.isArray((route as any).via_selected_hotspot_ids)
    ? (route as any).via_selected_hotspot_ids : [],
 needsRebuild: false,
  excludedHotspotIds: Array.from(excludedIds.values()),
  segments: displayVenueSegments(segments,hotspotMasters,displayName),
});
    }
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'hotspot_details_lookup_and_timeline_build',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    const shouldIncludeVehicles = itineraryPreference === 2 || itineraryPreference === 3;

 // ------------------------------ VEHICLES ------------------------------
 // PHP displays vehicles directly from dvi_itinerary_plan_vendor_eligible_list
 // Each row in eligible list is already aggregated per vendor/branch/type/origin
    const rawEligibleRows = shouldIncludeVehicles
      ? await this.prisma.dvi_itinerary_plan_vendor_eligible_list.findMany({
          where: { itinerary_plan_id: planId, status: 1, deleted: 0 },
          orderBy: { itinerary_plan_vendor_eligible_ID: 'asc' },
        })
      : [];

    const eligibleGroups = new Map<string, any[]>();
    for (const eligibleRow of rawEligibleRows) {
      const offerKey = buildVehicleOfferKey(eligibleRow);
      const existingRows = eligibleGroups.get(offerKey) || [];
      existingRows.push(eligibleRow);
      eligibleGroups.set(offerKey, existingRows);
    }

    const eligibleGroupMetaByRepresentativeId = new Map<
      number,
      {
        eligibleIds: number[];
        vehicleIds: number[];
        rawRowCount: number;
      }
    >();
    let eligibleRows = Array.from(eligibleGroups.values()).map((groupRows) => {
      const representative = [...groupRows].sort(
        (a, b) =>
          Number((b as any).itineary_plan_assigned_status || 0) -
            Number((a as any).itineary_plan_assigned_status || 0) ||
          Number((a as any).itinerary_plan_vendor_eligible_ID || 0) -
            Number((b as any).itinerary_plan_vendor_eligible_ID || 0),
      )[0];
      const representativeId = Number(
        (representative as any).itinerary_plan_vendor_eligible_ID || 0,
      );
      if (representativeId > 0) {
        eligibleGroupMetaByRepresentativeId.set(representativeId, {
          eligibleIds: groupRows
            .map((row: any) => Number(row?.itinerary_plan_vendor_eligible_ID || 0))
            .filter((id: number) => id > 0),
          vehicleIds: Array.from(
            new Set(
              groupRows
                .map((row: any) => Number(row?.vehicle_id || 0))
                .filter((id: number) => id > 0),
            ),
          ),
          rawRowCount: groupRows.length,
        });
      }
      return representative;
    });

    const dedupedEligibleCount = eligibleRows.length;
    const {
      rows: activeEligibleRows,
    } = shouldIncludeVehicles
      ? await filterActiveVendorCandidateRows<any>(this.prisma, eligibleRows as any[])
      : { rows: [] as any[] };
    eligibleRows = activeEligibleRows;

    const assignedEligibleRows = activeEligibleRows.filter(
      (e) => (e as any).itineary_plan_assigned_status === 1,
    );
    const debugVehicleTrace =
      process.env.DEBUG_DVI20260594_INSERT === 'true' ||
      process.env.DEBUG_VEHICLE_DUPLICATE_TRACE === 'true';
    if (debugVehicleTrace) {
 console.log('[DETAILS_VEHICLE_ELIGIBLE_ROWS]', {
        planId,
        rawCount: rawEligibleRows.length,
        dedupedCount: dedupedEligibleCount,
        activeCount: activeEligibleRows.length,
        rows: activeEligibleRows.map((x: any) => ({
          eligibleId: Number(x.itinerary_plan_vendor_eligible_ID || 0),
          vehicleTypeId: Number(x.vehicle_type_id || 0),
          vendorVehicleTypeId: Number(x.vendor_vehicle_type_id || 0),
          vehicleId: Number(x.vehicle_id || 0),
          assignedStatus: Number(x.itineary_plan_assigned_status || 0),
          deleted: Number(x.deleted || 0),
          status: Number(x.status || 0),
        })),
      });
    }
    let kmLimitWarning: string | undefined;

 // Fetch all vehicle type names to map vehicleTypeId -> vehicleTypeName
    const vehicleTypeIds = Array.from(
      new Set(activeEligibleRows.map(r => (r as any).vehicle_type_id).filter(Boolean))
    );
    const vehicleTypes = vehicleTypeIds.length > 0
      ? await (this.prisma as any).dvi_vehicle_type.findMany({
          where: {
            vehicle_type_id: { in: vehicleTypeIds },
            deleted: 0
          },
          select: { vehicle_type_id: true, vehicle_type_title: true }
        })
      : [];

    const vehicleTypeNameMap = new Map<number, string>(
      vehicleTypes.map((vt: any) => [vt.vehicle_type_id, vt.vehicle_type_title || 'Unknown Vehicle Type'])
    );

 // Fetch vehicle details for ALL eligibles so every vendor shows day-wise breakdown on expand
    const allEligibleIds = eligibleRows
  .map((e) => Number((e as any).itinerary_plan_vendor_eligible_ID))
  .filter((id) => id > 0);

    const rawVehicleDetailsRows = allEligibleIds.length
  ? await this.prisma.$queryRawUnsafe(`
      SELECT
        itinerary_plan_vendor_vehicle_details_ID,
        itinerary_plan_vendor_eligible_ID,
        itinerary_plan_id,
        itinerary_route_id,
        itinerary_route_date,
        vehicle_type_id,
        vehicle_qty,
        vendor_id,
        vendor_vehicle_type_id,
        vehicle_id,
        vendor_branch_id,
        time_limit_id,
        kms_limit_id,
        travel_type,
        itinerary_route_location_from,
        itinerary_route_location_to,
        total_running_km,
        CAST(total_running_time AS CHAR) as total_running_time,
        total_siteseeing_km,
        CAST(total_siteseeing_time AS CHAR) as total_siteseeing_time,
        total_pickup_km,
        CAST(total_pickup_duration AS CHAR) as total_pickup_duration,
        total_drop_km,
        CAST(total_drop_duration AS CHAR) as total_drop_duration,
        total_extra_km,
        extra_km_rate,
        total_extra_km_charges,
        total_travelled_km,
        total_travelled_time,
        vehicle_rental_charges,
        vehicle_toll_charges,
        vehicle_parking_charges,
        vehicle_driver_charges,
        vehicle_permit_charges,
        before_6_am_extra_time,
        after_8_pm_extra_time,
        before_6_am_charges_for_driver,
        before_6_am_charges_for_vehicle,
        after_8_pm_charges_for_driver,
        after_8_pm_charges_for_vehicle,
        total_vehicle_amount,
        createdby,
        createdon,
        updatedon,
        status,
        deleted
      FROM dvi_itinerary_plan_vendor_vehicle_details
      WHERE itinerary_plan_id = ${planId}
        AND deleted = 0
        AND itinerary_plan_vendor_eligible_ID IN (${allEligibleIds.join(",")})
      ORDER BY itinerary_route_date ASC
    `) as any[]
  : [];

    const vehicleDetailRowsByKey = new Map<string, any>();
    for (const vehicleDetailRow of rawVehicleDetailsRows) {
      const detailKey = buildVehicleDetailKey(vehicleDetailRow);
      const existingRow = vehicleDetailRowsByKey.get(detailKey);
      if (
        !existingRow ||
        Number((vehicleDetailRow as any).itinerary_plan_vendor_vehicle_details_ID || 0) <
          Number((existingRow as any).itinerary_plan_vendor_vehicle_details_ID || 0)
      ) {
        vehicleDetailRowsByKey.set(detailKey, vehicleDetailRow);
      }
    }
    const vehicleDetailsRows = Array.from(vehicleDetailRowsByKey.values()).sort((a, b) => {
      const dateA = toSortableDateTime((a as any).itinerary_route_date);
      const dateB = toSortableDateTime((b as any).itinerary_route_date);
      if (dateA !== dateB) return dateA - dateB;
      return (
        Number((a as any).itinerary_route_id || 0) -
        Number((b as any).itinerary_route_id || 0)
      );
    });

 // Group vehicle details by eligible ID to sum KMs
    const vehicleDetailsByEligible = new Map<number, any[]>();
    const updatedKmRows = new Set<object>();
    for (const vd of vehicleDetailsRows) {
      const eligibleId = (vd as any).itinerary_plan_vendor_eligible_ID;
      if (!vehicleDetailsByEligible.has(eligibleId)) {
        vehicleDetailsByEligible.set(eligibleId, []);
      }
      const display = withApprovedRouteKm(vd, manualRouteKm.get(Number(vd.itinerary_route_id)));
      if (display !== vd) updatedKmRows.add(display);
      vehicleDetailsByEligible.get(eligibleId)!.push(display);
    }
    if (debugVehicleTrace) {
      for (const [eligibleId, rows] of vehicleDetailsByEligible.entries()) {
        const dupMap = new Map<string, number>();
        for (const row of rows) {
          const key = `${Number((row as any).itinerary_plan_vendor_eligible_ID || 0)}_${Number((row as any).itinerary_route_id || 0)}`;
          dupMap.set(key, (dupMap.get(key) || 0) + 1);
        }
        const duplicateKeys = Array.from(dupMap.entries())
          .filter(([, c]) => c > 1)
          .map(([k, c]) => ({ key: k, rowCount: c }));
 console.log('[DETAILS_VEHICLE_DETAIL_ROWS]', {
          planId,
          eligibleId,
          rawRowCount: rawVehicleDetailsRows.filter(
            (row: any) =>
              Number((row as any).itinerary_plan_vendor_eligible_ID || 0) === Number(eligibleId || 0),
          ).length,
          dedupedRowCount: rows.length,
          duplicateKeys,
        });
      }
    }
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'vehicle_details_lookup',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    const calculateVehicleKmTotals = (rows: any[]) => {
      let totalPickupKm = 0;
      let totalTravelKm = 0;
      let totalSightseeingKm = 0;
      let totalDropKm = 0;
      let routeBadgeKmTotal = 0;
      let vehicleComponentKmTotal = 0;

      for (const vd of rows) {
        const travelKm = parseFloat(String((vd as any).total_running_km || 0)) || 0;
        const sightseeingKm = parseFloat(String((vd as any).total_siteseeing_km || 0)) || 0;
        const dbTotalKm = parseFloat(String((vd as any).total_travelled_km || 0)) || 0;
        const pickupKm = parseFloat(String((vd as any).total_pickup_km || 0)) || 0;
        const dropKm = parseFloat(String((vd as any).total_drop_km || 0)) || 0;

        const expectedTotalKm = Number((pickupKm + travelKm + sightseeingKm + dropKm).toFixed(2));

        totalPickupKm += pickupKm;
        totalTravelKm += travelKm;
        totalSightseeingKm += sightseeingKm;
        totalDropKm += dropKm;
        routeBadgeKmTotal += dbTotalKm > 0 ? dbTotalKm : Number((travelKm + sightseeingKm).toFixed(2));
        vehicleComponentKmTotal += expectedTotalKm;
      }

      return {
        totalPickupKm,
        totalTravelKm,
        totalSightseeingKm,
        totalDropKm,
        routeBadgeKmTotal,
        vehicleComponentKmTotal,
      };
    };

    const routeIds = Array.from(
      new Set(
        vehicleDetailsRows
          .map((vd: any) => Number(vd.itinerary_route_id || 0))
          .filter((id: number) => id > 0),
      ),
    );

    const routeTimeRows = routeIds.length
      ? await this.prisma.dvi_itinerary_route_details.findMany({
          where: { itinerary_route_ID: { in: routeIds } },
          select: {
            itinerary_route_ID: true,
            location_id: true,
            route_start_time: true,
            route_end_time: true,
          },
        })
      : [];
    const routeTimeMap = new Map<number, { start: any; end: any }>(
      routeTimeRows.map((r: any) => [
        Number(r.itinerary_route_ID || 0),
        { start: r.route_start_time, end: r.route_end_time },
      ]),
    );

    const viaRouteRows = routeIds.length
      ? await this.prisma.dvi_itinerary_via_route_details.findMany({
          where: {
            itinerary_plan_ID: Number(planId || 0),
            itinerary_route_ID: { in: routeIds },
            status: 1,
            deleted: 0,
          },
          orderBy: { itinerary_via_route_ID: 'asc' },
          select: {
            itinerary_route_ID: true,
            itinerary_via_location_name: true,
          },
        })
      : [];
    const viaNamesByRouteId = new Map<number, string[]>();
    for (const viaRow of viaRouteRows) {
      const routeId = Number((viaRow as any).itinerary_route_ID || 0);
      if (!routeId) continue;
      const viaName = String((viaRow as any).itinerary_via_location_name || '').trim();
      if (!viaName) continue;
      if (!viaNamesByRouteId.has(routeId)) {
        viaNamesByRouteId.set(routeId, []);
      }
      viaNamesByRouteId.get(routeId)!.push(viaName);
    }

    const vehicleIds = Array.from(
      new Set(
        [
          ...eligibleRows.map((eligible: any) => Number(eligible.vehicle_id || 0)),
          ...vehicleDetailsRows.map((vd: any) => Number(vd.vehicle_id || 0)),
        ]
          .filter((id: number) => id > 0)
      ),
    );

    const vehicleMasterRows = vehicleIds.length
      ? await this.prisma.dvi_vehicle.findMany({
          where: { vehicle_id: { in: vehicleIds }, deleted: 0, status: 1 },
          select: { vehicle_id: true, registration_number: true, extra_hour_charge: true },
        })
      : [];
    const vehicleInfoMap = new Map<number, { vehicleId: number; registrationNumber: string | null; extraHourCharge: number }>(
      vehicleMasterRows.map((v: any) => [
        Number(v.vehicle_id || 0),
        {
          vehicleId: Number(v.vehicle_id || 0),
          registrationNumber: String(v.registration_number || '').trim() || null,
          extraHourCharge: Number(v.extra_hour_charge || 0),
        },
      ]),
    );
    const vehicleExtraHourRateMap = new Map<number, number>(
      vehicleMasterRows.map((v: any) => [Number(v.vehicle_id || 0), Number(v.extra_hour_charge || 0)]),
    );

    const vehicleRegistrationStateCodes = Array.from(
      new Set(
        vehicleMasterRows
          .map((vehicle: any) => String(vehicle.registration_number || '').trim())
          .filter(Boolean)
          .map((registrationNumber: string) => registrationNumber.substring(0, 2).toUpperCase())
          .filter((code: string) => code.length > 0),
      ),
    );
    const permitStates = vehicleRegistrationStateCodes.length
      ? await (this.prisma as any).dvi_permit_state.findMany({
          where: {
            state_code: { in: vehicleRegistrationStateCodes },
            deleted: 0,
            status: 1,
          },
          select: {
            state_code: true,
            state_name: true,
          },
        })
      : [];
    const permitStateByCode = new Map<string, { state_name: string | null }>(
      permitStates.map((state: any) => [
        String(state.state_code || '').trim().toUpperCase(),
        { state_name: String(state.state_name || '').trim() || null },
      ]),
    );

 // 3) Load vendor branches (for names & origin location)
    const branchIds = Array.from(
      new Set(
        eligibleRows
        .map((e) => (e as any).vendor_branch_id)
          .filter((id: number) => typeof id === 'number' && id > 0),
      ),
    );

    const branches = branchIds.length
      ? await this.prisma.dvi_vendor_branches.findMany({
          where: { vendor_branch_id: { in: branchIds }, deleted: 0 },
        })
      : [];

    const branchMap = new Map(
      branches.map((b) => [b.vendor_branch_id, b]),
    );
    const branchCityIds = Array.from(
      new Set(
        branches
          .map((branch: any) => Number(branch.vendor_branch_city || 0))
          .filter((id: number) => id > 0),
      ),
    );
    const branchCityNameMap = new Map<number, string>(
      (
        branchCityIds.length
          ? await this.prisma.dvi_cities.findMany({
              where: {
                id: { in: branchCityIds },
                deleted: 0,
              } as any,
              select: {
                id: true,
                name: true,
              },
            } as any)
          : []
      ).map((row: any) => [Number(row.id || 0), String(row.name || '').trim()]),
    );

    const slabKeySet = new Set(
      eligibleRows
        .map((e) => `${Number((e as any).vendor_id || 0)}_${Number((e as any).vendor_vehicle_type_id || 0)}`)
        .filter((k) => !k.startsWith('0_0')),
    );
    const slabWhereClauses = Array.from(slabKeySet)
      .map((k) => {
        const [vendorIdStr, vvtStr] = k.split('_');
        return `(vendor_id = ${Number(vendorIdStr)} AND vendor_vehicle_type_id = ${Number(vvtStr)})`;
      })
      .join(' OR ');

    const slabRows: Array<{
      vendor_id: number;
      vendor_vehicle_type_id: number;
      time_limit_id: number;
      time_limit_title: string | null;
      hours_limit: number;
      km_limit: number;
    }> = slabWhereClauses
      ? await this.prisma.$queryRawUnsafe(`
          SELECT vendor_id, vendor_vehicle_type_id, time_limit_id, time_limit_title, hours_limit, km_limit
          FROM dvi_time_limit
          WHERE status = 1
            AND deleted = 0
            AND (${slabWhereClauses})
          ORDER BY time_limit_id ASC
        `)
      : [];

    const slabMap = new Map<string, Array<{
      timeLimitId: number;
      title: string;
      hoursLimit: number;
      kmLimit: number;
    }>>();
    const slabInfoByTimeLimit = new Map<number, { title: string; hoursLimit: number; kmLimit: number }>();
    const maxSlabByKey = new Map<string, { timeLimitId: number; hoursLimit: number; kmLimit: number }>();
    const slabHoursById = new Map<number, number>();
    for (const slab of slabRows) {
      const slabIdNum = Number(slab.time_limit_id || 0);
      const hoursLimitNum = Number(slab.hours_limit || 0);
      if (slabIdNum > 0 && !slabHoursById.has(slabIdNum)) {
        slabHoursById.set(slabIdNum, hoursLimitNum);
      }
      const key = `${Number(slab.vendor_id || 0)}_${Number(slab.vendor_vehicle_type_id || 0)}`;
      const effectiveKmLimit = getEffectiveTimeLimitKm(slab);
      if (!slabMap.has(key)) slabMap.set(key, []);
      slabMap.get(key)!.push({
        timeLimitId: slabIdNum,
        title: String(slab.time_limit_title || '').trim() || `${Number(slab.hours_limit || 0)} HRS ${Number(slab.km_limit || 0)} KMS`,
        hoursLimit: hoursLimitNum,
        kmLimit: effectiveKmLimit,
      });
      slabInfoByTimeLimit.set(slabIdNum, {
        title: String(slab.time_limit_title || '').trim() || `${Number(slab.hours_limit || 0)} HRS ${Number(slab.km_limit || 0)} KMS`,
        hoursLimit: hoursLimitNum,
        kmLimit: effectiveKmLimit,
      });

      const existingMax = maxSlabByKey.get(key);
      const kmLimitNum = effectiveKmLimit;
      if (
        !existingMax ||
        hoursLimitNum > existingMax.hoursLimit ||
        (hoursLimitNum === existingMax.hoursLimit && kmLimitNum > existingMax.kmLimit) ||
        (hoursLimitNum === existingMax.hoursLimit && kmLimitNum === existingMax.kmLimit && slabIdNum > existingMax.timeLimitId)
      ) {
        maxSlabByKey.set(key, {
          timeLimitId: slabIdNum,
          hoursLimit: hoursLimitNum,
          kmLimit: kmLimitNum,
        });
      }
    }

    const kmsLimitIds = Array.from(
      new Set(
        vehicleDetailsRows
          .map((vd: any) => Number(vd.kms_limit_id || 0))
          .filter((id: number) => id > 0),
      ),
    );
    const kmsLimitRows = kmsLimitIds.length
      ? await this.prisma.dvi_kms_limit.findMany({
          where: {
            kms_limit_id: { in: kmsLimitIds },
            status: 1,
            deleted: 0,
          },
          select: {
            kms_limit_id: true,
            kms_limit_title: true,
            kms_limit: true,
          },
        })
      : [];
    const kmsLimitInfoById = new Map<number, { title: string; kmLimit: number }>(
      kmsLimitRows.map((row: any) => [
        Number(row.kms_limit_id || 0),
        {
          title: String(row.kms_limit_title || '').trim() || `${Number(row.kms_limit || 0)} KMS`,
          kmLimit: Number(row.kms_limit || 0),
        },
      ]),
    );

    const parseTimeToSeconds = (value: any): number | null => {
      if (!value) return null;
      if (value instanceof Date) {
        return value.getUTCHours() * 3600 + value.getUTCMinutes() * 60 + value.getUTCSeconds();
      }
      const text = String(value).trim();
      if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) return null;
      const parts = text.split(':').map((x) => Number(x || 0));
      return (Number(parts[0] || 0) * 3600) + (Number(parts[1] || 0) * 60) + Number(parts[2] || 0);
    };

    const getExtraHourBreakupForRow = (vd: any): { count: number; rate: number; charge: number } => {
      const totalTimeSecondsDirect = parseTimeToSeconds(vd.total_travelled_time);
      const totalTimeSecondsFromParts =
        (parseTimeToSeconds(vd.total_pickup_duration) || 0) +
        (parseTimeToSeconds(vd.total_running_time) || 0) +
        (parseTimeToSeconds(vd.total_siteseeing_time) || 0) +
        (parseTimeToSeconds(vd.total_drop_duration) || 0);
      const totalTimeSeconds =
        totalTimeSecondsDirect !== null
          ? totalTimeSecondsDirect
          : (totalTimeSecondsFromParts > 0 ? totalTimeSecondsFromParts : null);
      if (totalTimeSeconds === null) return { count: 0, rate: 0, charge: 0 };
      const serviceHours = totalTimeSeconds / 3600;

      const slabHours = Number(slabHoursById.get(Number(vd.time_limit_id || 0)) || 0);
      const rate = Number(vehicleExtraHourRateMap.get(Number(vd.vehicle_id || 0)) || 0);
      if (slabHours <= 0 || rate <= 0 || serviceHours <= slabHours) return { count: 0, rate, charge: 0 };
      const count = Math.max(0, Math.ceil((serviceHours - slabHours) * 2) / 2);
      return { count, rate, charge: count * rate };
    };

    const tollBreakupCache = new Map<string, string[]>();
    const tollPlazaPreviewsByRow = new Map<string, TollPlazaPreview[]>();
    const tollPreviewPromises = new Map<string, Promise<TollPlazaPreview>>();
    const storedRouteIdByRoute = new Map<number, number>(
      routeTimeRows.map(r => [Number(r.itinerary_route_ID), Number(r.location_id || 0)]),
    );
    const getTollBreakupForRow = async (eligible: any, vd: any): Promise<string[]> => {
      const routeId = Number((vd as any).itinerary_route_id || 0);
      const vehicleTypeId = Number((vd as any).vehicle_type_id || 0);
      const cacheKey = String((vd as any).itinerary_plan_vendor_vehicle_details_ID);
      if (!routeId || !vehicleTypeId) return [];
      if (tollBreakupCache.has(cacheKey)) return tollBreakupCache.get(cacheKey) || [];

      const viaRows = await (this.prisma as any).dvi_itinerary_via_route_details.findMany({
        where: {
          itinerary_plan_ID: Number(planId || 0),
          itinerary_route_ID: routeId,
          status: 1,
          deleted: 0,
        },
        orderBy: { itinerary_via_route_ID: 'asc' },
        select: { itinerary_via_location_name: true },
      });

      const viaRouteNames = viaRows
        .map((r: any) => String(r?.itinerary_via_location_name || '').trim())
        .filter(Boolean);

      const routeToll = await calculateRouteTollCharges(
        this.prisma,
        vehicleTypeId,
        String((vd as any).itinerary_route_location_from || ''),
        String((vd as any).itinerary_route_location_to || ''),
        viaRouteNames,
      );

      const routeFrom = String((vd as any).itinerary_route_location_from || '').trim();
      const routeTo = String((vd as any).itinerary_route_location_to || '').trim();
      const routePairLabel = `${routeFrom} → ${routeTo}`;
      const storedToll = Number((vd as any).vehicle_toll_charges || 0);
      const computedBreakupTotal = Number((routeToll.breakup || []).reduce((sum: number, item: any) => {
        return sum + Number(item?.charge || 0);
      }, 0));

      let breakupForDisplay = (routeToll.breakup || []).map((item: any) => ({
        label: String(item?.label || '').includes('→') ? String(item?.label || '').trim() : routePairLabel,
        charge: Number(item?.charge || 0),
      }));
      if (
        Number.isFinite(storedToll) && storedToll >= 0 &&
        (breakupForDisplay.length === 0 || Math.abs(computedBreakupTotal - storedToll) > 0.01)
      ) {
        breakupForDisplay = [{ label: routePairLabel, charge: storedToll }];
      }

      // Reference-only, independent of the saved billing split and amount.
      if (process.env.DVI_TOLL_BREAKUP_PLAZA_PREVIEW === 'true' &&
          (viewerRole === undefined || canViewItineraryCostBreakdown(viewerRole)) &&
          routeFrom && routeTo) {
        const stops = [routeFrom, ...viaRouteNames, routeTo];
        const previews: TollPlazaPreview[] = [];
        for (let i = 1; i < stops.length; i++) {
          const from = stops[i - 1], to = stops[i];
          if (from.toLowerCase() === to.toLowerCase()) continue;
          const preferredId = stops.length === 2 ? storedRouteIdByRoute.get(routeId) : undefined;
          const day = serviceDay((vd as any).itinerary_route_date);
          const key = JSON.stringify([from, to, day, vehicleTypeId, preferredId]);
          let pending = tollPreviewPromises.get(key);
          if (!pending) {
            pending = previewStoredRoutePlazas(this.prisma, from, to, day, vehicleTypeId, preferredId);
            tollPreviewPromises.set(key, pending);
          }
          previews.push(await pending);
        }
        if (previews.length) tollPlazaPreviewsByRow.set(cacheKey, previews);
      }

      const uniqueFormatted = breakupForDisplay
        .map((item) => `${item.label} - ₹ ${Number(item.charge || 0).toFixed(2)}`)
        .filter(Boolean);

      tollBreakupCache.set(cacheKey, uniqueFormatted);
      return uniqueFormatted;
    };

    const tollBreakupByRouteId = new Map<string, string[]>();
    const tollBreakupTasks: Promise<void>[] = [];
    for (const eligible of eligibleRows) {
      const eligibleId = Number((eligible as any).itinerary_plan_vendor_eligible_ID || 0);
      const dayWiseDetailsForEligible = vehicleDetailsByEligible.get(eligibleId) || [];
      const uniqueDayRows = dayWiseDetailsForEligible;

      for (const vd of uniqueDayRows) {
        tollBreakupTasks.push((async () => {
          const routeId = Number((vd as any).itinerary_route_id || 0);
          const cacheKey = String((vd as any).itinerary_plan_vendor_vehicle_details_ID);
          if (!routeId || tollBreakupByRouteId.has(cacheKey)) return;
          tollBreakupByRouteId.set(cacheKey, await getTollBreakupForRow(eligible, vd));
        })());
      }
    }
    if (tollBreakupTasks.length > 0) {
      await Promise.all(tollBreakupTasks);
    }

    const parkingBreakupRows = routeIds.length
      ? await this.prisma.$queryRawUnsafe(`
          SELECT
            pc.itinerary_route_ID AS itinerary_route_id,
            pc.vehicle_type AS vehicle_type_id,
            pc.hotspot_ID AS hotspot_id,
            COALESCE(hp.hotspot_name, '') AS hotspot_name,
            pc.parking_charges_amt AS parking_charge
          FROM dvi_itinerary_route_hotspot_parking_charge pc
          LEFT JOIN dvi_hotspot_place hp
            ON hp.hotspot_ID = pc.hotspot_ID
          WHERE pc.itinerary_plan_ID = ${planId}
            AND pc.deleted = 0
            AND pc.status = 1
            AND pc.itinerary_route_ID IN (${routeIds.join(",")})
          ORDER BY pc.itinerary_route_ID ASC, pc.vehicle_type ASC, pc.hotspot_ID ASC
        `) as any[]
      : [];

    const parkingBreakupByRouteId = new Map<string, string[]>();
    for (const row of parkingBreakupRows) {
      const routeId = Number((row as any).itinerary_route_id || 0);
      const vehicleTypeId = Number((row as any).vehicle_type_id || 0);
      if (!routeId || !vehicleTypeId) continue;

      const hotspotId = Number((row as any).hotspot_id || 0);
      const hotspotName = String((row as any).hotspot_name || '').trim();
      const charge = Number((row as any).parking_charge || 0);
      if (charge <= 0) continue;

      const key = `${routeId}_${vehicleTypeId}`;
      const formatted = `${hotspotName || `Hotspot #${hotspotId}`} - ₹ ${charge.toFixed(2)}`;
      const existing = parkingBreakupByRouteId.get(key) || [];
      if (!existing.includes(formatted)) {
        parkingBreakupByRouteId.set(key, [...existing, formatted]);
      }
    }

 // Build vehicles array directly from eligible list (like PHP does)
    const allVehicles: ItineraryVehicleRowDto[] = activeEligibleRows.map((eligible) => {
      const branchId = (eligible as any).vendor_branch_id ?? 0;
      const branch = branchMap.get(branchId) || null;
      const branchCityName = branch
        ? branchCityNameMap.get(Number((branch as any).vendor_branch_city || 0)) || ''
        : '';
      const vehicleTypeId = (eligible as any).vehicle_type_id ?? 0;
      const eligibleVehicleId = Number((eligible as any).vehicle_id || 0) || null;
      const vehicleInfo = eligibleVehicleId ? vehicleInfoMap.get(eligibleVehicleId) : undefined;
      const registrationNumber = String(vehicleInfo?.registrationNumber || '').trim();
      const vehicleRegistrationStateCode = registrationNumber
        ? registrationNumber.substring(0, 2).toUpperCase()
        : null;
      const origin = ((eligible as any).vehicle_orign ?? '').toString().trim();

      const qty = (eligible as any).total_vehicle_qty ?? 0;
      const totalAmount = (eligible as any).vehicle_grand_total ?? 0;

 // Get all charge breakdowns
      let rentalCharges = Number((eligible as any).total_rental_charges ?? 0);
      let tollCharges = Number((eligible as any).total_toll_charges ?? 0);
      let parkingCharges = Number((eligible as any).total_parking_charges ?? 0);
      let driverCharges = Number((eligible as any).total_driver_charges ?? 0);
      let permitCharges = Number((eligible as any).total_permit_charges ?? 0);
      const before6amDriver = (eligible as any).total_before_6_am_charges_for_driver ?? 0;
      const before6amVendor = (eligible as any).total_before_6_am_charges_for_vehicle ?? 0;
      const after8pmDriver = (eligible as any).total_after_8_pm_charges_for_driver ?? 0;
      const after8pmVendor = (eligible as any).total_after_8_pm_charges_for_vehicle ?? 0;
      let extraHourCharge = 0;

 // Calculate aggregated KMs from day-wise vehicle details
      const eligibleId = eligible.itinerary_plan_vendor_eligible_ID;
      const groupedVehicleMeta = eligibleGroupMetaByRepresentativeId.get(
        Number(eligibleId || 0),
      );
      const groupedVehicleIds = groupedVehicleMeta?.vehicleIds || [];
      const groupedVehicleNumbers = Array.from(
        new Set(
          groupedVehicleIds
            .map((vehicleId) => String(vehicleInfoMap.get(vehicleId)?.registrationNumber || '').trim())
            .filter(Boolean),
        ),
      );
      const dayWiseDetails = vehicleDetailsByEligible.get(eligibleId) || [];
      const hasLocalDays = dayWiseDetails.some((vd: any) => Number((vd as any).travel_type || 0) === 1);
      const hasOutstationDays = dayWiseDetails.some((vd: any) => Number((vd as any).travel_type || 0) === 2);
      const localTrip = hasLocalDays && !hasOutstationDays;
      const mixedTrip = hasLocalDays && hasOutstationDays;
      const selectedTimeLimitId = dayWiseDetails.length
        ? Number((dayWiseDetails[0] as any).time_limit_id || 0)
        : 0;
      const slabKey = `${Number((eligible as any).vendor_id || 0)}_${Number((eligible as any).vendor_vehicle_type_id || 0)}`;
      const availableSlabs = slabMap.get(slabKey) || [];

      const vehicleKmTotals = calculateVehicleKmTotals(dayWiseDetails);
      const totalPickupKm = vehicleKmTotals.totalPickupKm;
      const totalTravelKm = vehicleKmTotals.totalTravelKm;
      const totalSightseeingKm = vehicleKmTotals.totalSightseeingKm;
      const totalDropKm = vehicleKmTotals.totalDropKm;
      const routeBadgeKmTotal = vehicleKmTotals.routeBadgeKmTotal;
      const vehicleComponentKmTotal = vehicleKmTotals.vehicleComponentKmTotal;
      const totalTravelledKm = vehicleComponentKmTotal;

      let breakdown: VehicleCostBreakdownItemDto[] | undefined;

      const outstationPackageKm =
        parseFloat(String((eligible as any).total_allowed_kms || 0)) || 0;

      const outstationDayDates = new Set(
        dayWiseDetails
          .filter((vd: any) => Number((vd as any).travel_type || 0) === 2)
          .map((vd: any) => vd.itinerary_route_date?.toISOString?.()?.split('T')[0] || '')
          .filter(Boolean),
      );

      const outstationDayCount = outstationDayDates.size;

      const configuredOutstationKmPerDay =
        parseFloat(String((eligible as any).outstation_allowed_km_per_day || 0)) || 0;

      const outstationKmPerDay =
        configuredOutstationKmPerDay > 0
          ? configuredOutstationKmPerDay
          : outstationPackageKm > 0 && outstationDayCount > 0
            ? outstationPackageKm / outstationDayCount
            : 250;

      const packageLabel = mixedTrip
        ? 'Mixed'
        : localTrip
          ? 'Local'
          : (outstationPackageKm > 0 ? `Outstation - ${outstationPackageKm} KM Package` : 'Outstation');
 // Build day-wise pricing breakdown from vehicle details
 // Build day-wise pricing breakdown from vehicle details
 // KMS per day: pickup, running, siteseeing, drop, and computed total.
      const dayWisePricing: VehicleDayWisePricingDto[] = [];
      const dayWiseMap = new Map<string, any>();

      const parseDurationToMinutes = (value: any): number => {
        const seconds = parseTimeToSeconds(value);
        if (seconds === null) return 0;
        return Math.max(0, Math.round(seconds / 60));
      };

      for (const vd of dayWiseDetails) {
        const dateStr = (vd as any).itinerary_route_date?.toISOString?.()?.split('T')[0] || '';
        if (!dateStr) continue;

        if (!dayWiseMap.has(dateStr)) {
          dayWiseMap.set(dateStr, {
            date: dateStr,
            locations: [],
            routeSequence: [],
            rental: 0,
            toll: 0,
            parking: 0,
            driver: 0,
            permit: 0,
            extraHourCount: 0,
            extraHourRate: 0,
            extraHour: 0,
            extraKms: 0,
            extraKm: 0,
            travelType: '',
            timeLimitId: 0,
            chargeableTimeLimitId: 0,
            kmsLimitId: 0,
            slabTitle: '',
            chargeableSlabTitle: '',
            originalSlabTitle: '',
            slabUpgraded: false,
            packageTitle: '',
            slabHoursLimit: 0,
            slabKmLimit: 0,
            packageKmLimit: 0,
            pickupKms: 0,
            pickupDurationMinutes: 0,
            dropKms: 0,
            dropDurationMinutes: 0,
 travelKms: 0, // running_km per day
            travelDurationMinutes: 0,
 sightseeingKms: 0, // siteseeing_km per day
            sightseeingDurationMinutes: 0,
            totalDurationMinutes: 0,
            tollBreakupText: [],
            tollPlazaPreviews: [],
            parkingBreakupText: [],
 totalKms: 0 // pickup + running + sightseeing + drop per day
          });
        }

        const dayData = dayWiseMap.get(dateStr);
        const rowRouteId = Number((vd as any).itinerary_route_id || 0);
        const fromLocation = String((vd as any).itinerary_route_location_from || '').trim();
        const toLocation = String((vd as any).itinerary_route_location_to || '').trim();
        const viaNames = viaNamesByRouteId.get(rowRouteId) || [];
        const rowRouteSequence = [fromLocation, ...viaNames, toLocation].filter(Boolean);

        if (rowRouteSequence.length) {
          if (!Array.isArray(dayData.routeSequence)) {
            dayData.routeSequence = [];
          }
          if (!dayData.routeSequence.length) {
            dayData.routeSequence.push(...rowRouteSequence);
          } else {
            const prev = String(dayData.routeSequence[dayData.routeSequence.length - 1] || '').trim();
            const next = String(rowRouteSequence[0] || '').trim();
            if (prev && next && prev.toLowerCase() === next.toLowerCase()) {
              dayData.routeSequence.push(...rowRouteSequence.slice(1));
            } else {
              dayData.routeSequence.push(...rowRouteSequence);
            }
          }
        }

        dayData.locations.push({
          from: fromLocation,
          to: toLocation
        });
        const rawRental = parseFloat(String((vd as any).vehicle_rental_charges || 0)) || 0;
        const extraHourBreakup = getExtraHourBreakupForRow(vd);
        const dayExtraHourCharge = extraHourBreakup.charge;
        const baseRental = Math.max(0, rawRental - dayExtraHourCharge);
        const rowTravelTypeId = Number((vd as any).travel_type || 0);
        const isOutstationRow = rowTravelTypeId === 2;
        dayData.rental += baseRental;
        dayData.extraHourCount += extraHourBreakup.count;
        dayData.extraHourRate = extraHourBreakup.rate || dayData.extraHourRate;
        dayData.extraHour += dayExtraHourCharge;
        const rowExtraKms = isOutstationRow ? 0 : (parseFloat(String((vd as any).total_extra_km || 0)) || 0);
        const rowExtraKmCharges = isOutstationRow ? 0 : (parseFloat(String((vd as any).total_extra_km_charges || 0)) || 0);
        dayData.extraKms += rowExtraKms;
        dayData.extraKm += rowExtraKmCharges;
        const dayBefore6Driver = parseFloat(String((vd as any).before_6_am_charges_for_driver || 0)) || 0;
        const dayBefore6Vehicle = parseFloat(String((vd as any).before_6_am_charges_for_vehicle || 0)) || 0;
        const dayAfter8Driver = parseFloat(String((vd as any).after_8_pm_charges_for_driver || 0)) || 0;
        const dayAfter8Vehicle = parseFloat(String((vd as any).after_8_pm_charges_for_vehicle || 0)) || 0;
 // Keep day-wise totals in sync with persisted route-level billing components.
        dayData.driver += dayBefore6Driver + dayBefore6Vehicle + dayAfter8Driver + dayAfter8Vehicle;
        dayData.toll += parseFloat((vd as any).vehicle_toll_charges || 0);
        const tollBreakupText = tollBreakupByRouteId.get(String((vd as any).itinerary_plan_vendor_vehicle_details_ID)) || [];
        if (tollBreakupText.length > 0) {
          dayData.tollBreakupText = [...(dayData.tollBreakupText || []), ...tollBreakupText];
        }
        const plazaPreviews = tollPlazaPreviewsByRow.get(String((vd as any).itinerary_plan_vendor_vehicle_details_ID)) || [];
        if (plazaPreviews.length) {
          dayData.tollPlazaPreviews.push(...plazaPreviews);
        }
        const parkingBreakupText = parkingBreakupByRouteId.get(`${Number((vd as any).itinerary_route_id || 0)}_${Number((vd as any).vehicle_type_id || 0)}`) || [];
        if (parkingBreakupText.length > 0) {
          dayData.parkingBreakupText = Array.from(new Set([...(dayData.parkingBreakupText || []), ...parkingBreakupText]));
        }
        dayData.parking += parseFloat((vd as any).vehicle_parking_charges || 0);
        dayData.driver += parseFloat((vd as any).vehicle_driver_charges || 0);
        dayData.permit += parseFloat((vd as any).vehicle_permit_charges || 0);
        dayData.pickupKms += parseFloat(String((vd as any).total_pickup_km || 0)) || 0;
        const pickupDurationMinutes = parseDurationToMinutes((vd as any).total_pickup_duration);
        dayData.pickupDurationMinutes += pickupDurationMinutes;
        dayData.dropKms += parseFloat(String((vd as any).total_drop_km || 0)) || 0;
        const dropDurationMinutes = parseDurationToMinutes((vd as any).total_drop_duration);
        dayData.dropDurationMinutes += dropDurationMinutes;
        const rowTravelType = rowTravelTypeId === 2 ? 'Outstation' : 'Local';
        const rowChargeableTimeLimitId =
          Number((vd as any).chargeable_time_limit_id || (vd as any).time_limit_id || 0);
        const rowChargeableSlabTitle =
          String((vd as any).chargeable_slab_title || '').trim();
        const rowChargeableHoursLimit =
          Number((vd as any).chargeable_slab_hours_limit || 0);
        const rowChargeableKmLimit =
          Number((vd as any).chargeable_slab_km_limit || 0);
        const rowOriginalSlabTitle =
          String((vd as any).original_slab_title || '').trim();
        const rowSlabUpgraded =
          Number((vd as any).slab_upgraded || 0) === 1 ||
          (vd as any).slab_upgraded === true;

        if (!dayData.travelType) {
          dayData.travelType = rowTravelType;
        } else if (dayData.travelType !== rowTravelType) {
          dayData.travelType = 'Mixed';
        }

        const rowTimeLimitId = Number((vd as any).time_limit_id || 0);
        const rowKmsLimitId = Number((vd as any).kms_limit_id || 0);

 /**
         * Backend display rule:
         * Outstation day should show outstation KM package/limit in SLAB column,
         * not local hour-based slab.
         *
         * Example:
         * SLAB: 250 KM (Outstation)
 */
        if (rowTravelType === 'Outstation') {
          const outstationKmLimit = outstationKmPerDay;

          const outstationSlabTitle = `${Number(outstationKmLimit.toFixed(2)).toString()} KM (Outstation)`;

          dayData.slabTitle = outstationSlabTitle;
          dayData.slabKmLimit = outstationKmLimit;

          dayData.packageTitle = outstationSlabTitle;
          dayData.packageKmLimit = outstationKmLimit;

          if (!dayData.kmsLimitId && rowKmsLimitId > 0) {
            dayData.kmsLimitId = rowKmsLimitId;
          }
        } else {
          const slabInfo = slabInfoByTimeLimit.get(rowChargeableTimeLimitId || rowTimeLimitId);

          if (!dayData.timeLimitId && rowTimeLimitId > 0) {
            dayData.timeLimitId = rowTimeLimitId;
          }

          if (!dayData.chargeableTimeLimitId && rowChargeableTimeLimitId > 0) {
            dayData.chargeableTimeLimitId = rowChargeableTimeLimitId;
          }

          if (!dayData.slabTitle) {
            dayData.slabTitle = rowChargeableSlabTitle || slabInfo?.title || '';
          }
          if (!dayData.chargeableSlabTitle) {
            dayData.chargeableSlabTitle = rowChargeableSlabTitle || slabInfo?.title || '';
          }
          if (!dayData.originalSlabTitle && rowOriginalSlabTitle) {
            dayData.originalSlabTitle = rowOriginalSlabTitle;
          }
          if (rowSlabUpgraded) {
            dayData.slabUpgraded = true;
          }
          if (!dayData.slabHoursLimit) {
            dayData.slabHoursLimit = rowChargeableHoursLimit || Number(slabInfo?.hoursLimit || 0);
          }
          if (!dayData.slabKmLimit) {
            dayData.slabKmLimit = rowChargeableKmLimit || Number(slabInfo?.kmLimit || 0);
          }
          if (
            dayData.chargeableTimeLimitId > 0 &&
            rowChargeableTimeLimitId > 0 &&
            dayData.chargeableTimeLimitId !== rowChargeableTimeLimitId
          ) {
            dayData.slabTitle = 'Mixed Slabs';
            dayData.chargeableSlabTitle = 'Mixed Slabs';
          }

          const kmsLimitInfo = kmsLimitInfoById.get(rowKmsLimitId);

          if (!dayData.kmsLimitId && rowKmsLimitId > 0) {
            dayData.kmsLimitId = rowKmsLimitId;
            dayData.packageTitle = kmsLimitInfo?.title || '';
            dayData.packageKmLimit = Number(kmsLimitInfo?.kmLimit || 0);

            if (!dayData.slabTitle) {
              dayData.slabTitle = kmsLimitInfo?.title || '';
              dayData.slabKmLimit = Number(kmsLimitInfo?.kmLimit || 0);
            }
          }
        }
 // Total KM in UI is defined as pickup + travel + sightseeing + drop.
        const runningKm = parseFloat(String((vd as any).total_running_km || 0)) || 0;
        const runningDurationMinutes = parseDurationToMinutes((vd as any).total_running_time);
        const sightseeingKm = parseFloat(String((vd as any).total_siteseeing_km || 0)) || 0;
        const sightseeingDurationMinutes = parseDurationToMinutes((vd as any).total_siteseeing_time);
        const pickupKm = parseFloat(String((vd as any).total_pickup_km || 0)) || 0;
        const dropKm = parseFloat(String((vd as any).total_drop_km || 0)) || 0;
        const directTotalDurationMinutes = parseDurationToMinutes((vd as any).total_travelled_time);
        const computedTotalDurationMinutes =
          pickupDurationMinutes +
          runningDurationMinutes +
          sightseeingDurationMinutes +
          dropDurationMinutes;
        const expectedTotalKm = Number((pickupKm + runningKm + sightseeingKm + dropKm).toFixed(2));

        dayData.travelKms += runningKm;
        dayData.travelDurationMinutes += runningDurationMinutes;
        dayData.sightseeingKms += sightseeingKm;
        dayData.sightseeingDurationMinutes += sightseeingDurationMinutes;
        dayData.totalDurationMinutes +=
          directTotalDurationMinutes > 0
            ? directTotalDurationMinutes
            : computedTotalDurationMinutes;
        dayData.totalKms += expectedTotalKm;
      }

 // Convert map to array and format with day labels
      const sortedDayWiseEntries = Array.from(dayWiseMap.entries()).sort(([dateA], [dateB]) => {
        return toSortableDateTime(dateA) - toSortableDateTime(dateB);
      });
      let dayCounter = 1;
      for (const [dateStr, dayData] of sortedDayWiseEntries) {
        const date = new Date(dateStr);
        const dayName = date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
        const locations: string[] = dayData.locations.map((l: any) => l.from || '').concat(dayData.locations.map((l: any) => l.to || '')).filter((l: string) => l);
        const uniqueLocations: string[] = Array.from(new Set(locations));
        const routeSequence: string[] = Array.isArray(dayData.routeSequence) ? dayData.routeSequence.filter(Boolean) : [];
        const route: string = routeSequence.length > 0
          ? routeSequence.join(' → ')
          : (uniqueLocations.length > 1 ? `${uniqueLocations[0]} → ${uniqueLocations[uniqueLocations.length - 1]}` : (uniqueLocations[0] || ''));

        dayWisePricing.push({
          date: dateStr,
          dayLabel: `Day ${dayCounter} | ${dayName}`,
          route,
          travelType: dayData.travelType || undefined,
          timeLimitId: dayData.timeLimitId || undefined,
          chargeableTimeLimitId: dayData.chargeableTimeLimitId || dayData.timeLimitId || undefined,
          kmsLimitId: dayData.kmsLimitId || undefined,
          slabTitle: dayData.slabTitle || undefined,
          chargeableSlabTitle: dayData.chargeableSlabTitle || dayData.slabTitle || undefined,
          originalSlabTitle: dayData.originalSlabTitle || undefined,
          slabUpgraded: dayData.slabUpgraded || undefined,
          packageTitle: dayData.packageTitle || undefined,
          slabHoursLimit: dayData.slabHoursLimit || undefined,
          slabKmLimit: dayData.slabKmLimit || undefined,
          packageKmLimit: dayData.packageKmLimit || undefined,
          pickupKms: dayData.pickupKms,
          pickupDurationMinutes: dayData.pickupDurationMinutes || undefined,
          travelKms: dayData.travelKms,
          travelDurationMinutes: dayData.travelDurationMinutes || undefined,
          sightseeingKms: dayData.sightseeingKms,
          sightseeingDurationMinutes: dayData.sightseeingDurationMinutes || undefined,
          dropDurationMinutes: dayData.dropDurationMinutes || undefined,
          totalDurationMinutes: dayData.totalDurationMinutes || undefined,
          totalKms: dayData.totalKms,
          rentalCharges: dayData.rental,
          tollCharges: dayData.toll,
          tollBreakupText: dayData.tollBreakupText?.length ? dayData.tollBreakupText : undefined,
          tollPlazaPreviews: dayData.tollPlazaPreviews?.length ? dayData.tollPlazaPreviews : undefined,
          parkingCharges: dayData.parking,
          parkingBreakupText: dayData.parkingBreakupText?.length ? dayData.parkingBreakupText : undefined,
          driverCharges: dayData.driver,
          permitCharges: dayData.permit,
          extraHourCount: dayData.extraHourCount,
          extraHourRate: dayData.extraHourRate,
          extraHourCharges: dayData.extraHour,
          extraKms: dayData.extraKms,
          extraKmCharges: dayData.extraKm,
          dropKms: dayData.dropKms,
          totalCharges:
            dayData.rental +
            dayData.extraHour +
            dayData.extraKm +
            dayData.toll +
            dayData.parking +
            dayData.driver +
            dayData.permit
        });
        dayCounter++;
      }

      const dayWiseRentalTotal = dayWisePricing.reduce((s, d) => s + Number(d.rentalCharges || 0), 0);
      const dayWiseTollTotal = dayWisePricing.reduce((s, d) => s + Number(d.tollCharges || 0), 0);
      const dayWiseParkingTotal = dayWisePricing.reduce((s, d) => s + Number(d.parkingCharges || 0), 0);
      const dayWisePermitTotal = dayWisePricing.reduce((s, d) => s + Number(d.permitCharges || 0), 0);
      const dayWiseExtraHourCountTotal = dayWisePricing.reduce((s, d) => s + Number(d.extraHourCount || 0), 0);
      const dayWiseExtraHourRate = Number(dayWisePricing.find((d) => Number(d.extraHourRate || 0) > 0)?.extraHourRate || 0);
      const dayWiseExtraHourTotal = dayWisePricing.reduce((s, d) => s + Number(d.extraHourCharges || 0), 0);
      const dayWiseExtraKmChargeTotal = dayWisePricing.reduce((s, d) => s + Number(d.extraKmCharges || 0), 0);
      extraHourCharge = dayWiseExtraHourTotal;
      if (dayWiseRentalTotal > 0) {
        rentalCharges = dayWiseRentalTotal;
      }
      if (dayWiseTollTotal > 0) {
        tollCharges = dayWiseTollTotal;
      }
      if (dayWiseParkingTotal > 0) {
        parkingCharges = dayWiseParkingTotal;
      }
 // day-wise driverCharges includes the before-6AM/after-8PM driver and
 // vehicle surcharges for display. The vehicle-level driver component
 // must contain only the base vehicle_driver_charges value; the timing
 // surcharge fields are added separately below, matching PHP.
      if (dayWiseDetails.length > 0) {
        driverCharges = dayWiseDetails.reduce(
          (sum: number, vd: any) => sum + Number(vd.vehicle_driver_charges || 0),
          0,
        );
      }
      if (dayWisePermitTotal > 0) {
        permitCharges = dayWisePermitTotal;
      }
      const eligAny = eligible as any;

 // Build a breakdown list only for >0 amounts (for UI card)
      const tmp: VehicleCostBreakdownItemDto[] = [];
      const pushItem = (label: string, amount: number) => {
        if (amount > 0) {
          tmp.push({ label, amount });
        }
      };

      pushItem('Rental Charges', rentalCharges);
      pushItem('Extra Hour Charges', extraHourCharge);
      pushItem('Toll Charges', tollCharges);
      pushItem('Parking Charges', parkingCharges);
      pushItem('Driver Charges', driverCharges);
      pushItem('Permit Charges', permitCharges);
      pushItem('Before 6 AM (Driver)', before6amDriver);
      pushItem('Before 6 AM (Vehicle)', before6amVendor);
      pushItem('After 8 PM (Driver)', after8pmDriver);
      pushItem('After 8 PM (Vehicle)', after8pmVendor);

      const firstDayVd = dayWiseDetails[0];
      const lastDayVd = dayWiseDetails[dayWiseDetails.length - 1];
      const totalPickupDuration = (firstDayVd as any)?.total_pickup_duration
        ? formatHmsDuration(String((firstDayVd as any).total_pickup_duration))
        : '0 Hours 0 Min';
      const totalDropDuration = (lastDayVd as any)?.total_drop_duration
        ? formatHmsDuration(String((lastDayVd as any).total_drop_duration))
        : '0 Hours 0 Min';

      const localDayWiseDetails = dayWiseDetails.filter(
        (vd: any) => Number((vd as any).travel_type || 0) === 1,
      );
      const outstationDayWiseDetails = dayWiseDetails.filter(
        (vd: any) => Number((vd as any).travel_type || 0) === 2,
      );
      const getRouteDateKey = (vd: any): string => {
        const raw = vd?.itinerary_route_date;
        if (!raw) return '';

        if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
          return raw.toISOString().split('T')[0];
        }

        return String(raw).slice(0, 10);
      };
      const localDaysCount = new Set(
        localDayWiseDetails.map(getRouteDateKey).filter(Boolean),
      ).size;
      const outstationDaysCount = new Set(
        outstationDayWiseDetails.map(getRouteDateKey).filter(Boolean),
      ).size;
      const localAllowedKmBreakdown = Array.from(
        localDayWiseDetails.reduce((map, vd: any) => {
          const timeLimitId = Number((vd as any).time_limit_id || 0);
          const slabInfo = slabInfoByTimeLimit.get(timeLimitId);
          const key = String(timeLimitId || 'unknown');
          const allowedKm = Number(slabInfo?.kmLimit || 0);
          const existing = map.get(key) || {
            timeLimitId: timeLimitId || undefined,
            allowedKm: 0,
            days: 0,
            label: slabInfo?.title || undefined,
          };

          existing.allowedKm += allowedKm;
          existing.days += 1;
          if (!existing.label && slabInfo?.title) {
            existing.label = slabInfo.title;
          }

          map.set(key, existing);
          return map;
        }, new Map<string, { timeLimitId?: number; allowedKm: number; days: number; label?: string }>()),
      )
        .map(([, item]) => item)
        .filter((item) => item.allowedKm > 0 || item.days > 0);

 // Summary fields from eligible_list
      const noOfDays = dayWiseDetails.length || 1;
      const persistedTotalUsedKm =
        parseFloat(String((eligAny as any).total_kms || 0)) || 0;
      const computedLocalUsedKm = localDayWiseDetails.reduce((sum: number, vd: any) => {
        const pickupKm = parseFloat(String((vd as any).total_pickup_km || 0)) || 0;
        const runningKm = parseFloat(String((vd as any).total_running_km || 0)) || 0;
        const sightseeingKm = parseFloat(String((vd as any).total_siteseeing_km || 0)) || 0;
        const dropKm = parseFloat(String((vd as any).total_drop_km || 0)) || 0;
        return sum + pickupKm + runningKm + sightseeingKm + dropKm;
      }, 0);
      const computedOutstationUsedKm = outstationDayWiseDetails.reduce((sum: number, vd: any) => {
        const pickupKm = parseFloat(String((vd as any).total_pickup_km || 0)) || 0;
        const runningKm = parseFloat(String((vd as any).total_running_km || 0)) || 0;
        const sightseeingKm = parseFloat(String((vd as any).total_siteseeing_km || 0)) || 0;
        const dropKm = parseFloat(String((vd as any).total_drop_km || 0)) || 0;
        return sum + pickupKm + runningKm + sightseeingKm + dropKm;
      }, 0);
      const persistedLocalUsedKm =
        parseFloat(String((eligAny as any).total_local_km || 0)) || 0;
      const persistedOutstationUsedKm =
        parseFloat(String((eligAny as any).total_outstation_km || 0)) || 0;
      // Persisted totals still include the original sightseeing estimate.
      const localUsedKm = roundCurrency(
        persistedLocalUsedKm > 0 && !localDayWiseDetails.some(row => updatedKmRows.has(row)) ? persistedLocalUsedKm : computedLocalUsedKm,
      );
      const outstationUsedKm = roundCurrency(
        persistedOutstationUsedKm > 0 && !outstationDayWiseDetails.some(row => updatedKmRows.has(row)) ? persistedOutstationUsedKm : computedOutstationUsedKm,
      );
      const totalUsedKm = roundCurrency(
        dayWiseDetails.some(row => updatedKmRows.has(row)) ? vehicleComponentKmTotal :
          persistedTotalUsedKm > 0 ? persistedTotalUsedKm : localUsedKm + outstationUsedKm,
      );
      const totalAllowedLocalKm = parseFloat(String(eligAny.total_allowed_local_kms || 0)) || 0;
      const totalAllowedOutstationKm = parseFloat(String(eligAny.total_allowed_kms || 0)) || 0;
      const totalAllowedKm = roundCurrency(totalAllowedLocalKm + totalAllowedOutstationKm);
      const outstationAllowedKmPerDay =
        parseFloat(String((eligAny as any).outstation_allowed_km_per_day || 0)) || 0;
      const extraKmRate = parseFloat(String(eligAny.extra_km_rate || 0)) || 0;
      const localExtraKms = parseFloat(String((eligAny as any).total_extra_local_kms || 0)) || 0;
      const localExtraKmCharge =
        parseFloat(String((eligAny as any).total_extra_local_kms_charge || 0)) || 0;
      const outstationExtraKms = parseFloat(String((eligAny as any).total_extra_kms || 0)) || 0;
      const outstationExtraKmCharge =
        parseFloat(String((eligAny as any).total_extra_kms_charge || 0)) || 0;
      const extraKms = roundCurrency(localExtraKms + outstationExtraKms);
      const extraKmCharge = roundCurrency(localExtraKmCharge + outstationExtraKmCharge);
      pushItem('Local Extra KM Charges', localExtraKmCharge);
      pushItem('Outstation Extra KM Charges', outstationExtraKmCharge);
      breakdown = tmp.length ? tmp : undefined;
      const totalCostOfVehicle = rentalCharges + tollCharges + parkingCharges + driverCharges + permitCharges
        + Number(eligAny.total_before_6_am_charges_for_driver ?? 0)
        + Number(eligAny.total_before_6_am_charges_for_vehicle ?? 0)
        + Number(eligAny.total_after_8_pm_charges_for_driver ?? 0)
        + Number(eligAny.total_after_8_pm_charges_for_vehicle ?? 0)
        + extraHourCharge;
      const subtotal = roundCurrency(totalCostOfVehicle + localExtraKmCharge + outstationExtraKmCharge);
      const vehicleGstPercentage = parseFloat(String(eligAny.vehicle_gst_percentage || 0)) || 0;
      const vehicleGstAmount = parseFloat(String(eligAny.vehicle_gst_amount || 0)) || 0;
      const vendorMarginPercentage = parseFloat(String(eligAny.vendor_margin_percentage || 0)) || 0;
      const vendorMarginAmount = roundCurrency(
        ((subtotal + vehicleGstAmount) * vendorMarginPercentage) / 100,
      );
      const configuredVendorMarginGstPercentage =
        parseFloat(String(eligAny.vendor_margin_gst_percentage || 0)) || 0;
 // PHP uses the vendor-branch GST percentage when the vendor-specific
 // margin GST percentage is missing/zero.
      const vendorBranchGstPercentage =
        parseFloat(String((branch as any)?.vendor_branch_gst || 0)) || 0;
      const vendorMarginGstPercentage =
        configuredVendorMarginGstPercentage >= 1
          ? configuredVendorMarginGstPercentage
          : vendorBranchGstPercentage;
      const vendorMarginGstType = parseFloat(String(eligAny.vendor_margin_gst_type || 0)) || 0;
      const vendorMarginGstAmount =
        vendorMarginGstType === 2
          ? roundCurrency((vendorMarginAmount * vendorMarginGstPercentage) / 100)
          : 0;
const recalculatedGrandTotal = roundCurrency(
  subtotal +
  vehicleGstAmount +
  vendorMarginAmount +
  vendorMarginGstAmount,
);

// The saved eligible-row price is authoritative after Confirm Upgrade.
const savedGrandTotal = Number(totalAmount);

const grandTotal =
  Number.isFinite(savedGrandTotal) && savedGrandTotal > 0
    ? roundCurrency(savedGrandTotal)
    : recalculatedGrandTotal;

// Keep reporting the calculation discrepancy for investigation.
if (
  savedGrandTotal > 0 &&
  Math.abs(recalculatedGrandTotal - grandTotal) > 0.01
) {
  console.warn("[VEHICLE_DETAILS_PRICE_DIFFERENCE]", {
    planId,
    vehicleTypeId,
    eligibleId: eligible.itinerary_plan_vendor_eligible_ID,
    savedGrandTotal,
    recalculatedGrandTotal,
    difference: roundCurrency(recalculatedGrandTotal - grandTotal),
  });
}

      if (process.env.DEBUG_VEHICLE_KM_SUMMARY === 'true') {
 console.log('[VEHICLE_DISTANCE_SUMMARY_SOURCE]', {
          quoteId,
          planId,
          vendorEligibleId: eligible.itinerary_plan_vendor_eligible_ID,
          totalUsedKm,
          persistedTotalUsedKm,
          computedLocalUsedKm,
          computedOutstationUsedKm,
          localUsedKm,
          outstationUsedKm,
          totalAllowedLocalKm,
          totalAllowedOutstationKm,
          totalAllowedKm,
          outstationAllowedKmPerDay,
          localDaysCount,
          outstationDaysCount,
          localExtraKms,
          localExtraKmCharge,
          outstationExtraKms,
          outstationExtraKmCharge,
          extraKms,
          extraKmCharge,
        });
      }

      const rateAvailability = getVehicleRateAvailability(dayWiseDetails);
      const rateAvailabilityMessage = rateAvailability.available
        ? null
        : buildVehicleRateAvailabilityMessage(
            [String(branch?.vendor_branch_name || branchCityName || origin || '').trim()],
            vehicleTypeNameMap.get(vehicleTypeId) || 'this vehicle type',
            rateAvailability.missingRateTypes,
          );

      const vehicleResponseRow = {
        vendorName: branch?.vendor_branch_name ?? null,
        branchName: branch?.vendor_branch_name ?? null,
        vehicleOrigin:
          origin ||
          branchCityName ||
          branch?.vendor_branch_location ||
          branch?.vendor_branch_name ||
          null,
        totalQty: String(qty),
        totalAmount: totalAmount.toFixed(2),

 // IDs needed for vendor selection
        vehicleId: eligibleVehicleId,
        vehicleIds: groupedVehicleIds,
        vehicleNumber: registrationNumber || null,
        vehicleNumbers: groupedVehicleNumbers,
        availableVehicleCount:
          groupedVehicleIds.length > 0
            ? groupedVehicleIds.length
            : Math.max(1, Number(groupedVehicleMeta?.rawRowCount || 1)),
        vehicleRegistrationNumber: registrationNumber || null,
        vehicleRegistrationStateCode,
        vehicleRegistrationStateName:
          vehicleRegistrationStateCode
            ? permitStateByCode.get(vehicleRegistrationStateCode)?.state_name || null
            : null,
      vendorEligibleId:
  eligible.itinerary_plan_vendor_eligible_ID,
vendorId: Number(
  (eligible as any).vendor_id || 0,
),
vendorBranchId: Number(
  (eligible as any).vendor_branch_id || 0,
),
vendorVehicleTypeId: Number(
  (eligible as any).vendor_vehicle_type_id || 0,
),
vehicleTypeId,
vehicleTypeName:
  vehicleTypeNameMap.get(vehicleTypeId) ||
  "Unknown Vehicle Type",
isAssigned:
  (eligible as any).itineary_plan_assigned_status === 1,
        rateAvailable: rateAvailability.available,
        missingRateTypes: rateAvailability.missingRateTypes,
        rateAvailabilityMessage,
        selectedTimeLimitId,
        availableSlabs,
        localTrip,

        rentalCharges,
        tollCharges,
        parkingCharges,
        driverCharges,
        permitCharges,
        dayWisePricing,
        before6amDriver,
        before6amVendor,
        after8pmDriver,
        after8pmVendor,
        breakdown,
        packageLabel,

 // PHP summary panel fields
        totalDays: noOfDays,
        totalCostOfVehicle,
        totalPickupKm,
        totalTravelKm,
        totalSightseeingKm,
        totalPickupDuration,
        totalDropKm,
        totalDropDuration,
        totalUsedKm,
        localUsedKm,
        outstationUsedKm,
        totalAllowedLocalKm,
        totalAllowedOutstationKm,
        totalAllowedKm,
        localDaysCount,
        outstationDaysCount,
        outstationAllowedKmPerDay,
        localAllowedKmBreakdown: localAllowedKmBreakdown.length ? localAllowedKmBreakdown : undefined,
        extraKms,
        localExtraKms,
        localExtraKmCharge,
        outstationExtraKms,
        outstationExtraKmCharge,
        extraKmRate,
        extraKmCharge,
        extraHourCount: dayWiseExtraHourCountTotal,
        extraHourRate: dayWiseExtraHourRate,
        extraHourCharge,
        subtotal,
        vehicleGstPercentage,
        vehicleGstAmount,
        vendorMarginPercentage,
        vendorMarginAmount,
        vendorMarginGstPercentage,
        vendorMarginGstAmount,
        grandTotal,

 // KM columns for the UI card
        col1Distance: totalTravelKm > 0 ? `${totalTravelKm.toFixed(2)} KM` : '0.00 KM',
        col2Distance: totalSightseeingKm > 0 ? `${totalSightseeingKm.toFixed(2)} KM` : '0.00 KM',
        col3Distance: totalTravelledKm > 0 ? `${totalTravelledKm.toFixed(2)} KM` : '0.00 KM',
        col1Duration: '0 Min',
        col2Duration: '0 Min',
        col3Duration: '0 Min',
      };
      if (debugVehicleTrace) {
 console.log('[DETAILS_VEHICLE_RESPONSE_ROW]', {
          vehicleId: Number((vehicleResponseRow as any).vehicleId || 0) || null,
          vehicleNumber: String((vehicleResponseRow as any).vehicleNumber || ''),
          vehicleRegistrationStateCode: String((vehicleResponseRow as any).vehicleRegistrationStateCode || ''),
          vehicleRegistrationStateName: String((vehicleResponseRow as any).vehicleRegistrationStateName || ''),
          vehicleTypeId: Number((vehicleResponseRow as any).vehicleTypeId || 0),
          vehicleTypeName: String((vehicleResponseRow as any).vehicleTypeName || ''),
          eligibleId: Number((vehicleResponseRow as any).vendorEligibleId || 0),
          isAssigned: Boolean((vehicleResponseRow as any).isAssigned),
          dayWisePricingCount: Array.isArray((vehicleResponseRow as any).dayWisePricing)
            ? (vehicleResponseRow as any).dayWisePricing.length
            : 0,
          totalAmount: Number((vehicleResponseRow as any).totalAmount || 0),
        });
      }
      return vehicleResponseRow;
    });

    const vehicleRateAvailability: ItineraryDetailsResponseDto['vehicleRateAvailability'] = [];
    const vehiclesByTypeForRateAvailability = new Map<number, ItineraryVehicleRowDto[]>();
    for (const vehicle of allVehicles) {
      const vehicleTypeId = Number(vehicle?.vehicleTypeId || 0);
      if (!vehicleTypeId) continue;
      const rows = vehiclesByTypeForRateAvailability.get(vehicleTypeId) || [];
      rows.push(vehicle);
      vehiclesByTypeForRateAvailability.set(vehicleTypeId, rows);
    }

    for (const [vehicleTypeId, rows] of vehiclesByTypeForRateAvailability.entries()) {
      const validRows = rows.filter((row) => row.rateAvailable !== false);
      if (validRows.length > 0) continue;

      const vehicleTypeName = String(rows[0]?.vehicleTypeName || `Vehicle Type ${vehicleTypeId}`);
      const vendorNames = rows.map((row) => String(row.vendorName || '').trim()).filter(Boolean);
      const missingRateTypes = Array.from(
        new Set(rows.flatMap((row) => row.missingRateTypes || [])),
      ) as Array<'Local' | 'Outstation'>;
      vehicleRateAvailability.push({
        vehicleTypeId,
        vehicleTypeName,
        message: buildVehicleRateAvailabilityMessage(vendorNames, vehicleTypeName, missingRateTypes),
      });
    }

 // Only rate-valid vendors are eligible for display and selection. Keep the
 // no-rate information above so the UI can show a useful empty-state message.
    const vehicles: ItineraryVehicleRowDto[] = allVehicles.filter(
      (vehicle) => vehicle.rateAvailable !== false,
    );

 console.log('[DETAILS_VEHICLE_ROWS]', {
      quoteId,
      planId,
      rawEligibleCount: rawEligibleRows.length,
      activeEligibleCount: activeEligibleRows.length,
      dedupedEligibleCount,
      rawVehicleDetailCount: rawVehicleDetailsRows.length,
      dedupedVehicleDetailCount: vehicleDetailsRows.length,
      returnedVehicleCount: vehicles.length,
      filteredRateUnavailableCount: allVehicles.length - vehicles.length,
      vehicleRateAvailability,
      vehicles: allVehicles.map((responseRow: any) => {
        return {
          vehicleId: Number(responseRow?.vehicleId || 0) || null,
          vehicleNumber: String(responseRow?.vehicleNumber || ''),
          vehicleRegistrationStateCode: String(responseRow?.vehicleRegistrationStateCode || ''),
          vehicleRegistrationStateName: String(responseRow?.vehicleRegistrationStateName || ''),
          vendorEligibleId: Number(responseRow?.vendorEligibleId || 0),
          vehicleTypeId: Number(responseRow?.vehicleTypeId || 0),
          rateAvailable: responseRow?.rateAvailable !== false,
          totalAmount: Number(responseRow?.totalAmount || 0),
        };
      }),
    });
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'vehicle_mapping_and_pricing',
      startedAt: apiStartedAt,
      stepStartedAt,
    });
const persistedVehicleSelections = shouldIncludeVehicles
  ? await (
      this.prisma as any
    ).dvi_itinerary_plan_vehicle_vendor_selection.findMany({
      where: {
        itinerary_plan_id: planId,
        status: 1,
        deleted: 0,
      },
    })
  : [];

const persistedSelectionByType =
  new Map<number, any>();

for (const selection of persistedVehicleSelections) {
  persistedSelectionByType.set(
    Number(selection.vehicle_type_id || 0),
    selection,
  );
}

const requiredVehicleRowsForSelection =
  shouldIncludeVehicles
    ? await this.prisma.dvi_itinerary_plan_vehicle_details.findMany({
        where: {
          itinerary_plan_id: planId,
          status: 1,
          deleted: 0,
        },
        select: {
          vehicle_type_id: true,
          vehicle_count: true,
        },
      })
    : [];

const requiredVehicleCountByType =
  new Map<number, number>();

for (const row of requiredVehicleRowsForSelection) {
  const vehicleTypeId = Number(
    row.vehicle_type_id || 0,
  );

  if (!vehicleTypeId) continue;

  requiredVehicleCountByType.set(
    vehicleTypeId,
    (requiredVehicleCountByType.get(vehicleTypeId) || 0) +
      Number(row.vehicle_count || 0),
  );
}

const vehiclesByTypeForSelection =
  new Map<number, any[]>();

for (const vehicle of vehicles as any[]) {
  const vehicleTypeId = Number(
    vehicle?.vehicleTypeId || 0,
  );

  if (!vehicleTypeId) continue;

  const rows =
    vehiclesByTypeForSelection.get(vehicleTypeId) || [];

  rows.push(vehicle);
  vehiclesByTypeForSelection.set(
    vehicleTypeId,
    rows,
  );
}

const vehicleSelections: VehicleSelectionDto[] = [];

for (const [
  vehicleTypeId,
  rows,
] of vehiclesByTypeForSelection.entries()) {
  let assignedRows = rows.filter(
    (row: any) => row?.isAssigned === true,
  );

  // Legacy fallback remains backend-only. The frontend must never
  // decide which vendor is cheapest.
  if (!assignedRows.length && rows.length > 0) {
    const requiredCount = Math.max(
      1,
      Number(
        requiredVehicleCountByType.get(vehicleTypeId) ||
          1,
      ),
    );

    assignedRows = [...rows]
      .sort(
        (a: any, b: any) =>
          Number(
            a?.grandTotal ??
              a?.totalAmount ??
              0,
          ) -
            Number(
              b?.grandTotal ??
                b?.totalAmount ??
                0,
            ) ||
          Number(a?.vendorEligibleId || 0) -
            Number(b?.vendorEligibleId || 0),
      )
      .slice(0, requiredCount);

    for (const assignedRow of assignedRows) {
      assignedRow.isAssigned = true;
    }
  }

  const persistedSelection =
    persistedSelectionByType.get(vehicleTypeId);

  const isManualSelection =
  String(
    persistedSelection?.selection_source || "",
  ).toLowerCase() === "manual";

const persistedSelectedEligibleId = Number(
  persistedSelection?.selected_vendor_eligible_id || 0,
);

const manualAssignedRow = isManualSelection
  ? (
      assignedRows.find(
        (row: any) =>
          persistedSelectedEligibleId > 0 &&
          Number(row.vendorEligibleId || 0) ===
            persistedSelectedEligibleId,
      ) ??
      assignedRows.find(
        (row: any) =>
          Number(row.vendorId || 0) ===
            Number(persistedSelection.vendor_id || 0) &&
          Number(row.vendorBranchId || 0) ===
            Number(
              persistedSelection.vendor_branch_id || 0,
            ) &&
          Number(row.vendorVehicleTypeId || 0) ===
            Number(
              persistedSelection.vendor_vehicle_type_id || 0,
            ) &&
          Number(row.vehicleId || 0) ===
            Number(persistedSelection.vehicle_id || 0),
      )
    )
  : undefined;

  const primaryAssignedRow =
    manualAssignedRow ??
    [...assignedRows].sort(
      (a: any, b: any) =>
        Number(
          a?.grandTotal ??
            a?.totalAmount ??
            0,
        ) -
          Number(
            b?.grandTotal ??
              b?.totalAmount ??
              0,
          ) ||
        Number(a?.vendorEligibleId || 0) -
          Number(b?.vendorEligibleId || 0),
    )[0];

  vehicleSelections.push({
    vehicleTypeId,
    selectedVendorEligibleId:
      primaryAssignedRow
        ? Number(
            primaryAssignedRow.vendorEligibleId || 0,
          )
        : null,
    assignedVendorEligibleIds: assignedRows
      .map((row: any) =>
        Number(row.vendorEligibleId || 0),
      )
      .filter((id: number) => id > 0),
    selectionSource: manualAssignedRow
      ? "manual"
      : "auto",
  });
}

 // 5) Total vehicle amount for footer: sum only ASSIGNED vehicles (itineary_plan_assigned_status = 1)
 // This matches PHP behavior which filters by assigned status
    const totalVehicleAmountFromEligible = vehicles.reduce(
      (sum: number, vehicle: any) =>
        sum + (vehicle?.isAssigned
          ? money(Number(vehicle?.grandTotal || vehicle?.totalAmount || 0) * Number(vehicle?.totalQty || 1))
          : 0),
      0,
    );

    const totalVehicleAmount =
      totalVehicleAmountFromEligible > 0
        ? totalVehicleAmountFromEligible
        : vehicles.reduce(
            (sum: number, v: any) => sum + money(Number(v.grandTotal || v.totalAmount || 0) * Number(v.totalQty || 1)),
            0,
          );

 const selectedVehicleRows = (vehicles as any[]).filter(
  (vehicle: any) => vehicle?.isAssigned === true,
);

const assignedVehicleTypeIds = new Set(
  selectedVehicleRows
    .map((vehicle: any) =>
      Number(vehicle?.vehicleTypeId || 0),
    )
    .filter((vehicleTypeId: number) =>
      vehicleTypeId > 0,
    ),
);

const hasRequiredVehicleSelection =
  !shouldIncludeVehicles ||
  (
    vehiclesByTypeForSelection.size > 0 &&
    vehicleRateAvailability.length === 0 &&
    assignedVehicleTypeIds.size ===
      vehiclesByTypeForSelection.size
  );

 /**
     * KM warning should not sum every eligible vendor row.
     * It should use only the selected/assigned rows that are used for final pricing.
     *
     * If multiple selected vehicle types exist, do not multiply the same itinerary KM
     * into a fake large warning number. Use the worst selected row for warning display.
 */
    const kmWarningRowsSource = selectedVehicleRows.length > 0 ? selectedVehicleRows : (vehicles as any[]);
    const kmWarningRows = Array.from(
      kmWarningRowsSource.reduce((map, vehicle: any) => {
        const key = `${Number(vehicle?.vehicleTypeId || 0)}:${Number(vehicle?.vendorEligibleId || 0)}`;
        if (!map.has(key)) {
          map.set(key, vehicle);
        }
        return map;
      }, new Map<string, any>()),
    ).map(([, vehicle]) => vehicle);

    const selectedKmRows = kmWarningRows
      .map((vehicle: any) => {
        const localExtraKms = Number(vehicle?.localExtraKms || 0);
        const outstationExtraKms = Number(vehicle?.outstationExtraKms || 0);

        return {
          vendorEligibleId: Number(vehicle?.vendorEligibleId || 0),
          vehicleTypeId: Number(vehicle?.vehicleTypeId || 0),
          vendorName: String(vehicle?.vendorName || ''),
          totalAllowedKm: Number(vehicle?.totalAllowedKm || 0),
          totalAllowedLocalKm: Number(vehicle?.totalAllowedLocalKm || 0),
          totalAllowedOutstationKm: Number(vehicle?.totalAllowedOutstationKm || 0),
          totalUsedKm: Number(vehicle?.totalUsedKm || 0),
          localUsedKm: Number(vehicle?.localUsedKm || 0),
          outstationUsedKm: Number(vehicle?.outstationUsedKm || 0),
          localExtraKms,
          localExtraKmCharge: Number(vehicle?.localExtraKmCharge || 0),
          outstationExtraKms,
          outstationExtraKmCharge: Number(vehicle?.outstationExtraKmCharge || 0),
          extraKms: Math.max(0, localExtraKms + outstationExtraKms),
          extraKmCharge:
            Number(vehicle?.localExtraKmCharge || 0) +
            Number(vehicle?.outstationExtraKmCharge || 0),
          outstationAllowedKmPerDay: Number(vehicle?.outstationAllowedKmPerDay || 0),
          outstationDaysCount: Number(vehicle?.outstationDaysCount || 0),
          localDaysCount: Number(vehicle?.localDaysCount || 0),
          isAssigned: vehicle?.isAssigned === true,
        };
      })
      .filter(
        (row) =>
          row.totalAllowedKm > 0 ||
          row.totalUsedKm > 0 ||
          row.extraKms > 0,
      );

    const kmWarningBaseRow =
      selectedKmRows.reduce((worst, current) => {
        if (!worst) return current;

        if (current.extraKms > worst.extraKms) return current;

        const currentOverflow = Math.max(0, current.totalUsedKm - current.totalAllowedKm);
        const worstOverflow = Math.max(0, worst.totalUsedKm - worst.totalAllowedKm);

        if (currentOverflow > worstOverflow) return current;

        return worst;
      }, null as null | {
        vendorEligibleId: number;
        vehicleTypeId: number;
        vendorName: string;
        totalAllowedKm: number;
        totalAllowedLocalKm: number;
        totalAllowedOutstationKm: number;
        totalUsedKm: number;
        extraKms: number;
        extraKmCharge: number;
        localUsedKm: number;
        outstationUsedKm: number;
        localExtraKms: number;
        localExtraKmCharge: number;
        outstationExtraKms: number;
        outstationExtraKmCharge: number;
        outstationAllowedKmPerDay: number;
        outstationDaysCount: number;
        localDaysCount: number;
        isAssigned: boolean;
      });

    const totalAllowedKmFromAssigned = Number((kmWarningBaseRow?.totalAllowedKm || 0).toFixed(2));
    const totalTravelledKmFromAssigned = Number((kmWarningBaseRow?.totalUsedKm || 0).toFixed(2));
    const totalExtraKmFromAssigned = Number((kmWarningBaseRow?.extraKms || 0).toFixed(2));

    if (totalExtraKmFromAssigned > 0) {
      kmLimitWarning = `Planner warning: assigned vehicles exceed allowed KM by ${totalExtraKmFromAssigned.toFixed(2)} km (extra KM charges may apply).`;
    } else {
      kmLimitWarning = undefined;
    }

    this.logBookingRule({
      rule: 'KM_LIMIT_WARNING',
      quoteId,
      planId,
      emitted: Boolean(kmLimitWarning),
      selectedVehicleRowsCount: selectedVehicleRows.length,
      kmWarningRowsCount: selectedKmRows.length,
      selectedKmRows,
      selectedKmWarningBaseRow: kmWarningBaseRow,
      totalAllowedKm: totalAllowedKmFromAssigned,
      totalTravelledKm: totalTravelledKmFromAssigned,
      totalExtraKm: totalExtraKmFromAssigned,
    });

 // ------------------------------ COST BREAKDOWN (calculate from database) ------------------------------

 // 1. Calculate Hotel Costs with detailed breakdown
 // Filter by group_type if provided (for hotel recommendation tabs)
    const hotelRows = hotelCostOverride?.rows ?? (
      activeHotelGroupType
        ? (allHotelRows as any[]).filter((row) => Number(row?.group_type || 0) === activeHotelGroupType)
        : allHotelRows
    );

 // Exclude marker/placeholder rows from cost math.
    let costHotelRows = hotelRows.filter(
      (h) => Number((h as any).hotel_required || 0) !== 2,
    );

 // Total room cost (excluding meals initially)
    let totalRoomCost = 0;
    let totalAmenitiesCost = 0;
    let extraBedCost = 0;
    let childWithBedCost = 0;
    let childWithoutBedCost = 0;
    let totalMealCost = 0;
    let hotelListTotal = 0;
    let hotelRoomBaseCost = 0;
    let hotelRoomGstCost = 0;
    let hotelMarginCost = 0;
    let hotelMarginGstCost = 0;
    let hotelMealPlanCost = 0;
    let hotelMealPlanGstCost = 0;
    let tboMapFallbackDinnerCost = 0;
    let tboMapFallbackDinnerRates = new Set<number>();
    let roomRatePerNight = 0;
    let oneNightRoomCost = 0;

    const parseHotelSnapshot = (row: any): Record<string, any> => {
      const raw = row?.selected_price_snapshot;
      if (raw && typeof raw === 'object') return raw;
      if (typeof raw === 'string' && raw.trim()) {
        try {
          const parsed = JSON.parse(raw);
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      }
      return {};
    };
    const readTboMapFallbackDinnerCost = (row: any): number => {
      const snapshot = parseHotelSnapshot(row);
      const provider = String(
        row?.hotel_provider ?? row?.provider ?? snapshot?.provider ?? '',
      ).trim().toLowerCase();
      if (provider && provider !== 'tbo') return 0;
      const applied = (
        row?.tboMapFallbackApplied === true ||
        snapshot?.tboMapFallbackApplied === true
      );
      if (!applied) return 0;
      const amount = Number(
        row?.tboMapFallbackDinnerTotal ??
        snapshot?.tboMapFallbackDinnerTotal ??
        row?.hotel_dinner_cost ??
        row?.total_hotel_meal_plan_cost ??
        snapshot?.totalHotelMealPlanCost ??
        snapshot?.hotelMealPlanCost ??
        0,
      );
      return Number.isFinite(amount) && amount > 0 ? amount : 0;
    };
    const readTboMapFallbackDinnerRate = (row: any): number => {
      const snapshot = parseHotelSnapshot(row);
      const provider = String(
        row?.hotel_provider ?? row?.provider ?? snapshot?.provider ?? '',
      ).trim().toLowerCase();
      if (provider && provider !== 'tbo') return 0;
      const applied = (
        row?.tboMapFallbackApplied === true ||
        snapshot?.tboMapFallbackApplied === true
      );
      if (!applied) return 0;
      const rate = Number(
        row?.tboMapFallbackDinnerRate ??
        row?.tboMapFallbackDinnerPerPerson ??
        snapshot?.tboMapFallbackDinnerRate ??
        snapshot?.tboMapFallbackDinnerPerPerson ??
        0,
      );
      return Number.isFinite(rate) && rate > 0 ? rate : 0;
    };

    // Fallback rows carry both a per-night supplement and a full logical-stay
    // supplement. Hotel details can contain one row per route night, so do
    // not add a full-stay amount once for every route row.
    const readTboMapFallbackDinnerPerNight = (row: any): number => {
      const snapshot = parseHotelSnapshot(row);
      const provider = String(
        row?.hotel_provider ?? row?.provider ?? snapshot?.provider ?? '',
      ).trim().toLowerCase();
      if (provider && provider !== 'tbo') return 0;
      const applied = row?.tboMapFallbackApplied === true || snapshot?.tboMapFallbackApplied === true;
      if (!applied) return 0;
      const amount = Number(row?.tboMapFallbackDinnerPerNight ?? snapshot?.tboMapFallbackDinnerPerNight ?? 0);
      return Number.isFinite(amount) && amount > 0 ? amount : 0;
    };
    const fallbackDinnerIdentity = (row: any): string => {
      const snapshot = parseHotelSnapshot(row);
      return String(
        row?.authoritativeStayKey ?? snapshot?.authoritativeStayKey ??
        row?.selectionKey ?? row?.selected_rate_option_id ??
        [
          row?.hotel_provider ?? row?.provider ?? snapshot?.provider ?? '',
          row?.hotel_code ?? row?.hotelCode ?? snapshot?.hotelCode ?? '',
          row?.room_type ?? row?.roomType ?? snapshot?.roomType ?? '',
          row?.meal_plan ?? row?.mealPlan ?? snapshot?.mealPlan ?? '',
          row?.hotel_check_in_date ?? row?.checkInDate ?? snapshot?.checkInDate ?? '',
          row?.hotel_check_out_date ?? row?.checkOutDate ?? snapshot?.checkOutDate ?? '',
        ].join('|'),
      ).trim();
    };
    const fallbackDinnerDate = (row: any): string => {
      const snapshot = parseHotelSnapshot(row);
      return String(row?.itinerary_route_date ?? row?.routeDate ?? row?.date ?? snapshot?.date ?? '').slice(0, 10);
    };
    const addTboMapFallbackDinnerCost = (
      current: number,
      row: any,
      rowMultiplier: number,
      seenStayKeys: Set<string>,
      seenNightKeys: Set<string>,
    ): number => {
      const snapshot = parseHotelSnapshot(row);
      const applied = row?.tboMapFallbackApplied === true || snapshot?.tboMapFallbackApplied === true;
      if (!applied) return current;
      const perNight = readTboMapFallbackDinnerPerNight(row);
      const total = readTboMapFallbackDinnerCost(row);
      const identity = fallbackDinnerIdentity(row);
      const date = fallbackDinnerDate(row);
      const pricingScope = String(snapshot?.pricingScope || '').trim().toUpperCase();
      const hasLogicalStaySnapshot = pricingScope !== 'ROUTE_NIGHT' &&
        Array.isArray(snapshot?.nightlyRates) && snapshot.nightlyRates.length > 1;
      if (hasLogicalStaySnapshot && total > 0) {
        if (seenStayKeys.has(identity)) return current;
        seenStayKeys.add(identity);
        return current + total * rowMultiplier;
      }
      if (perNight > 0 && date) {
        const nightKey = `${identity}|${date}`;
        if (seenNightKeys.has(nightKey)) return current;
        seenNightKeys.add(nightKey);
        return current + perNight * rowMultiplier;
      }
      if (seenStayKeys.has(identity)) return current;
      seenStayKeys.add(identity);
      return current + (total > 0 ? total : perNight) * rowMultiplier;
    };
    const legacyFallbackDinnerStayKeys = new Set<string>();
    const legacyFallbackDinnerNightKeys = new Set<string>();

    costHotelRows.forEach(h => {
 // An early-morning hotel check-in blocks the room from the previous
 // night. The stored hotel amount is the normal stay amount, so the
 // extra-payment flow must bill one additional room night.
      const earlyCheckInBillingMultiplier =
        Boolean(confirmedPlan) &&
        Number((h as any).early_checkin || 0) === 1 &&
        Number((h as any).early_checkin_extra_payment_applicable || 0) === 1
          ? 2
          : 1;
      const detailedRoomCost =
        Number(h.total_room_cost || 0) +
        Number(h.hotel_margin_rate || 0) +
        Number(h.total_room_gst_amount || 0) +
        Number(h.hotel_margin_rate_tax_amt || 0);
      const fallbackRoomCost = Number(h.total_hotel_cost || 0);
      const rowMultiplier = earlyCheckInBillingMultiplier;

      // A hotel selection stores the authoritative current rate separately
      // from the legacy room-cost columns. Those columns may still represent
      // the previous auto-selection, which made the details summary disagree
      // with the hotel list and revert after a page refresh.
      const persistedSelectedTotal = Number((h as any).selected_total_price || 0);
      const hasPersistedSelectedTotal = Number.isFinite(persistedSelectedTotal) && persistedSelectedTotal > 0;
      if (hasPersistedSelectedTotal) {
        // STAAH persists selected_total_price as the single-room/night value,
        // while selected_price_snapshot.totalPrice contains the authoritative
        // selected total for the requested room occupancy. Use the snapshot
        // total when it is available so a two-room itinerary is not priced as
        // one room after the page is reloaded.
        let selectedTotalForStay = persistedSelectedTotal;
        if (String((h as any).hotel_provider || '').trim().toLowerCase() === 'staah') {
          try {
            const snapshot = typeof (h as any).selected_price_snapshot === 'string'
              ? JSON.parse((h as any).selected_price_snapshot)
              : (h as any).selected_price_snapshot;
            const snapshotTotal = Number(snapshot?.totalPrice ?? snapshot?.totalStayPrice ?? 0);
            if (Number.isFinite(snapshotTotal) && snapshotTotal > 0) {
              selectedTotalForStay = snapshotTotal;
            }
          } catch {
            // Keep the persisted selected total when the optional snapshot is invalid.
          }
        }
        const selectedAmount = hotelStayTotal({
          ...h,
          totalStayPrice: selectedTotalForStay,
          selected_total_price: selectedTotalForStay,
          pricePerNight: (h as any).selected_price_per_night || (h as any).price_per_night,
        }, 1) * rowMultiplier;
        let selectedBaseAmount = 0;
        let selectedExtraBedAmount = 0;
        let selectedChildWithBedAmount = 0;
        let selectedChildWithoutBedAmount = 0;
        let selectedSnapshotMarginAmount = 0;
        try {
          const snapshot = typeof (h as any).selected_price_snapshot === 'string'
            ? JSON.parse((h as any).selected_price_snapshot)
            : (h as any).selected_price_snapshot;
          const basePerNight = Number(snapshot?.basePricePerNight || 0);
          if (Number.isFinite(basePerNight) && basePerNight > 0) {
            selectedBaseAmount = basePerNight * rowMultiplier;
          }
          selectedExtraBedAmount = Number(
            snapshot?.extraBedAmount ?? snapshot?.extra_bed_amount ??
            snapshot?.extraBedCost ?? snapshot?.total_extra_bed_cost ?? 0,
          ) * rowMultiplier;
          selectedChildWithBedAmount = Number(
            snapshot?.childWithBedAmount ?? snapshot?.child_with_bed_amount ??
            snapshot?.childWithBedCost ?? snapshot?.total_childwith_bed_cost ?? 0,
          ) * rowMultiplier;
          selectedChildWithoutBedAmount = [
            snapshot?.childWithoutBedAmount,
            snapshot?.child_without_bed_amount,
            snapshot?.childWithoutBedCost,
            snapshot?.total_childwithout_bed_cost,
            snapshot?.extraChildAmount,
            snapshot?.extra_child_amount,
          ].map(Number).find((value) => Number.isFinite(value) && value > 0) || 0;
          selectedChildWithoutBedAmount *= rowMultiplier;
          const snapshotMargin = Number(
            snapshot?.hotelMarginStayAmount ??
            snapshot?.hotelMarginTotalAmount ??
            snapshot?.hotelMarginAmount ??
            0,
          );
          if (Number.isFinite(snapshotMargin) && snapshotMargin > 0) {
            selectedSnapshotMarginAmount = snapshotMargin;
          }
        } catch {
          selectedBaseAmount = 0;
        }
        if (selectedBaseAmount <= 0) {
          selectedBaseAmount = Number(h.total_room_cost || 0) * rowMultiplier;
        }
        const selectedSupplementAmount = selectedExtraBedAmount +
          selectedChildWithBedAmount + selectedChildWithoutBedAmount;
        // Selected totals are payable amounts. Preserve the supplier/base and
        // margin components separately so the tooltip can show 4,200 + 840 =
        // 5,040 instead of presenting the payable amount as the room base.
        const selectedSnapshotMarginPercentage = Number(
          (() => {
            try {
              const snapshot = typeof (h as any).selected_price_snapshot === 'string'
                ? JSON.parse((h as any).selected_price_snapshot)
                : (h as any).selected_price_snapshot;
              return snapshot?.hotelMarginPercentage ?? snapshot?.hotel_margin_percentage ?? 0;
            } catch {
              return 0;
            }
          })(),
        );
        const selectedMarginPercentage = Number(h.hotel_margin_percentage || 0) > 0
          ? Number(h.hotel_margin_percentage || 0)
          : selectedSnapshotMarginPercentage;
        const selectedPricing = resolveStoredHotelPayablePricing({
          storedTotal: selectedAmount,
          baseTotal: selectedBaseAmount + selectedSupplementAmount,
          marginAmount: selectedMarginPercentage > 0
            ? 0
            : selectedSnapshotMarginAmount > 0
            ? selectedSnapshotMarginAmount
            : Number(h.hotel_margin_rate || 0) * rowMultiplier,
          marginPercentage: selectedMarginPercentage,
          taxAmount: Number(h.total_hotel_tax_amount || 0) * rowMultiplier,
          preferCalculatedTotal:
            !['tbo', 'vsr'].includes(String((h as any).hotel_provider || '').trim().toLowerCase()) &&
            selectedBaseAmount > 0,
        });
        const selectedBase = selectedPricing.baseTotal > 0
          ? Math.max(selectedPricing.baseTotal - selectedSupplementAmount, 0)
          : Math.max(selectedAmount - selectedPricing.marginAmount - selectedSupplementAmount, 0);
        const selectedPayable = selectedPricing.payableTotal;
        hotelListTotal += selectedPayable;
        hotelRoomBaseCost += selectedBase;
        tboMapFallbackDinnerCost = addTboMapFallbackDinnerCost(
          tboMapFallbackDinnerCost,
          h,
          rowMultiplier,
          legacyFallbackDinnerStayKeys,
          legacyFallbackDinnerNightKeys,
        );
        const selectedDinnerRate = readTboMapFallbackDinnerRate(h);
        if (selectedDinnerRate > 0) tboMapFallbackDinnerRates.add(selectedDinnerRate);
        extraBedCost += selectedExtraBedAmount;
        childWithBedCost += selectedChildWithBedAmount;
        childWithoutBedCost += selectedChildWithoutBedAmount;
        hotelMarginCost += selectedPricing.marginAmount;
        totalRoomCost += selectedPayable;
        return;
      }

      hotelListTotal += (
        Number(h.total_hotel_cost || 0) + Number(h.total_hotel_tax_amount || 0)
      ) * rowMultiplier;
      hotelRoomBaseCost += Number(h.total_room_cost || 0) * rowMultiplier;
      hotelRoomGstCost += Number(h.total_room_gst_amount || 0) * rowMultiplier;
      hotelMarginCost += Number(h.hotel_margin_rate || 0) * rowMultiplier;
      hotelMarginGstCost += Number(h.hotel_margin_rate_tax_amt || 0) * rowMultiplier;
      hotelMealPlanCost += Number(h.total_hotel_meal_plan_cost || 0) * rowMultiplier;
      hotelMealPlanGstCost += Number(h.total_hotel_meal_plan_cost_gst_amount || 0) * rowMultiplier;
      tboMapFallbackDinnerCost = addTboMapFallbackDinnerCost(
        tboMapFallbackDinnerCost,
        h,
        rowMultiplier,
        legacyFallbackDinnerStayKeys,
        legacyFallbackDinnerNightKeys,
      );
      const dinnerRate = readTboMapFallbackDinnerRate(h);
      if (dinnerRate > 0) tboMapFallbackDinnerRates.add(dinnerRate);
 // TBO/cache rows often populate only total_hotel_cost; fallback keeps room totals non-zero.
      totalRoomCost += (detailedRoomCost > 0 ? detailedRoomCost : fallbackRoomCost) * rowMultiplier;
      totalAmenitiesCost += Number(h.total_amenities_cost || 0) * rowMultiplier;
      extraBedCost += Number(h.total_extra_bed_cost || 0) * rowMultiplier;
      childWithBedCost += Number(h.total_childwith_bed_cost || 0) * rowMultiplier;
      childWithoutBedCost += Number(h.total_childwithout_bed_cost || 0) * rowMultiplier;
      totalMealCost += Number(h.total_hotel_meal_plan_cost || 0) * rowMultiplier;
    });

    // The availability snapshot is the source of truth after Reset/Refresh.
    // Legacy plan-hotel rows can still contain the previous recommendation's
    // room total, which makes the lower Overall Cost section disagree with the
    // hotel-list rows returned by the same request. Reconcile the summary from
    // the selected snapshot before exposing hotelPresentation to the client.
    try {
      // An uncommitted revision is priced from its verified, transaction-local hotel rows.
      const persistedSnapshot = pendingRevision ? undefined : await this.hotelAvailabilitySnapshotService.readPersisted(
        quoteId,
        { page: 1, pageSize: 0, groupType: activeHotelGroupType },
      );
      const selectedGroup = (persistedSnapshot?.hotelSelectionState || []).find(
        (group: any) => Number(group?.groupType || 0) === Number(activeHotelGroupType || 0),
      );
      const selectedRoutes = (selectedGroup?.routes || [])
        .filter((route: any) => route?.selected)
        .map((route: any) => ({
          ...route.selected,
          routeId: route.routeId || route.selected?.routeId || route.selected?.itineraryRouteId,
          routeDate: route.routeDate || route.date,
        }));

      const selectedOfflineRoom = selectedRoutes.find(
        (selected: any) => String(selected?.provider || '').trim().toLowerCase() === 'offline',
      );
      if (selectedOfflineRoom) {
        const roomCount = Math.max(
          Number((plan as any).preferred_room_count ?? 0),
          Number((plan as any).room_count ?? 0),
          Number((plan as any).total_room_count ?? 0),
          1,
        );
        roomRatePerNight = await this.resolveOfflineRoomRatePerNight(
          selectedOfflineRoom,
          Number((plan as any).total_adult || 1),
          roomCount,
        );
        oneNightRoomCost = Number((roomRatePerNight * roomCount).toFixed(2));
      }

      const selectedAxisRooms = selectedRoutes.find(
        (selected: any) => String(selected?.provider || '').trim().toLowerCase() === 'axisrooms',
      );
      if (!selectedOfflineRoom && selectedAxisRooms) {
        const roomCount = Math.max(
          Number((plan as any).preferred_room_count ?? 0),
          Number((plan as any).room_count ?? 0),
          Number((plan as any).total_room_count ?? 0),
          1,
        );
        roomRatePerNight = await this.resolveAxisRoomsRoomRatePerNight(
          selectedAxisRooms,
          Number((plan as any).total_adult || 1),
          roomCount,
        );
        oneNightRoomCost = Number((roomRatePerNight * roomCount).toFixed(2));
      }

      if (selectedRoutes.length > 0) {
        const readAmount = (value: unknown): number => {
          const parsed = Number(value ?? 0);
          return Number.isFinite(parsed) ? parsed : 0;
        };
        const lastSelectedStayDate = new Map<string, number>();
        const selectedFallbackDinnerStayKeys = new Set<string>();
        const selectedFallbackDinnerNightKeys = new Set<string>();
        const selectedSummary = selectedRoutes.reduce((sum: any, selected: any) => {
          const selectedKey = String(
            selected.selectionKey || selected.rateOptionId ||
            `${selected.provider || ''}|${selected.hotelCode || ''}|${selected.roomType || ''}|${selected.mealPlan || ''}`,
          ).trim();
          const selectedDate = new Date(String(selected.routeDate || selected.date || '')).getTime();
const previousDate = lastSelectedStayDate.get(selectedKey);

// Check whether the saved stay contains separately priced route nights.
// A multi-night total must not cause individually priced nights to be skipped.
const selectedStayTotal = Number(selected.selectedTotalPrice ?? 0);

const sameStayRows = selectedStayTotal > 0
  ? selectedRoutes.filter((row: any) => {
      const rowKey = String(
        row.selectionKey || row.rateOptionId ||
        `${row.provider || ''}|${row.hotelCode || ''}|${row.roomType || ''}|${row.mealPlan || ''}`,
      ).trim();

      const rowStayTotal = Number(row.selectedTotalPrice ?? 0);

      return (
        rowKey === selectedKey &&
        Number.isFinite(rowStayTotal) &&
        Math.abs(rowStayTotal - selectedStayTotal) <= 0.02
      );
    })
  : [];

const stayDates = sameStayRows.map((row: any) =>
  String(row.routeDate || row.date || '').slice(0, 10),
);

const stayRouteIds = sameStayRows.map((row: any) =>
  Number(
    row.routeId ??
    row.itineraryRouteId ??
    row.itinerary_route_id ??
    0
  ),
);

const nightlyAmounts = sameStayRows.map((row: any) =>
  Number(row.totalPrice ?? 0),
);

const totalNightlyAmount = nightlyAmounts.reduce(
  (total: number, amount: number) => total + amount,
  0,
);

const sortedStayDates = [...stayDates].sort();

const hasConsecutiveDates = sortedStayDates.every(
  (date: string, index: number) =>
    index === 0 ||
    new Date(date).getTime() -
      new Date(sortedStayDates[index - 1]).getTime() ===
      24 * 60 * 60 * 1000,
);

const hasSeparateNightlyPricing =
  sameStayRows.length > 1 &&
  stayDates.every((date: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(date)
  ) &&
  new Set(stayDates).size === sameStayRows.length &&
  hasConsecutiveDates &&
  stayRouteIds.every(
    (routeId: number) =>
      Number.isFinite(routeId) && routeId > 0
  ) &&
  new Set(stayRouteIds).size === sameStayRows.length &&
  nightlyAmounts.every(
    (amount: number) =>
      Number.isFinite(amount) && amount > 0
  ) &&
  Number.isFinite(selectedStayTotal) &&
  Math.abs(totalNightlyAmount - selectedStayTotal) <= 0.02;

const isRepeatedNight =
  !hasSeparateNightlyPricing &&
  shouldSkipRepeatedHotelNight(
    selected,
    previousDate,
    selectedDate,
  );

if (isRepeatedNight) {
  lastSelectedStayDate.set(selectedKey, selectedDate);
  return sum;
}

          if (Number.isFinite(selectedDate)) lastSelectedStayDate.set(selectedKey, selectedDate);
          const selectedRouteId = Number(
            selected.routeId ?? selected.itineraryRouteId ?? selected.itinerary_route_id ?? 0,
          );
          const persistedRoute = (costHotelRows as any[]).find((row: any) =>
            Number(row?.itinerary_route_id ?? row?.itineraryRouteId ?? 0) === selectedRouteId,
          );
          const selectedSnapshot = (() => {
            const raw = selected.selectedPriceSnapshot ?? selected.selected_price_snapshot;
            if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
            if (typeof raw === 'string' && raw.trim()) {
              try {
                const parsed = JSON.parse(raw);
                return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
              } catch {
                return {};
              }
            }
            return {};
          })();
          const selectedNightlyRates = Array.isArray(selectedSnapshot.nightlyRates)
            ? selectedSnapshot.nightlyRates
            : [];
          const selectedProvider = String(selected.provider || persistedRoute?.hotel_provider || '').trim().toLowerCase();
          const savedNightlyRate = selectedSnapshot.earlyCheckInPaymentStatus === 'RATE_VERIFIED'
            ? null
            : selectedNightlyRates.find((rate: any) =>
                String(rate?.date || rate?.itineraryRouteDate || '').slice(0, 10) ===
                String(selected.routeDate || selected.date || '').slice(0, 10),
              ) || (selectedNightlyRates.length === 1 ? selectedNightlyRates[0] : null);
          const selectedNightlyRate = savedNightlyRate
            ? normalizeAxisRoomsChildSupplement(savedNightlyRate, selectedProvider)
            : null;
          const firstPositiveAmount = (...values: unknown[]): number => {
            for (const value of values) {
              const amount = readAmount(value);
              if (amount > 0) return amount;
            }
            return 0;
          };
          const roomBase = readAmount(
            selectedNightlyRate?.baseTotalPrice ?? selectedNightlyRate?.baseAmount ??
            selected.totalRoomCost ?? selected.total_room_cost ??
            selected.baseTotalPrice ?? selected.base_total_price ??
            persistedRoute?.total_room_cost ?? selected.basePricePerNight,
          );
          const extraBed = firstPositiveAmount(
            selectedNightlyRate?.extraBedAmount, selectedNightlyRate?.extra_bed_amount,
            selectedNightlyRate?.extraBedCost, selectedNightlyRate?.total_extra_bed_cost,
            selected.extraBedAmount, selected.extra_bed_amount, selected.extraBedCost,
            selectedSnapshot.extraBedAmount, selectedSnapshot.extra_bed_amount,
            selectedSnapshot.extraBedCost, selectedSnapshot.total_extra_bed_cost,
            persistedRoute?.total_extra_bed_cost,
          );
          const childWithBed = firstPositiveAmount(
            selectedNightlyRate?.childWithBedAmount, selectedNightlyRate?.child_with_bed_amount,
            selectedNightlyRate?.childWithBedCost, selectedNightlyRate?.total_childwith_bed_cost,
            selected.childWithBedAmount, selected.child_with_bed_amount, selected.childWithBedCost,
            selectedSnapshot.childWithBedAmount, selectedSnapshot.child_with_bed_amount,
            selectedSnapshot.childWithBedCost, selectedSnapshot.total_childwith_bed_cost,
            persistedRoute?.total_childwith_bed_cost,
          );
          const childWithoutBed = firstPositiveAmount(
            selectedNightlyRate?.childWithoutBedAmount, selectedNightlyRate?.child_without_bed_amount,
            selectedNightlyRate?.childWithoutBedCost, selectedNightlyRate?.total_childwithout_bed_cost,
            selected.childWithoutBedAmount, selected.child_without_bed_amount, selected.childWithoutBedCost,
            selectedSnapshot.childWithoutBedAmount, selectedSnapshot.child_without_bed_amount,
            selectedSnapshot.childWithoutBedCost, selectedSnapshot.total_childwithout_bed_cost,
            persistedRoute?.total_childwithout_bed_cost,
          );
          const storedPayable = readAmount(
            selected.totalPrice ?? selected.totalStayPrice ?? selected.selectedTotalPrice ??
            selected.totalAmount ?? persistedRoute?.total_hotel_cost,
          );
          const storedMargin = readAmount(
            selected.hotelMarginAmount ?? selected.hotelMarginTotalAmount ?? selected.hotelMarginStayAmount,
          );
          const selectedMealPlanCost = ['tbo', 'vsr'].includes(selectedProvider)
            ? 0
            : resolveOrdinaryMealPlanCostForNight({
                provider: selectedProvider,
                mealPlanBreakdown:
                  selectedNightlyRate?.mealPlanBreakdown ??
                  selected.mealPlanBreakdown ??
                  selectedSnapshot.mealPlanBreakdown,
                nightlyMealPlanBreakdown:
                  selected.nightlyMealPlanBreakdown ??
                  selectedSnapshot.nightlyMealPlanBreakdown,
                nightlyRates: selectedNightlyRates,
                routeDate: selected.routeDate || selected.date,
                totalHotelMealPlanCost:
                  selectedNightlyRate?.totalHotelMealPlanCost ??
                  selected.totalHotelMealPlanCost ??
                  selectedSnapshot.totalHotelMealPlanCost ??
                  persistedRoute?.total_hotel_meal_plan_cost,
                hotelMealPlanCost:
                  selectedNightlyRate?.hotelMealPlanCost ??
                  selected.hotelMealPlanCost ??
                  selectedSnapshot.hotelMealPlanCost,
                mealPlanCost:
                  selectedNightlyRate?.mealPlanCost ??
                  selected.mealPlanCost,
                divideAggregateAcrossNights:
                  String(selectedSnapshot.pricingScope || '').trim().toUpperCase() !== 'ROUTE_NIGHT' &&
                  selectedNightlyRates.length > 1,
              });
          const marginableComponentTotal = roomBase + extraBed + childWithBed + childWithoutBed;
          const componentTotal = marginableComponentTotal + selectedMealPlanCost;
          const selectedMarginPercentage = readAmount(
            selected.hotelMarginPercentage ?? selected.hotel_margin_percentage ??
            selectedSnapshot.hotelMarginPercentage ?? selectedSnapshot.hotel_margin_percentage ??
            persistedRoute?.hotel_margin_percentage,
          );
          const selectedTax = readAmount(
            selected.totalHotelTaxAmount ?? selected.total_hotel_tax_amount ??
            selectedSnapshot.totalHotelTaxAmount ?? selectedSnapshot.total_hotel_tax_amount ??
            persistedRoute?.total_hotel_tax_amount,
          );
          const selectedDinnerSource = {
            // The compact selected view may expose the selected price without
            // flattening every persisted pricing field. Include the saved
            // snapshot explicitly so TBO MAP fallback metadata remains
            // available to the overall-cost breakdown after refresh/reset.
            ...parseHotelSnapshot(persistedRoute),
            ...(persistedRoute || {}),
            ...selected,
            ...selectedSnapshot,
            ...(selectedNightlyRate || {}),
            routeDate: selected.routeDate || selected.date,
          };
          const selectedTboMapFallbackDinnerCost = addTboMapFallbackDinnerCost(
            0,
            selectedDinnerSource,
            1,
            selectedFallbackDinnerStayKeys,
            selectedFallbackDinnerNightKeys,
          );
          const selectedTboMapFallbackDinnerRate = (
            (!selectedProvider || selectedProvider === 'tbo') && (
              selected.tboMapFallbackApplied === true ||
              selectedSnapshot.tboMapFallbackApplied === true ||
              selectedNightlyRate?.tboMapFallbackApplied === true
            )
          )
            ? firstPositiveAmount(
                selectedNightlyRate?.tboMapFallbackDinnerRate,
                selectedNightlyRate?.tboMapFallbackDinnerPerPerson,
                selected.tboMapFallbackDinnerRate,
                selected.tboMapFallbackDinnerPerPerson,
                selectedSnapshot.tboMapFallbackDinnerRate,
                selectedSnapshot.tboMapFallbackDinnerPerPerson,
                parseHotelSnapshot(persistedRoute)?.tboMapFallbackDinnerRate,
                parseHotelSnapshot(persistedRoute)?.tboMapFallbackDinnerPerPerson,
              )
            : 0;
          // Some persisted TBO selections contain the room amount plus its
          // margin in totalPrice, while the MAP fallback dinner is kept in
          // separate metadata. Re-project that row from its API components
          // so the dinner supplement is included exactly once before the
          // margin is calculated. Already-complete rows remain unchanged
          // because projectHotelPayablePricing is idempotent and preserves
          // the larger authoritative payable amount.
          const fallbackProjectedPayable = selectedTboMapFallbackDinnerCost > 0
            ? projectHotelPayablePricing({
                ...selectedSnapshot,
                ...selected,
                provider: selectedProvider || 'tbo',
                ...(roomBase > 0 ? {
                  baseTotalPrice: roomBase,
                  totalRoomCost: roomBase,
                } : {}),
                extraBedAmount: extraBed,
                childWithBedAmount: childWithBed,
                childWithoutBedAmount: childWithoutBed,
                hotelMarginPercentage: selectedMarginPercentage,
                hotelMarginAmount: storedMargin,
                totalHotelTaxAmount: selectedTax,
                tboMapFallbackApplied: true,
                tboMapFallbackDinnerTotal: selectedTboMapFallbackDinnerCost,
                tboMapFallbackDinnerPerNight: selectedTboMapFallbackDinnerCost,
                hotelMealPlanCost: selectedTboMapFallbackDinnerCost,
                totalHotelMealPlanCost: selectedTboMapFallbackDinnerCost,
              }, selectedMarginPercentage).totalPrice
            : 0;
          const componentPricingIsAuthoritative =
            !['tbo', 'vsr'].includes(selectedProvider) && componentTotal > 0;
          const payable = componentPricingIsAuthoritative
            ? Number((componentTotal +
              (selectedMarginPercentage > 0
                ? marginableComponentTotal * selectedMarginPercentage / 100
                : storedMargin) + selectedTax).toFixed(2))
            : Math.max(storedPayable, fallbackProjectedPayable);
          // A selection snapshot can carry a stale margin or omit supplements.
          // When persisted route components are available, the payable amount
          // is authoritative and the margin is the balancing component.
          const derivedMargin = payable >= componentTotal
            ? payable - componentTotal
            : storedMargin;
          const margin = Number.isFinite(derivedMargin) && derivedMargin >= 0
            ? derivedMargin
            : storedMargin;
          // Ordinary offline/AxisRooms meal plans are stored separately from
          // the selected rate total. Add them later in
          // resolveSelectedHotelAmount so the supplement is included exactly
          // once in the overall hotel amount.
          sum.hotelListTotal += Math.max(payable - selectedMealPlanCost, 0);
          sum.hotelRoomBaseCost += roomBase;
          sum.tboMapFallbackDinnerCost += selectedTboMapFallbackDinnerCost;
          if (selectedTboMapFallbackDinnerRate > 0) {
            sum.tboMapFallbackDinnerRates.add(selectedTboMapFallbackDinnerRate);
          }
          sum.extraBedCost += extraBed;
          sum.childWithBedCost += childWithBed;
          sum.childWithoutBedCost += childWithoutBed;
          sum.selectedMealPlanCost += selectedMealPlanCost;
          sum.hotelMarginCost += margin;
          return sum;
        }, {
          hotelListTotal: 0,
          hotelRoomBaseCost: 0,
          tboMapFallbackDinnerCost: 0,
          tboMapFallbackDinnerRates: new Set<number>(),
          extraBedCost: 0,
          childWithBedCost: 0,
          childWithoutBedCost: 0,
          selectedMealPlanCost: 0,
          hotelMarginCost: 0,
        });

        if (selectedSummary.hotelListTotal > 0) {
          hotelListTotal = Number(selectedSummary.hotelListTotal.toFixed(2));
          hotelRoomBaseCost = Number(selectedSummary.hotelRoomBaseCost.toFixed(2));
          // A compact selected view can omit the fallback marker even though
          // the persisted hotel row still contains it. Do not replace valid
          // persisted MAP metadata with an empty summary.
          if (selectedSummary.tboMapFallbackDinnerCost > 0) {
            tboMapFallbackDinnerCost = Number(selectedSummary.tboMapFallbackDinnerCost.toFixed(2));
          }
          if (selectedSummary.tboMapFallbackDinnerRates.size > 0) {
            tboMapFallbackDinnerRates = selectedSummary.tboMapFallbackDinnerRates;
          }
          extraBedCost = Number(selectedSummary.extraBedCost.toFixed(2));
          childWithBedCost = Number(selectedSummary.childWithBedCost.toFixed(2));
          childWithoutBedCost = Number(selectedSummary.childWithoutBedCost.toFixed(2));
          hotelMealPlanCost = Number(selectedSummary.selectedMealPlanCost.toFixed(2));
          // Replace any legacy aggregate meal total accumulated from route rows
          // with the canonical selected-summary total. This prevents a
          // multi-night meal aggregate from being counted once per row.
          totalMealCost = hotelMealPlanCost;
          hotelMarginCost = Number(selectedSummary.hotelMarginCost.toFixed(2));
          totalRoomCost = Number((hotelRoomBaseCost + extraBedCost + childWithBedCost + childWithoutBedCost).toFixed(2));
        }
      }
    } catch {
      // Details remain available from the legacy rows if the optional
      // availability snapshot is not present yet.
    }

 // For selected recommendation tabs, derive room total from live group-specific hotel details
 // and override stale duplicated DB costs when they differ.
 // Disabled for details API latency: this endpoint should read saved values only.
    const getLiveSelectedGroupRoomCost = async (): Promise<number> => {
      return 0;
    };

    const liveSelectedGroupRoomCost = await getLiveSelectedGroupRoomCost();
    const shouldUseLiveSelectedGroupCost =
      liveSelectedGroupRoomCost > 0 &&
      (totalRoomCost <= 0 || Math.abs(liveSelectedGroupRoomCost - totalRoomCost) > 0.01);
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'hotel_cost_lookup',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    if (shouldUseLiveSelectedGroupCost) {
      totalRoomCost = liveSelectedGroupRoomCost;
      totalAmenitiesCost = 0;
      extraBedCost = 0;
      childWithBedCost = 0;
      childWithoutBedCost = 0;
      totalMealCost = 0;
    }

 // Calculate per-person room cost (PHP logic)
    const totalAdults = plan.total_adult || 0;
    const totalChildren = plan.total_children || 0;
    const totalExtraBed = plan.total_extra_bed || 0;
    const hotelPaxCount = totalAdults - totalExtraBed;

    const paxMealCost = (totalAdults + totalChildren) > 0
      ? totalMealCost / (totalAdults + totalChildren)
      : 0;
    const hotelMealPlanAllocatedCost = hotelPaxCount * paxMealCost;

    const totalRoomCostUpdated = totalRoomCost + hotelMealPlanAllocatedCost;
    const roomCostPerPerson = hotelPaxCount > 0
      ? totalRoomCostUpdated / hotelPaxCount
      : 0;

 // Update costs with meal portions
    const updatedExtraBedCost = extraBedCost + (paxMealCost * totalExtraBed);
    const updatedChildWithBedCost = childWithBedCost + (paxMealCost * (plan.total_child_with_bed || 0));
    const updatedChildWithoutBedCost = childWithoutBedCost + (paxMealCost * (plan.total_child_without_bed || 0));

    const totalHotelAmount = totalRoomCostUpdated + totalAmenitiesCost + updatedExtraBedCost + updatedChildWithBedCost + updatedChildWithoutBedCost;

 // 2. Vehicle costs already calculated
    const totalVehicleCost = totalVehicleAmount;
    const totalVehicleQty = selectedVehicleRows.reduce(
      (sum: number, vehicle: any) => sum + Number(vehicle?.totalQty || 0),
      0,
    );

 // 3. Calculate Guide, Hotspot, and Activity costs
 // For now set to 0, can be calculated from route activities/guides if needed
    const [guideAgg, hotspotAgg, activityAgg] = await Promise.all([
      this.prisma.dvi_itinerary_route_guide_details.aggregate({
        where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
        _sum: { guide_cost: true },
      }),
      this.prisma.dvi_itinerary_route_hotspot_details.aggregate({
        where: {
          itinerary_plan_ID: planId,
          item_type: 4,
          deleted: 0,
          status: 1,
        },
        _sum: { hotspot_amout: true },
      }),
      this.prisma.dvi_itinerary_route_activity_details.aggregate({
        where: { itinerary_plan_ID: planId, deleted: 0, status: 1 },
        _sum: { activity_amout: true },
      }),
    ]);

    const totalGuideCost = Number(guideAgg._sum.guide_cost || 0);
    const persistedHotspotCost = Number(hotspotAgg._sum.hotspot_amout || 0);
    const calculatedEntryTicketCost = entryTicketBreakdown.reduce(
      (sum, row) => sum + Number(row.total || 0),
      0,
    );
    const totalHotspotCost = Number(
      (Number(plan.entry_ticket_required || 0) === 1
        ? calculatedEntryTicketCost
        : persistedHotspotCost
      ).toFixed(2),
    );
    const totalActivityCost = Number(activityAgg._sum.activity_amout || 0);

    this.logBookingRule({
      rule: 'GUIDE_AGGREGATION',
      quoteId,
      planId,
      totalGuideCost,
      totalHotspotCost,
      totalActivityCost,
    });

    const shouldIncludeHotels = itineraryPreference === 1 || itineraryPreference === 3;
    // `hotelListTotal` is the selected recommendation total (room + taxes +
    // margin). Ordinary meal-plan cost is stored separately on legacy rows,
    // while the TBO fallback is already part of the selected payable total.
    const selectedHotelAmount = resolveSelectedHotelAmount({
      selectedRateTotal: hotelListTotal,
      fallbackHotelAmount: totalHotelAmount,
      mealPlanCost: totalMealCost,
      selectedMealPlanCost: hotelMealPlanCost,
      tboMapFallbackDinnerCost,
    });
    const effectiveHotelAmount = shouldIncludeHotels ? selectedHotelAmount : 0;
    const displayExtraBedCost = updatedExtraBedCost;
    // For selected hotel rows, hotelRoomBaseCost is derived from the matched
    // selection snapshot (supplier/base amount). Keep the payable amount in
    // grandTotal and expose the base separately so the tooltip can show the
    // actual pricing chain: base + hotel margin = payable.
    // Older VSR/TBO selections can contain the payable amount and margin but
    // omit the persisted base room field. Keep the presentation breakdown
    // balanced instead of exposing Room Cost = 0 alongside a real margin.
    const displayRoomCost = hotelRoomBaseCost > 0
      ? hotelRoomBaseCost
      : Math.max(
          0,
          effectiveHotelAmount -
            displayExtraBedCost -
            hotelMarginCost -
            hotelRoomGstCost -
            hotelMarginGstCost -
            hotelMealPlanCost -
            hotelMealPlanGstCost,
        );
    const hotelMarginPercentage = costHotelRows.reduce(
      (max, row: any) => Math.max(max, Number(row?.hotel_margin_percentage ?? row?.hotelMarginPercentage ?? 0)),
      0,
    );

    const subtotal =
      effectiveHotelAmount +
      totalVehicleCost +
      totalGuideCost +
      totalHotspotCost +
      totalActivityCost;
        const itineraryNoDays = Number(plan.no_of_days || 0);

    const additionalMarginConfig =
      await resolveItineraryExtraMarginConfig(
        this.prisma,
        {
          plan,
          routes,
        },
      );

    const vehicleMarginBase = selectedVehicleRows.reduce(
      (sum: number, vehicle: any) =>
        sum +
        Number(vehicle?.vendorMarginAmount || 0) *
          Number(vehicle?.totalQty || 1),
      0,
    );
    const pricing = ItineraryPricingService.overall({
      hotspot: totalHotspotCost,
      activity: totalActivityCost,
      hotel: effectiveHotelAmount,
      vehicle: totalVehicleCost,
      guide: totalGuideCost,
      incidentalCount: Number(totalGuideCost > 0) + Number(totalHotspotCost > 0) + Number(totalActivityCost > 0),
      agentMarginRate: hasRequiredVehicleSelection ? Number(plan.agent_margin || 0) : 0,
      agentMarginGstType: (plan as any).agent_margin_gst_type,
      agentMarginGstRate: (plan as any).agent_margin_gst_percentage,
      additionalMarginPercentage:
        additionalMarginConfig.defaultPercentage,
      additionalMarginDayLimit:
        additionalMarginConfig.defaultDayLimit,
      noOfDays: itineraryNoDays,

      destinationMarginMatched:
        Boolean(additionalMarginConfig.matchedRule),

      destinationAdjustmentType:
        additionalMarginConfig.matchedRule
          ?.adjustment_type,

      destinationAdjustmentValue:
        additionalMarginConfig.matchedRule
          ?.adjustment_value,

      destinationApplicationMode:
        additionalMarginConfig.matchedRule
          ?.application_mode,
      marginBase: money(
        (subtotal * Number(plan.agent_margin || 0)) / 100 + hotelMarginCost + vehicleMarginBase,
      ),
      marginDiscountPercentage: Number((plan as any).itinerary_margin_discount_percentage || 0),
      userLevel: 1,
    });
    const additionalMargin = pricing.additionalMargin;
    const totalAmount = pricing.totalNetAmount;
    const couponDiscount = pricing.couponDiscount;
    const agentMargin = pricing.agentMargin;
    const totalRoundOff = pricing.roundoff;
    const netPayable = pricing.finalPayable;

    const costBreakdown: CostBreakdownDto = {
 // Hotel costs
      totalRoomCost: shouldIncludeHotels && totalRoomCostUpdated > 0 ? totalRoomCostUpdated : undefined,
      roomCostPerPerson: shouldIncludeHotels && roomCostPerPerson > 0 ? roomCostPerPerson : undefined,
      hotelPaxCount: shouldIncludeHotels && hotelPaxCount > 0 ? hotelPaxCount : undefined,
      totalAmenitiesCost: shouldIncludeHotels && totalAmenitiesCost > 0 ? totalAmenitiesCost : undefined,
      extraBedCost: shouldIncludeHotels && updatedExtraBedCost > 0 ? updatedExtraBedCost : undefined,
      childWithBedCost: shouldIncludeHotels && updatedChildWithBedCost > 0 ? updatedChildWithBedCost : undefined,
      childWithoutBedCost: shouldIncludeHotels && updatedChildWithoutBedCost > 0 ? updatedChildWithoutBedCost : undefined,
      hotelPricingSource: shouldIncludeHotels
        ? (hotelCostOverride?.source ?? 'persisted_draft')
        : undefined,
      selectedHotelRateTotal: shouldIncludeHotels && hotelListTotal > 0
        ? Number(hotelListTotal.toFixed(2))
        : undefined,
      hotelRateBreakdown: shouldIncludeHotels
        ? hotelCostOverride?.breakdown
        : undefined,
      hotelRoomBaseCost: shouldIncludeHotels && hotelRoomBaseCost > 0 ? Number(hotelRoomBaseCost.toFixed(2)) : undefined,
      hotelRoomGstCost: shouldIncludeHotels && hotelRoomGstCost > 0 ? Number(hotelRoomGstCost.toFixed(2)) : undefined,
      hotelMarginCost: shouldIncludeHotels && hotelMarginCost > 0 ? Number(hotelMarginCost.toFixed(2)) : undefined,
      hotelMarginGstCost: shouldIncludeHotels && hotelMarginGstCost > 0 ? Number(hotelMarginGstCost.toFixed(2)) : undefined,
      hotelMealPlanCost: shouldIncludeHotels && hotelMealPlanCost > 0 ? Number(hotelMealPlanCost.toFixed(2)) : undefined,
      hotelMealPlanGstCost: shouldIncludeHotels && hotelMealPlanGstCost > 0 ? Number(hotelMealPlanGstCost.toFixed(2)) : undefined,
      hotelMealPlanAllocatedCost: shouldIncludeHotels && hotelMealPlanAllocatedCost > 0 ? Number(hotelMealPlanAllocatedCost.toFixed(2)) : undefined,
      tboMapFallbackDinnerCost: shouldIncludeHotels && tboMapFallbackDinnerCost > 0
        ? Number(tboMapFallbackDinnerCost.toFixed(2))
        : undefined,
      tboMapFallbackDinnerRate: shouldIncludeHotels && tboMapFallbackDinnerCost > 0 && tboMapFallbackDinnerRates.size === 1
        ? Number(Array.from(tboMapFallbackDinnerRates)[0].toFixed(2))
        : undefined,
      totalHotelAmount: shouldIncludeHotels && effectiveHotelAmount > 0 ? effectiveHotelAmount : undefined,
      hotelPresentation: shouldIncludeHotels && effectiveHotelAmount > 0
        ? {
            roomCount: Math.max(
              Number((plan as any).preferred_room_count ?? 0),
              Number((plan as any).room_count ?? 0),
              Number((plan as any).total_room_count ?? 0),
              1,
            ),
            roomPaxCount: hotelPaxCount,
            roomRatePerNight: Number(roomRatePerNight.toFixed(2)),
            oneNightRoomCost,
            roomCost: Number(displayRoomCost.toFixed(2)),
            roomCostPerPerson: Number((hotelPaxCount > 0 ? displayRoomCost / hotelPaxCount : 0).toFixed(2)),
            breakfastCost: Number(totalMealCost.toFixed(2)),
            extraBedCount: totalExtraBed,
            extraBedCost: Number(displayExtraBedCost.toFixed(2)),
            childWithBedCost: Number(updatedChildWithBedCost.toFixed(2)),
            childWithoutBedCost: Number(updatedChildWithoutBedCost.toFixed(2)),
            hotelMarginPercentage: Number(hotelMarginPercentage.toFixed(2)),
            hotelMarginCost: Number(hotelMarginCost.toFixed(2)),
            serviceTax: Number((hotelRoomGstCost + hotelMarginGstCost + hotelMealPlanGstCost).toFixed(2)),
            grandTotal: Number(effectiveHotelAmount.toFixed(2)),
          }
        : undefined,

 // Vehicle costs
      totalVehicleCost: shouldIncludeVehicles ? totalVehicleCost : 0,
      totalVehicleAmount: shouldIncludeVehicles ? totalVehicleCost : 0,
      totalVehicleQty:
        shouldIncludeVehicles && totalVehicleQty > 0 ? totalVehicleQty : undefined,

 // Activity/Guide costs
      totalGuideCost: totalGuideCost > 0 ? totalGuideCost : undefined,
      totalHotspotCost: totalHotspotCost > 0 ? totalHotspotCost : undefined,
      entryTicketBreakdown: entryTicketBreakdown.length > 0 ? entryTicketBreakdown : undefined,
      totalActivityCost: totalActivityCost > 0 ? totalActivityCost : undefined,
      kmLimitWarning,
      totalAllowedKm:
        totalAllowedKmFromAssigned > 0 ? Number(totalAllowedKmFromAssigned.toFixed(2)) : undefined,
      totalTravelledKm:
        totalTravelledKmFromAssigned > 0
          ? Number(totalTravelledKmFromAssigned.toFixed(2))
          : undefined,
      totalExtraKm:
        totalExtraKmFromAssigned > 0 ? Number(totalExtraKmFromAssigned.toFixed(2)) : undefined,
      totalAllowedLocalKm:
        kmWarningBaseRow?.totalAllowedLocalKm && kmWarningBaseRow.totalAllowedLocalKm > 0
          ? Number(kmWarningBaseRow.totalAllowedLocalKm.toFixed(2))
          : undefined,
      totalAllowedOutstationKm:
        kmWarningBaseRow?.totalAllowedOutstationKm && kmWarningBaseRow.totalAllowedOutstationKm > 0
          ? Number(kmWarningBaseRow.totalAllowedOutstationKm.toFixed(2))
          : undefined,
      localUsedKm:
        kmWarningBaseRow?.localUsedKm && kmWarningBaseRow.localUsedKm > 0
          ? Number(kmWarningBaseRow.localUsedKm.toFixed(2))
          : undefined,
      outstationUsedKm:
        kmWarningBaseRow?.outstationUsedKm && kmWarningBaseRow.outstationUsedKm > 0
          ? Number(kmWarningBaseRow.outstationUsedKm.toFixed(2))
          : undefined,
      localExtraKms:
        kmWarningBaseRow?.localExtraKms && kmWarningBaseRow.localExtraKms > 0
          ? Number(kmWarningBaseRow.localExtraKms.toFixed(2))
          : undefined,
      localExtraKmCharge:
        kmWarningBaseRow?.localExtraKmCharge && kmWarningBaseRow.localExtraKmCharge > 0
          ? Number(kmWarningBaseRow.localExtraKmCharge.toFixed(2))
          : undefined,
      outstationExtraKms:
        kmWarningBaseRow?.outstationExtraKms && kmWarningBaseRow.outstationExtraKms > 0
          ? Number(kmWarningBaseRow.outstationExtraKms.toFixed(2))
          : undefined,
      outstationExtraKmCharge:
        kmWarningBaseRow?.outstationExtraKmCharge && kmWarningBaseRow.outstationExtraKmCharge > 0
          ? Number(kmWarningBaseRow.outstationExtraKmCharge.toFixed(2))
          : undefined,

 // Final calculations
      additionalMargin: additionalMargin,
      totalAmount: totalAmount,
      couponDiscount: couponDiscount,
      agentMargin: agentMargin,
      totalRoundOff: totalRoundOff,
      netPayable: netPayable,
      companyName: 'Doview Holidays India Pvt ltd',
    };
 // ------------------------------ TOP SUMMARY ------------------------------
    const tripStartDate = this.formatDbDateOnly(plan.trip_start_date_and_time);
    const tripEndDate = this.formatDbDateOnly(plan.trip_end_date_and_time);

    const dateRange =
      tripStartDate && tripEndDate ? `${tripStartDate} to ${tripEndDate}` : '';


 // Room count belongs to the plan header and should remain available even for vehicle-only itineraries.
const roomCount = Number(plan.preferred_room_count ?? 0);

const guestFoodPreference = this.getFoodPreferenceLabel(
  (plan as any).food_type ?? (confirmedPlan as any)?.food_type,
);

const specialInstructions = String(
  (plan as any).special_instructions ??
    (confirmedPlan as any)?.special_instructions ??
    ""
).trim();

const rawItineraryPreference = Number((plan as any).itinerary_preference || 0);
const hasHotelRows = Array.isArray(hotelRows) && hotelRows.some((row: any) => Number(row?.deleted || 0) === 0);
const hasVehicleRows = Array.isArray(vehicles) && vehicles.length > 0;
const normalizedItineraryPreference = resolveItineraryPreference({
  rawPreference: rawItineraryPreference,
  hasRouteFamily: Boolean(parsedRouteFamilyQuote?.baseQuoteId),
  hasHotelRows,
  hasVehicleRows,
});
const vehicleTermsCondition = resolveVehicleTermsCondition({
  itineraryPreference: normalizedItineraryPreference,
  plan,
  globalSettings: itineraryTextSettings,
});

// Calls made internally by clipboard/document builders do not carry an HTTP
// user. Preserve their existing full-detail behavior; authenticated controller
// calls always pass req.user.role and are filtered by the role policy.
const canViewCostBreakdown =
  viewerRole === undefined ? true : canViewItineraryCostBreakdown(viewerRole);

let confirmedVehiclePreviewRows:
  ItineraryDetailsResponseDto['confirmedVehiclePreviewRows'] =
    confirmedPlan || Number(plan.quotation_status) === 1
      ? null
      : undefined;

if (
  confirmedPlan &&
  shouldIncludeVehicles &&
  !historical &&
  confirmedPlan.status === 1 &&
  confirmedPlan.itinerary_cancellation_status === 0 &&
  confirmedPlan.trip_end_date_and_time &&
  confirmedPlan.trip_end_date_and_time.getTime() > Date.now() &&
  (canViewCostBreakdown || isAgentRole(viewerRole))
) {
  const [requirements, assignments] = await Promise.all([
    this.prisma.dvi_confirmed_itinerary_plan_vehicle_details.findMany({
      where: {
        itinerary_plan_id: planId,
        status: 1,
        deleted: 0,
        cancellation_status: 0,
      },
      select: {
        vehicle_type_id: true,
        vehicle_count: true,
      },
    }),

    this.prisma.dvi_confirmed_itinerary_plan_vendor_eligible_list.findMany({
      where: {
        itinerary_plan_id: planId,
        status: 1,
        deleted: 0,
        cancellation_status: 0,
        itineary_plan_assigned_status: 1,
      },
      select: {
        vehicle_type_id: true,
        total_vehicle_qty: true,
        vehicle_count: true,
        vehicle_grand_total: true,
      },
    }),
  ]);

  const required = new Map<number, number>();

  const priced = new Map<number, {
    vehicleTypeId: number;
    quantity: number;
    amount: number;
  }>();

  let valid = assignments.length > 0;

  for (const row of requirements) {
    const id = Number(row.vehicle_type_id);
    const qty = Number(row.vehicle_count);

    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !Number.isSafeInteger(qty) ||
      qty <= 0
    ) {
      valid = false;
      break;
    }

    required.set(id, (required.get(id) ?? 0) + qty);
  }

  const assignmentCountByType = new Map<number, number>();

  for (const row of assignments) {
    const id = Number(row.vehicle_type_id);

    assignmentCountByType.set(
      id,
      (assignmentCountByType.get(id) ?? 0) + 1,
    );
  }

  for (const row of assignments) {
    const id = Number(row.vehicle_type_id);

    const storedQty = Number(
      row.total_vehicle_qty || row.vehicle_count,
    );

    const requiredQty = required.get(id);

    const qty =
      assignmentCountByType.get(id) === 1 &&
      requiredQty !== undefined
        ? requiredQty
        : storedQty;

    const unit = Number(row.vehicle_grand_total);

    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      (requirements.length > 0 && !required.has(id)) ||
      !Number.isSafeInteger(qty) ||
      qty <= 0 ||
      !Number.isFinite(unit) ||
      unit <= 0
    ) {
      valid = false;
      break;
    }

    const previous = priced.get(id) ?? {
      vehicleTypeId: id,
      quantity: 0,
      amount: 0,
    };

    priced.set(id, {
      vehicleTypeId: id,
      quantity: previous.quantity + qty,
      amount: money(
        previous.amount + money(unit * qty),
      ),
    });
  }

  const confirmedTotal = Number(
    confirmedPlan.total_vehicle_charges,
  );

  const previewTotal = money(
    [...priced.values()].reduce(
      (sum, row) => sum + row.amount,
      0,
    ),
  );

  const quantitiesMatch =
    requirements.length === 0 ||
    (
      required.size === priced.size &&
      [...required].every(
        ([id, qty]) => priced.get(id)?.quantity === qty,
      )
    );

  const savedTotalMatches =
    Number.isFinite(confirmedTotal) &&
    confirmedTotal > 0 &&
    Math.abs(
      Math.round(confirmedTotal * 100) -
      Math.round(previewTotal * 100),
    ) <= 1;

  if (
    valid &&
    quantitiesMatch &&
    savedTotalMatches
  ) {
    confirmedVehiclePreviewRows = [...priced.values()];
  }
}

const vehiclesForAgent = isAgentRole(viewerRole)
  ? vehicles.filter((vehicle: any) => vehicle?.isAssigned === true)
  : vehicles;
const savedOffers = new Map(activeEligibleRows.map(row => [row.itinerary_plan_vendor_eligible_ID, row]));
const visibleVehicles = canViewCostBreakdown
  ? vehicles.map(vehicle => vehicleForDisplay(vehicle, savedOffers.get(vehicle.vendorEligibleId)))
  : isAgentRole(viewerRole)
    ? vehiclesForAgent.map(redactVehicleForAgent)
    : redactVehicleCostBreakdowns(vehicles);
 const savedCostBreakdown = historical && revision?.frozen_cost_breakdown
   ? revision.frozen_cost_breakdown as unknown as CostBreakdownDto
   : costBreakdown;
 const visibleCostBreakdown = canViewCostBreakdown
   ? savedCostBreakdown
   : redactItineraryCostBreakdown(savedCostBreakdown);
 const overallCost = historical && revision?.overall_cost
   ? revision.overall_cost.toFixed(2)
   : netPayable.toFixed(2);
 const revisions = revision?.status === 'READY'
   ? await this.prisma.dvi_itinerary_quote_revision.findMany({
       where: { original_plan_id: revision.original_plan_id, status: 'READY', plan: { deleted: 0 } },
       orderBy: { revision_number: 'desc' },
       select: { quote_id: true, revision_number: true, reasons: true, changed_at: true, changed_by: true, overall_cost: true, superseded_at: true },
     })
   : [];
 const revisionUsers = revisions.length > 1
   ? await this.prisma.dvi_users.findMany({
     where: { userID: { in: [...new Set(revisions.map((entry) => entry.changed_by))] } },
     select: { userID: true, username: true },
   })
   : [];
 const revisionAuthors = new Map(revisionUsers.map((user) => [Number(user.userID), user.username]));

// Agent Profit is visible only to Agent and Admin.
const canViewAgentProfit =
  Number(viewerRole) === SystemRole.ADMIN ||
  isAgentRole(viewerRole);

const savedAgentProfit = canViewAgentProfit
  ? (await this.getAgentProfit(plan.itinerary_plan_ID)).profit
  : undefined;

const response: ItineraryDetailsResponseDto = {
  quoteId: plan.itinerary_quote_ID ?? '',
  planId: plan.itinerary_plan_ID,
  selectedHotelGroupType,
   ...(historical || revisions.length > 1 ? { quoteRevision: {
     historical,
     entries: revisions.map((entry) => ({
       quoteId: entry.quote_id,
       number: entry.revision_number,
       reasons: Array.isArray(entry.reasons) ? entry.reasons.filter((reason): reason is string => typeof reason === 'string') : [],
       changedAt: entry.changed_at.toISOString(),
       changedBy: revisionAuthors.get(entry.changed_by) ?? null,
       overallCost: entry.quote_id === quoteId ? overallCost : entry.overall_cost?.toFixed(2) ?? null,
       current: !entry.superseded_at,
     })),
   } } : {}),

  ...(canViewAgentProfit
    ? { agentSellingProfit: savedAgentProfit }
    : {}),

  continuedFromPlanId:
    continuedFromPlanId > 0
      ? continuedFromPlanId
      : null,

  continuedFromQuoteId,

  continuationRootQuoteId:
    String(
      (plan as any).continuation_root_quote_ID || '',
    ).trim() || null,

  routeFamilyBaseQuoteId:
    parsedRouteFamilyQuote?.baseQuoteId ?? null,
      routeVariantIndex: parsedRouteFamilyQuote?.routeVariantIndex ?? null,
      routeOptions: siblingRouteOptions,
      siblingRoutes: siblingRouteOptions,
      suggestedRoutes: siblingRouteOptions,
      itineraryPreference: normalizedItineraryPreference,
      itineraryType: Number((plan as any).itinerary_type || 0),
      guideForItinerary: Number((plan as any).guide_for_itinerary || 0),
      preferred_hotel_category: (plan as any).preferred_hotel_category ?? null,
      preferredHotelCategory: (plan as any).preferred_hotel_category ?? null,
      hotel_facilities: (plan as any).hotel_facilities ?? null,
      hotelFacilities: (plan as any).hotel_facilities ?? null,
     isConfirmed: !!confirmedPlan,
confirmedVehiclePreviewRows,
confirmed_itinerary_plan_ID: confirmedPlan?.confirmed_itinerary_plan_ID,
      special_instructions: specialInstructions,
      transport_trip_type: readTransportTripType((plan as any).transport_trip_type),
      transport_local_package_hours: (plan as any).transport_local_package_hours ?? null,
      transport_local_package_km: (plan as any).transport_local_package_km ?? null,
      specialInstructions,
      special_instruction: specialInstructions,
      specialInstruction: specialInstructions,
      transport_early_arrival_option: (plan as any).transport_early_arrival_option ?? null,
    transport_early_arrival_hotel_name: (plan as any).transport_early_arrival_hotel_name ?? null,
transport_overnight_location_name: (plan as any).transport_overnight_location_name ?? null,
transport_early_arrival_location_name: (plan as any).transport_early_arrival_location_name ?? null,
      transport_early_arrival_rest_minutes: (plan as any).transport_early_arrival_rest_minutes ?? null,
      earlyArrivalPreferenceMessage: getTransportEarlyArrivalMessage(
        (plan as any).transport_early_arrival_option,
      ),
      dateRange,
      dayCount: Number((plan as any).no_of_days || days.length || 0),
      nightCount: Number((plan as any).no_of_nights || 0),
      roomCount,
      extraBed: isVehicleOnly ? 0 : (plan.total_extra_bed ?? 0),
      childWithBed: plan.total_child_with_bed ?? 0,
      childWithoutBed: plan.total_child_without_bed ?? 0,
      adults: plan.total_adult ?? 0,
      children: plan.total_children ?? 0,
      infants: plan.total_infants ?? 0,
 overallCost,
meal_plan_code: (plan as any).meal_plan_code ?? null,
mealPlanCode: (plan as any).meal_plan_code ?? null,

// Guest food preference for frontend day-wise header
food_type: guestFoodPreference,
foodType: guestFoodPreference,
food_type_name: guestFoodPreference,
foodTypeName: guestFoodPreference,
guest_food_preference: guestFoodPreference,
guestFoodPreference: guestFoodPreference,
guest_food_preference_name: guestFoodPreference,
guestFoodPreferenceName: guestFoodPreference,

  days,

vehicles: visibleVehicles,
vehicleSelections,
vehicleRateAvailability,
packageIncludes: {
        description: '',
        houseBoatNote: '',
        rateNote: '',
        vehicleTermsCondition,
      },
      costBreakdown: visibleCostBreakdown,
    };
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details',
      planId,
      quoteId,
      step: 'final_response_mapping',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    return response;
  }


 // ---------------------------------------------------------------------------
 // Latest Itineraries DataTable (unchanged logic, just using helpers)
 // ---------------------------------------------------------------------------
  async getLatestItinerariesDataTable(
    q: LatestItineraryQueryDto,
    req: any,
  ) {
    const rawQuery: any = (req as any)?.query ?? {};

    const searchValue =
      (rawQuery.search &&
        (rawQuery.search.value ?? rawQuery.search['value'])) ||
      rawQuery['search[value]'] ||
      '';

    const draw = Number(q.draw ?? rawQuery.draw ?? 0) || 0;
    const start = Number(q.start ?? rawQuery.start ?? 0) || 0;
    const limit = Number(q.length ?? rawQuery.length ?? 10) || 10;

    const startDateRaw = this.parseDate(
      q.start_date ?? rawQuery.start_date ?? null,
    );
    const endDateRaw = this.parseDate(
      q.end_date ?? rawQuery.end_date ?? null,
    );

    const startDate = startDateRaw ? this.startOfDay(startDateRaw) : null;
    const endDate = endDateRaw ? this.endOfDay(endDateRaw) : null;

    const source_location = String(
      q.source_location ?? rawQuery.source_location ?? '',
    ).trim();
    const destination_location = String(
      q.destination_location ?? rawQuery.destination_location ?? '',
    ).trim();

    const filter_agent_id =
      Number(q.agent_id ?? rawQuery.agent_id ?? 0) || 0;
    const filter_staff_id =
      Number(q.staff_id ?? rawQuery.staff_id ?? 0) || 0;

    const u: any = (req as any).user ?? {};
    const logged_user_level =
      Number(u.roleID ?? u.roleId ?? u.role ?? 0) || 0;
    const input_staff_id = Number(u.staff_id ?? u.staffId ?? 0) || 0;
    const input_agent_id = Number(u.agent_id ?? u.agentId ?? 0) || 0;
    const vehicleAgent = logged_user_level === SystemRole.VEHICLE_AGENT;

    const s = String(searchValue ?? '').trim();

let roleOr: any | null = null;

// Only Travel Experts can view all Latest Itineraries.
const canViewAllLatestItineraries =
  input_staff_id > 0 &&
  (
    logged_user_level === SystemRole.TRAVEL_EXPERT ||
    isLegacyTravelExpertUser(u)
  );

if (canViewAllLatestItineraries) {
  // No creator or assigned-Agent restriction.
  roleOr = null;
} else if (vehicleAgent) {
  roleOr = {
    agent_id:
      input_agent_id > 0
        ? input_agent_id
        : -1,

    itinerary_preference:
      2,
  };
} else if (
  (
    logged_user_level ===
      SystemRole.STAFF ||
    logged_user_level ===
      SystemRole.TRAVEL_EXPERT
  ) &&
  input_staff_id > 0
) {
  const teAgents =
    await this.prisma
      .dvi_agent
      .findMany({
        where: {
          travel_expert_id:
            input_staff_id,

          deleted: 0,
        },

        select: {
          agent_ID: true,
        },
      });

  const teAgentIds =
    teAgents
      .map((a) =>
        Number(
          a.agent_ID,
        ),
      )
      .filter(
        (n) => n > 0,
      );

  /*
   * Converted Travel Expert keeps
   * their former Agent ID only for
   * historical access.
   */
  const accessibleAgentIds = [
    ...new Set([
      ...teAgentIds,

      ...(
        logged_user_level ===
          SystemRole.TRAVEL_EXPERT &&
        input_agent_id > 0
          ? [
              input_agent_id,
            ]
          : []
      ),
    ]),
  ];

  roleOr = {
    OR: [
      /*
       * Travel Expert's own
       * staff-created itineraries.
       */
      {
        staff_id:
          input_staff_id,
      },

      /*
       * Assigned Agents +
       * converted account's
       * historical Agent data.
       */
      ...(accessibleAgentIds.length
        ? [
            {
              agent_id: {
                in:
                  accessibleAgentIds,
              },
            },
          ]
        : []),
    ],
  };
} else if (
  logged_user_level ===
    SystemRole.AGENT &&
  input_agent_id > 0
) {
      const agentStaff = await this.prisma.dvi_staff_details.findMany({
        where: {
          agent_id: input_agent_id,
        } as any,
        select: { staff_id: true },
      });
      const agentStaffIds = agentStaff
        .map((x) => Number(x.staff_id))
        .filter((n) => n > 0);

      roleOr = {
        OR: [
          { agent_id: input_agent_id },
          ...(agentStaffIds.length ? [{ staff_id: { in: agentStaffIds } }] : []),
        ],
      };
    }

    let searchOr: any[] = [];
    if (s) {
      const staffMatches = await this.prisma.dvi_staff_details.findMany({
        where: {
          staff_name: { contains: s },
        } as any,
        select: { staff_id: true },
        take: 500,
      });
      const staffIdsByName = staffMatches
        .map((x) => Number(x.staff_id))
        .filter((n) => n > 0);

      const agentMatches = await this.prisma.dvi_agent.findMany({
        where: {
          agent_name: { contains: s },
        } as any,
        select: { agent_ID: true },
        take: 500,
      });
      const agentIdsByName = agentMatches
        .map((x) => Number(x.agent_ID))
        .filter((n) => n > 0);

      const userMatches = await this.prisma.dvi_users.findMany({
        where: {
          OR: [
            { username: { contains: s } },
            ...(staffIdsByName.length
              ? [{ staff_id: { in: staffIdsByName } }]
              : []),
            ...(agentIdsByName.length
              ? [{ agent_id: { in: agentIdsByName } }]
              : []),
          ],
        } as any,
        select: { userID: true },
        take: 1000,
      });
      const userIdsBySearch = userMatches
        .map((x) => Number(x.userID))
        .filter((n) => n > 0);

      const confirmedMatches =
        await this.prisma.dvi_confirmed_itinerary_plan_details.findMany(
          {
            where: {
              deleted: 0,
              itinerary_quote_ID: { contains: s },
            } as any,
            select: { itinerary_plan_ID: true },
            take: 1000,
          },
        );
      const planIdsByConfirmed = confirmedMatches
        .map((x) => Number(x.itinerary_plan_ID))
        .filter((n) => n > 0);

      searchOr = [
        { arrival_location: { contains: s } },
        { departure_location: { contains: s } },
        { itinerary_quote_ID: { contains: s } },
        ...(userIdsBySearch.length
          ? [{ createdby: { in: userIdsBySearch } }]
          : []),
        ...(planIdsByConfirmed.length
          ? [{ itinerary_plan_ID: { in: planIdsByConfirmed } }]
          : []),
      ];
    }

    // Keep access scope and search criteria as separate AND clauses. Spreading
    // both objects into the same level would make the later search OR replace
    // the Agent/Travel Expert scope.
    const where: any = {
      deleted: 0,
      AND: [
        ...(roleOr ? [roleOr] : []),
        ...(s ? [{ OR: searchOr }] : []),
        { OR: [{ quote_revision: { is: null } }, { quote_revision: { is: { status: 'READY', superseded_at: null } } }] },
      ],
    };

    if (startDate) {
      where.trip_start_date_and_time = {
        ...(where.trip_start_date_and_time ?? {}),
        gte: startDate,
      };
    }
    if (endDate) {
      where.trip_end_date_and_time = {
        ...(where.trip_end_date_and_time ?? {}),
        lte: endDate,
      };
    }

    if (source_location) where.arrival_location = source_location;
    if (destination_location) where.departure_location = destination_location;

if (!vehicleAgent && filter_agent_id > 0) where.agent_id = filter_agent_id;
if (!vehicleAgent && filter_staff_id > 0) where.staff_id = filter_staff_id;

where.AND.push({
  OR: [
    { continuation_root_quote_ID: null },
    { continuation_root_quote_ID: '' },
  ],
});

    // The latest page contains draft plans only. The previous implementation
    // loaded every non-deleted plan, loaded all related users/staff/agents,
    // and only then sliced the array in memory. On staging this made a
    // request for 10 rows consume the whole table and could keep the API
    // process above 1 GB.
    //
    // Prisma has no relation between the draft and confirmed plan models, so
    // fetch only the confirmed plan IDs and use them as a database predicate.
    // The plan rows themselves are now paged by MySQL.
    const confirmedPlanRows = await this.prisma.dvi_confirmed_itinerary_plan_details.findMany({
      select: { itinerary_plan_ID: true },
    });
    const confirmedPlanIds = [
      ...new Set(
        confirmedPlanRows
          .map((row: any) => Number(row.itinerary_plan_ID))
          .filter((id: number) => id > 0),
      ),
    ];

    const latestWhere = confirmedPlanIds.length
      ? {
          ...where,
          NOT: { itinerary_plan_ID: { in: confirmedPlanIds } },
        }
      : where;

    const [totalRecords, plans] = await Promise.all([
      this.prisma.dvi_itinerary_plan_details.count({ where: latestWhere }),
      this.prisma.dvi_itinerary_plan_details.findMany({
        where: latestWhere,
        skip: start,
        take: limit,
        orderBy: { itinerary_plan_ID: 'desc' },
        select: {
  itinerary_plan_ID: true,
  arrival_location: true,
  departure_location: true,
  trip_start_date_and_time: true,
  trip_end_date_and_time: true,
  expecting_budget: true,
  itinerary_quote_ID: true,
  continuation_root_quote_ID: true,
  no_of_routes: true,
        no_of_days: true,
        no_of_nights: true,
        total_adult: true,
        total_children: true,
        total_infants: true,
        itinerary_preference: true,
        preferred_room_count: true,
        total_extra_bed: true,
        status: true,
        deleted: true,
        createdon: true,
        createdby: true,
        staff_id: true,
        agent_id: true,
        } as any,
          }),
    ]);

    const rootQuoteIds = plans
      .map((p: any) => String(p.itinerary_quote_ID || '').trim())
      .filter(Boolean);

    const continuationRows = rootQuoteIds.length
      ? await this.prisma.dvi_itinerary_plan_details.findMany({
          where: {
            deleted: 0,
            continuation_root_quote_ID: {
              in: rootQuoteIds,
            },
            ...(roleOr ? { AND: [roleOr] } : {}),
            ...(confirmedPlanIds.length
              ? {
                  NOT: {
                    itinerary_plan_ID: {
                      in: confirmedPlanIds,
                    },
                  },
                }
              : {}),
          },
          select: {
            itinerary_plan_ID: true,
            itinerary_quote_ID: true,
            continuation_root_quote_ID: true,
          },
          orderBy: {
            itinerary_plan_ID: 'desc',
          },
        })
      : [];

    const latestContinuationByRoot = new Map<string, string>();

    for (const row of continuationRows) {
      const rootQuoteId = String(
        row.continuation_root_quote_ID || '',
      ).trim();

      const childQuoteId = String(
        row.itinerary_quote_ID || '',
      ).trim();

      if (
        rootQuoteId &&
        childQuoteId &&
        !latestContinuationByRoot.has(rootQuoteId)
      ) {
        latestContinuationByRoot.set(rootQuoteId, childQuoteId);
      }
    }

    const createdByUserIds = plans
      .map((p: any) => Number(p.createdby))
      .filter((n) => n > 0);

    const users = createdByUserIds.length
      ? await this.prisma.dvi_users.findMany({
          where: { userID: { in: createdByUserIds } } as any,
          select: {
            userID: true,
            roleID: true,
            staff_id: true,
            agent_id: true,
            username: true,
          },
        })
      : [];
    const userMap = new Map<number, any>();
    for (const uu of users as any[]) userMap.set(Number(uu.userID), uu);

    const staffIds = Array.from(
      new Set(
        (users as any[])
          .map((x) => Number(x.staff_id))
          .filter((n) => n > 0),
      ),
    );
    const agentIds = Array.from(
      new Set(
        (users as any[])
          .map((x) => Number(x.agent_id))
          .filter((n) => n > 0),
      ),
    );

    const staffRows = staffIds.length
      ? await this.prisma.dvi_staff_details.findMany({
          where: { staff_id: { in: staffIds } } as any,
          select: { staff_id: true, staff_name: true },
        })
      : [];
    const staffMap = new Map<number, string>();
    for (const st of staffRows as any[])
      staffMap.set(Number(st.staff_id), String(st.staff_name ?? ''));

    const agentRows = agentIds.length
      ? await this.prisma.dvi_agent.findMany({
          where: { agent_ID: { in: agentIds } } as any,
          select: { agent_ID: true, agent_name: true },
        })
      : [];
    const agentMap = new Map<number, string>();
    for (const ag of agentRows as any[])
      agentMap.set(Number(ag.agent_ID), String(ag.agent_name ?? ''));

    let counter = start;

    const data = (plans ?? []).map((p: any) => {
      counter++;

      const pid = Number(p.itinerary_plan_ID ?? 0) || 0;
      const uRec = userMap.get(Number(p.createdby ?? 0)) ?? null;

      const roleID = Number(uRec?.roleID ?? 0) || 0;
      const staff_id = Number(uRec?.staff_id ?? 0) || 0;
      const agent_id = Number(uRec?.agent_id ?? 0) || 0;

      const staff_name = staff_id ? staffMap.get(staff_id) ?? '' : '';
      const agent_name = agent_id ? agentMap.get(agent_id) ?? '' : '';

      let username = '';
      if (roleID === 1) {
        username = String(uRec?.username ?? '');
      } else if (roleID === 3 && staff_id !== 0 && agent_id === 0) {
        username = `Travel Expert - <br>${staff_name}`;
      } else if (roleID === 4 && staff_id === 0 && agent_id !== 0) {
        username = `Agent - <br>${agent_name}`;
      } else if (roleID === 4 && staff_id !== 0 && agent_id !== 0) {
        username = `Agent - <br>${staff_name}`;
      } else if (roleID === 5 && staff_id !== 0 && agent_id === 0) {
        username = `Guide - <br>${staff_name}`;
      }

      const total_adult = Number(p.total_adult ?? 0) || 0;
      const total_children = Number(p.total_children ?? 0) || 0;
      const total_infants = Number(p.total_infants ?? 0) || 0;

      const total_members = `<span>Adult - ${total_adult}</br>Children - ${total_children}</br>Infants - ${total_infants}</span>`;

    return {
  counter,
  modify: pid,
  itinerary_quote_ID: String(p.itinerary_quote_ID ?? '') || null,
  continuation_root_quote_ID:
    String(p.continuation_root_quote_ID ?? '').trim() || null,
  latest_continuation_quote_ID:
    latestContinuationByRoot.get(
      String(p.itinerary_quote_ID || '').trim(),
    ) || null,
  itinerary_booking_ID: null,
        arrival_location: p.arrival_location ?? '',
        departure_location: p.departure_location ?? '',
        itinerary_preference:
          Number(p.itinerary_preference ?? 0) || 0,
        no_of_days_and_nights: `${
          Number(p.no_of_nights ?? 0) || 0
        }&${Number(p.no_of_days ?? 0) || 0}`,
        no_of_person: total_members,
        trip_start_date_and_time: this.formatTripDateTime(
          p.trip_start_date_and_time,
        ),
        trip_end_date_and_time: this.formatTripDateTime(
          p.trip_end_date_and_time,
        ),
        total_adult,
        total_children,
        total_infants,
        username,
        createdon: this.formatCreatedOn(p.createdon),
      };
    });

    return {
      draw,
      recordsTotal: totalRecords,
      recordsFiltered: totalRecords,
      data,
    };
  }


  async findOne(id: number, groupType?: number, viewerRole?: unknown) {
    const apiStartedAt = Date.now();
    let stepStartedAt = apiStartedAt;
    const plan = await this.prisma.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: id },
    });
    if (!plan) throw new NotFoundException('Itinerary not found');
    stepStartedAt = this.logItineraryApiTiming({
      api: 'itinerary_details_by_id',
      planId: id,
      quoteId: String(plan?.itinerary_quote_ID || ''),
      step: 'plan_lookup_by_id',
      startedAt: apiStartedAt,
      stepStartedAt,
    });

    const quoteId = plan.itinerary_quote_ID;
    if (!quoteId) throw new NotFoundException('Quote ID not found for this plan');
    return this.getItineraryDetails(quoteId, groupType, viewerRole);
  }

  async findOneOld(id: number, groupType?: number) {
    const plan = await this.prisma.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: id },
    });
    if (!plan) throw new NotFoundException('Itinerary not found');

    const routes = await this.prisma.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: id, deleted: 0 },
    });

 // Fetch via routes for all routes in this plan
    const viaRoutesRaw = await this.prisma.dvi_itinerary_via_route_details.findMany({
      where: { itinerary_plan_ID: id, deleted: 0 },
    });

 // Group via routes by route ID
    const viaRoutesByRouteId = new Map<number, any[]>();
    for (const vr of viaRoutesRaw) {
      const routeId = Number(vr.itinerary_route_ID);
      if (!viaRoutesByRouteId.has(routeId)) {
        viaRoutesByRouteId.set(routeId, []);
      }
      viaRoutesByRouteId.get(routeId)!.push({
        itinerary_via_location_ID: Number(vr.itinerary_via_location_ID),
        itinerary_via_location_name: vr.itinerary_via_location_name,
      });
    }

 // Add via_routes array to each route
    const routesWithVia = routes.map(r => ({
      ...r,
      via_routes: viaRoutesByRouteId.get(Number(r.itinerary_route_ID)) || [],
    }));

    const hotspots =
      await this.prisma.dvi_itinerary_route_hotspot_details.findMany({
        where: { itinerary_plan_ID: id, deleted: 0 },
      });

    const vehicles =
      await this.prisma.dvi_itinerary_plan_vehicle_details.findMany({
        where: { itinerary_plan_id: id, deleted: 0 },
      });

    const travellers =
      await this.prisma.dvi_itinerary_traveller_details.findMany({
        where: { itinerary_plan_ID: id, deleted: 0 },
      });

    return { plan, routes: routesWithVia, hotspots, vehicles, travellers };
  }
}
