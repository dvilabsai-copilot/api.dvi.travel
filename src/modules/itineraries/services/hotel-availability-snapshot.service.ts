import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { createConnection } from 'mysql2/promise';
import { hotelDatesBetween, withEarlyArrivalHotelCheckIn } from '../utils/early-arrival-hotel-window.util';
import { PrismaService } from '../../../prisma.service';
import {
  ItineraryHotelDetailsService,
  ItineraryHotelDetailsResponseDto,
  ItineraryHotelRowDto,
  ItineraryHotelTabDto,
} from '../itinerary-hotel-details.service';
import { ItineraryHotelDetailsTboService } from '../itinerary-hotel-details-tbo.service';
import { OfflineHotelCatalogService, selectOfflineRouteNightlyRate } from './offline-hotel-catalog.service';
import { HotelAvailabilityTimingLogger } from './hotel-availability-timing.logger';
import { getHouseboatCityRouteIds, loadHouseboatCities, matchesHouseboatPreference, sameHouseboatPreference } from '../utils/houseboat-city-policy.util';
import {
  hotelDisplaySnapshot,
  hotelBookingTerms,
  compareHotelAvailabilityOffers,
  hotelOptionKey,
  hotelSelectionKey,
  hotelSelectionKeyFromRow,
  isProtectedHotelSelection,
  isSpecialHotelPlanRow,
  hotelPropertyMatchesSelection,
  hotelRateMatchesSelection,
  optionMatchesSelection,
  normalizeSupplierRateIdentity,
  parseHotelSelectionSnapshot,
  selectionOriginFromRow,
  selectedOptionKeyFromRow,
  buildAutoSelectionIdentity,
  strictAutoSelectionIdentityMatches,
  hasCommercialHotelIdentity,
  resolvePersistedHotelIdentity,
} from '../utils/hotel-selection-identity.util';
import { getFrozenRevisionHotels } from './itinerary-revision.service';
import { normalizeHotelStarRating } from '../utils/hotel-category.util';
import { isHotelDropdownBookable } from '../utils/hotel-dropdown-bookability.util';
import { normalizeCityName } from '../utils/city-normalization.util';
import { toDatabaseBusinessDate } from '../utils/itinerary.utils';
import { verifyTboAvailabilityFallbackCode } from '../../hotels/utils/tbo-availability-fallback-codes.util';
import {
  buildHotelSelectionState,
  resolveHotelRequiredRoutes,
  synchronizeHotelTabTotals,
} from '../utils/hotel-selection-view-state.util';
import {
  mapHotelCategoryLabelToStar,
  resolveHotelRecommendationAlgorithm,
} from './hotel-recommendation-package.service';
import {
  inferCanonicalHotelRatePlanCode,
  inferCanonicalHotelRatePlanCodeFromMealFlags,
  inferCanonicalHotelRatePlanCodeFromMealText,
} from '../../hotels/hotel-rate-plans';
import {
  applyMapDinnerFallbackToRows,
  filterEpRows,
  getTboBatchMealPlanQuotes,
  projectTboBatchRecommendationNight,
  type TboMapFallbackConfig,
} from '../utils/tbo-map-fallback.util';
import { hotelStayNights, hotelStayTotal } from '../utils/hotel-stay-pricing.util';
import { HotelPricingService } from '../hotels/hotel-pricing.service';
import { projectHotelPayablePricing } from '../utils/hotel-payable-pricing.util';
import { buildHotelCardQuote } from '../utils/hotel-card-quote.util';
import { assertTboMultiBatchStay, describeTboBatchRoomPrices, getTboBatchSearchTotal, isFreshTboMultiBatchStay, priceTboMultiBatchStay } from '../../hotels/utils/tbo-multi-batch-stay.util';
import { allocateTboRouteNightPricing } from '../../hotels/utils/tbo-room-night-pricing';
import {
  normalizeAxisRoomsChildSupplement,
  resolveHotelSupplementPricing,
  resolveOfflineHotelPayablePricing,
} from '../utils/hotel-selection-pricing.util';
import {
  decorateHotelCardPricing,
  hotelCardPayableAmount,
} from '../utils/hotel-card-pricing.util';
import { TboMasterGalleryService } from '../../hotels/services/tbo-master-gallery.service';

type PersistedReadFallback = () => Promise<ItineraryHotelDetailsResponseDto>;

type SnapshotReadOptions = {
  page?: number;
  pageSize?: number;
  groupType?: number;
  itineraryRouteId?: number;
};

const EMPTY_AVAILABILITY_MARKER = '__EMPTY_HOTEL_AVAILABILITY__';
const USER_REMOVED_SELECTION_ORIGIN = 'USER_REMOVED';

export type HotelAvailabilityChangeType =
  | 'AUTO_SELECTION_CHANGED'
  | 'PRICE_CHANGED'
  | 'ROOM_TYPE_CHANGED'
  | 'MEAL_PLAN_CHANGED'
  | 'RATE_CHANGED'
  | 'BOOKING_TERMS_CHANGED'
  | 'SELECTION_UNAVAILABLE'
  | 'BECAME_AVAILABLE'
  | 'OFFLINE_APPROVAL_CHANGED'
  | 'SELECTION_DEDUPED'
  | 'SELECTION_REPLACED';

export type HotelAvailabilityChange = {
  changeType: HotelAvailabilityChangeType;
  selectionId?: number;
  requiresAcceptance?: boolean;
  bookingTermChanges?: Array<{ label: string; previous: string; current: string }>;
  routeId: number;
  day?: number | string | null;
  date?: string | null;
  destination?: string | null;
  groupType: number;
  previous?: Record<string, unknown> | null;
  current?: Record<string, unknown> | null;
  previousPrice?: number | null;
  currentPrice?: number | null;
  priceDelta?: number | null;
  selectionOrigin?: string;
};

export type HotelAvailabilityChangeSummary = {
  hasChanges: boolean;
  totalChanges: number;
  changes: HotelAvailabilityChange[];
};

type HotelAvailabilityProposal = {
  selectionId: number;
  revision: string;
  origin: string;
  searchRunId: string;
  option: Record<string, unknown>;
};

export type EmptyHotelStayBlock = {
  routeIds: number[];
  dayNumbers: number[];
  dates: string[];
  destination: string;
};

/**
 * Coordinates fresh hotel searches with durable itinerary selections.
 * Search inventory lives only in the current request/response; ordinary reads
 * are reconstructed from selected plan and room-detail rows.
 */
@Injectable()
export class HotelAvailabilitySnapshotService {
  private readonly logger = new Logger(HotelAvailabilitySnapshotService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tboHotelDetails: ItineraryHotelDetailsTboService,
    private readonly offlineHotelCatalog: OfflineHotelCatalogService,
    private readonly persistedHotelDetails: ItineraryHotelDetailsService,
    @Optional() private readonly tboMasterGallery?: TboMasterGalleryService,
    private readonly hotelPricingService: HotelPricingService = new HotelPricingService(prisma),
  ) {}

  optionKey(row: any): string {
    return hotelOptionKey(row);
  }

  /** Remove an identity-less display copy when real supplier rates exist. */
  private canonicalizeRateOptions(parent: any, options: any[]): any[] {
    const normalized = (options || []).filter((option: any) => option && typeof option === 'object');
    const normalizeSupplierRoomIdentity = (option: any): any => {
      const provider = text(option?.provider || parent?.provider);
      if (provider !== 'hobse') return option;
      try {
        const reference = option?.searchReference || option?.search_reference;
        const parsed = typeof reference === 'string' ? JSON.parse(reference) : reference;
        const roomCode = String(parsed?.roomCode || '').trim();
        return roomCode ? { ...option, roomTypeId: roomCode, roomCode } : option;
      } catch {
        return option;
      }
    };
    const hasExplicitRate = (option: any): boolean => [
      option.rateOptionId, option.rate_option_id, option.bookingCode,
      option.booking_code, option.searchReference, option.search_reference,
      option.rateId, option.rate_id, option.optionKey, option.option_key,
    ].some((value: any) => String(value ?? '').trim().length > 0);
    if (!normalized.some(hasExplicitRate)) return normalized;
    const text = (value: any) => String(value ?? '').trim().toLowerCase();
    const amount = (value: any) => Number(Number(value ?? 0).toFixed(2));
    const sameDisplayCopy = (option: any): boolean =>
      text(option.provider || option.hotel_provider) === text(parent.provider || parent.hotel_provider) &&
      text(option.providerHotelCode || option.provider_hotel_code || option.hotelCode || option.hotel_code) ===
        text(parent.providerHotelCode || parent.provider_hotel_code || parent.hotelCode || parent.hotel_code) &&
      text(option.roomTypeId || option.room_type_id || option.roomId || option.room_id || option.roomType) ===
        text(parent.roomTypeId || parent.room_type_id || parent.roomId || parent.room_id || parent.roomType) &&
      text(option.mealPlan || option.meal_plan || option.mealPlanCode) ===
        text(parent.mealPlan || parent.meal_plan || parent.mealPlanCode) &&
      amount(option.baseTotalPrice || option.baseStayPrice || option.baseHotelCost || option.basePricePerNight) ===
        amount(parent.baseTotalPrice || parent.baseStayPrice || parent.baseHotelCost || parent.basePricePerNight) &&
      amount(option.totalPrice || option.totalStayPrice || option.totalAmount || option.pricePerNight) ===
        amount(parent.totalPrice || parent.totalStayPrice || parent.totalAmount || parent.pricePerNight);
    const canonical = new Map<string, any>();
    for (const sourceOption of normalized) {
      const option = normalizeSupplierRoomIdentity(sourceOption);
      const supplierRate = text(
        option.rateOptionId || option.rate_option_id || option.bookingCode || option.booking_code ||
        option.searchReference || option.search_reference || option.rateId || option.rate_id ||
        option.optionKey || option.option_key,
      );
      if (!supplierRate && sameDisplayCopy(option)) continue;
      // A supplier rate identity is stronger than a later normalized room
      // identity. Raw supplier rows may omit roomTypeId while the normalized
      // copy fills it from searchReference; including both fields would keep
      // the same rate twice. Only use room identity as a fallback when the
      // supplier did not provide any rate identity.
      const room = text(option.roomTypeId || option.room_type_id || option.roomId || option.room_id || option.roomType);
      const key = [
        text(option.provider || option.hotel_provider || parent.provider),
        supplierRate || `room:${room}`,
        supplierRate ? '' : room,
        text(option.mealPlan || option.meal_plan || option.mealPlanCode),
      ].join('|');
      const existing = canonical.get(key);
      if (!existing) {
        canonical.set(key, option);
        continue;
      }
      const existingBase = amount(existing.baseTotalPrice || existing.baseStayPrice || existing.baseHotelCost || existing.basePricePerNight);
      const optionBase = amount(option.baseTotalPrice || option.baseStayPrice || option.baseHotelCost || option.basePricePerNight);
      const existingIsRouteNight = existing.offlineRouteNightApplied === true;
      const optionIsRouteNight = option.offlineRouteNightApplied === true;
      // If the same supplier identity appears once raw and once projected,
      // the lower base is the supplier amount. Keep legitimate distinct rates
      // separate by their supplier identity/room/meal key above.
      // Offline continuous-stay rows are also emitted as route-night rows.
      // The route-night projection is authoritative for the route being
      // persisted; never let the anchor-night copy win just because its
      // amount is lower.
      if (optionIsRouteNight !== existingIsRouteNight) {
        if (optionIsRouteNight) canonical.set(key, { ...existing, ...option });
      } else if (optionBase > 0 && (existingBase <= 0 || optionBase < existingBase)) {
        canonical.set(key, { ...existing, ...option });
      } else if (existing) {
        canonical.set(key, { ...option, ...existing });
      }
    }
    return Array.from(canonical.values());
  }

  private money(amount: number): number {
    return Math.round(Number(amount || 0) * 100) / 100;
  }

  /**
   * Rebuild component-priced selection amounts from the current row and the
   * persisted selection snapshot. Both automatic and explicit selections pass
   * through this decorator, so the tooltip and itinerary totals use one source
   * of truth even when a legacy row stored a zero aggregate supplement amount.
   */
  private normalizeSelectedComponentPricing(
    selection: any,
    row: any,
    snapshot: Record<string, any> | null | undefined,
    baseTotal: number,
    marginPercentage: number,
  ): Record<string, number> | null {
    const provider = String(
      selection?.hotel_provider || selection?.provider ||
      snapshot?.provider || snapshot?.hotel_provider ||
      row?.provider || row?.hotel_provider || '',
    ).trim().toLowerCase();
    if (!['offline', 'axisrooms'].includes(provider) || baseTotal <= 0) return null;

    const positive = (...values: unknown[]): number => {
      for (const value of values) {
        const amount = Number(value ?? 0);
        if (Number.isFinite(amount) && amount > 0) return amount;
      }
      return 0;
    };
    const count = (...values: unknown[]): number => Math.max(
      Math.trunc(positive(...values)),
      0,
    );

    const extraBedCount = count(
      snapshot?.extraBedCount, snapshot?.extra_bed_count,
      selection?.room_extra_bed_count, selection?.total_extra_bed,
      row?.extraBedCount, row?.extra_bed_count, row?.total_extra_bed,
    );
    const extraBedRate = positive(
      snapshot?.extraBedRate, snapshot?.extra_bed_rate,
      selection?.room_extra_bed_rate,
      row?.extraBedRate, row?.extra_bed_rate,
    );
    const extraBedAmount = positive(
      snapshot?.extraBedAmount, snapshot?.extra_bed_amount,
      snapshot?.extraBedCost, snapshot?.total_extra_bed_cost,
      selection?.total_extra_bed_cost,
      row?.extraBedAmount, row?.extra_bed_amount,
      row?.extraBedCost, row?.total_extra_bed_cost,
    );

    const childWithBedCount = count(
      snapshot?.childWithBedCount, snapshot?.child_with_bed_count,
      selection?.room_cwb_count, selection?.total_child_with_bed,
      row?.childWithBedCount, row?.child_with_bed_count, row?.total_child_with_bed,
    );
    const childWithBedRate = positive(
      snapshot?.childWithBedRate, snapshot?.child_with_bed_rate,
      row?.childWithBedRate, row?.child_with_bed_rate,
    );
    const childWithBedAmount = positive(
      snapshot?.childWithBedAmount, snapshot?.child_with_bed_amount,
      snapshot?.childWithBedCost, snapshot?.total_childwith_bed_cost,
      selection?.total_childwith_bed_cost,
      row?.childWithBedAmount, row?.child_with_bed_amount,
      row?.childWithBedCost, row?.total_childwith_bed_cost,
    );

    const childWithoutBedCount = count(
      snapshot?.childWithoutBedCount, snapshot?.child_without_bed_count,
      selection?.room_cnb_count, selection?.total_child_without_bed,
      row?.childWithoutBedCount, row?.child_without_bed_count, row?.total_child_without_bed,
    );
    const childWithoutBedRate = positive(
      snapshot?.childWithoutBedRate, snapshot?.child_without_bed_rate,
      row?.childWithoutBedRate, row?.child_without_bed_rate,
    );
    const childWithoutBedAmount = positive(
      snapshot?.childWithoutBedAmount, snapshot?.child_without_bed_amount,
      snapshot?.childWithoutBedCost, snapshot?.total_childwithout_bed_cost,
      snapshot?.extraChildAmount, snapshot?.extra_child_amount,
      selection?.total_childwithout_bed_cost,
      row?.childWithoutBedAmount, row?.child_without_bed_amount,
      row?.childWithoutBedCost, row?.total_childwithout_bed_cost,
      row?.extraChildAmount, row?.extra_child_amount,
    );

    const source = {
      ...row,
      ...(snapshot || {}),
      ...selection,
      provider,
      hotel_provider: provider,
      baseTotalPrice: baseTotal,
      totalRoomCost: baseTotal,
      extraBedCount,
      extraBedRate,
      extraBedAmount,
      childWithBedCount,
      childWithBedRate,
      childWithBedAmount,
      childWithoutBedCount,
      childWithoutBedRate,
      childWithoutBedAmount,
      hotelMarginPercentage: marginPercentage,
    };
    const projected = projectHotelPayablePricing(source, marginPercentage);
    return {
      extraBedCount: Number(projected.extraBedCount || 0),
      extraBedRate: Number(projected.extraBedRate || 0),
      extraBedAmount: Number(projected.extraBedAmount || 0),
      childWithBedCount: Number(projected.childWithBedCount || 0),
      childWithBedRate: Number(projected.childWithBedRate || 0),
      childWithBedAmount: Number(projected.childWithBedAmount || 0),
      childWithoutBedCount: Number(projected.childWithoutBedCount || 0),
      childWithoutBedRate: Number(projected.childWithoutBedRate || 0),
      childWithoutBedAmount: Number(projected.childWithoutBedAmount || 0),
      hotelMealPlanCost: Number(projected.hotelMealPlanCost || 0),
      totalHotelMealPlanCost: Number(projected.totalHotelMealPlanCost || 0),
      hotelMarginBaseAmount: Number(projected.hotelMarginBaseAmount || 0),
      hotelMarginPercentage: Number(projected.hotelMarginPercentage || 0),
      hotelMarginAmount: Number(projected.hotelMarginAmount || 0),
      hotelMarginTotalAmount: Number(projected.hotelMarginTotalAmount || 0),
      totalPrice: Number(projected.totalPrice || 0),
      totalHotelCost: Number(projected.totalHotelCost || 0),
      totalStayPrice: Number(projected.totalStayPrice || 0),
      pricePerNight: Number(projected.pricePerNight || 0),
    };
  }

  private persistedRateOptionId(option: any, fallback?: unknown): string | null {
    const value = option?.rateOptionId || option?.optionKey || option?.searchReference || option?.bookingCode || fallback;
    const normalized = String(value || '').trim();
    return normalized ? normalized.slice(0, 255) : null;
  }

  private async getPlanPreferredHotelCategories(plan: any): Promise<number[]> {
    const raw = String(plan?.preferred_hotel_category ?? '').trim();
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return this.resolveLogicalHotelCategories(parsed);
    } catch {
      // Legacy plans store this field as comma-separated text.
    }
    return this.resolveLogicalHotelCategories(raw.split(','));
  }

  private async resolveLogicalHotelCategories(values: unknown[]): Promise<number[]> {
    const ids = values.map((value) => Number(value)).filter((value) => Number.isFinite(value) && value > 0);
    if (ids.length === 0) return [];
    const masters = await this.prisma.dvi_hotel_category.findMany({
      where: { hotel_category_id: { in: ids }, deleted: 0 },
      select: { hotel_category_id: true, hotel_category_title: true, hotel_category_code: true },
    });
    const masterById = new Map(masters.map((row: any) => [Number(row.hotel_category_id), row]));
    return Array.from(new Set(ids.map((id) => {
      const master = masterById.get(id);
      return master
        ? mapHotelCategoryLabelToStar(`${master.hotel_category_title || ''} ${master.hotel_category_code || ''}`)
        : id;
    }).filter((value): value is number => Number.isFinite(value) && value > 0))).sort((a, b) => a - b);
  }

  private persistedHotelId(option: any, fallback?: unknown): number | null {
    const value = Number(
      option?.canonicalHotelId ??
      option?.canonical_hotel_id ??
      option?.hotel_id ??
      option?.hotelId ??
      fallback ??
      0,
    );
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  private hasSupplierIdentity(option: any): boolean {
    if (String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() === 'offline') {
      return false;
    }
    return [
      option?.hotelCode,
      option?.providerHotelCode,
      option?.hotel_code,
      option?.rateOptionId,
      option?.optionKey,
      option?.searchReference,
      option?.bookingCode,
    ].some((value) => String(value ?? '').trim().length > 0);
  }

  private normalizeRoomIdentity(value: unknown): string {
    return String(value ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
  }

  private rowMatchesRoomCategorySelection(selection: any, row: any): boolean {
    if (!selection?.__roomCategorySelection) return false;
    const snapshot = parseHotelSelectionSnapshot(selection) as any;
    const selectedHotelId = Number(snapshot?.hotelId || selection?.hotel_id || 0);
    const rowHotelId = Number(
      row?.hotelId ||
      row?.hotel_id ||
      row?.canonicalHotelId ||
      row?.canonical_hotel_id ||
      0,
    );
    if (selectedHotelId > 0 && rowHotelId > 0 && selectedHotelId !== rowHotelId) return false;

    const roomTypeKeys = Array.isArray(snapshot?.roomTypeKeys)
      ? snapshot.roomTypeKeys.map((value: unknown) => this.normalizeRoomIdentity(value)).filter(Boolean)
      : [];
    if (roomTypeKeys.length === 0) return true;

    const rowRoomIdentities = [row?.roomId, row?.roomType, row?.room_type]
      .map((value) => this.normalizeRoomIdentity(value))
      .filter(Boolean);
    return rowRoomIdentities.some((identity) => roomTypeKeys.includes(identity));
  }

  /**
   * Room-category selections are deliberately created without a supplier rate
   * identity. They are only a durable record of the room(s) selected in the
   * room editor. When a fresh availability snapshot contains that room inside
   * `rateOptions`, use the fresh option's money instead of copying the old
   * selection total onto the new row.
   */
  private currentRoomCategoryOption(selection: any, row: any): any | null {
    const rateOptions = Array.isArray(row?.rateOptions) ? row.rateOptions : [];
    return rateOptions.find((option: any) =>
      this.rowMatchesRoomCategorySelection(selection, { ...row, ...option }),
    ) || null;
  }

  /**
   * Resolve one complete fresh rate.  A persisted supplier rate id is the
   * strongest identity; room/meal/price matching is only a fallback for old
   * room-category selections that were saved without a rate id.
   */
  private selectedRateOption(selection: any, row: any): any | null {
    const rateOptions = Array.isArray(row?.rateOptions) ? row.rateOptions : [];
    if (rateOptions.length === 0) return null;
    const snapshot = parseHotelSelectionSnapshot(selection) as any;
    const selectedRateId = String(
      selection?.selected_rate_option_id || snapshot?.rateOptionId || '',
    ).trim();
    if (selectedRateId) {
      const exact = rateOptions.find((option: any) => [
        option?.rateOptionId,
        option?.rate_option_id,
        option?.optionKey,
        option?.searchReference,
        option?.bookingCode,
      ].some((value: unknown) => String(value ?? '').trim() === selectedRateId));
      // Once a persisted canonical rate id exists, an approximate
      // room/meal/price match is unsafe. It can combine the old selected
      // rate's money with another option's room label. The caller must treat
      // a missing exact option as unavailable and reconcile to a fresh
      // complete option instead.
      return exact || null;
    }
    return rateOptions.find((option: any) =>
      optionMatchesSelection(selection, { ...row, ...option }),
    ) || null;
  }

  async readPersisted(
    quoteId: string,
    options: SnapshotReadOptions = {},
    fallback?: PersistedReadFallback,
  ): Promise<ItineraryHotelDetailsResponseDto> {
    const plan = await this.findPlan(quoteId);
    const revision = await this.prisma.dvi_itinerary_quote_revision?.findUnique({
      where: { plan_id: plan.itinerary_plan_ID }, select: { superseded_at: true, frozen_hotels: true },
    });
    if (revision?.superseded_at && revision.frozen_hotels) {
      return getFrozenRevisionHotels(revision.frozen_hotels, options);
    }
    const persistedResponse = fallback
      ? await fallback()
      : await this.persistedHotelDetails.getHotelDetailsByQuoteId(quoteId);
    if (String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true') {
      const persistedHotels = Array.isArray((persistedResponse as any)?.hotels)
        ? (persistedResponse as any).hotels
        : [];
      this.logger.log('[HOTEL_RECOMMENDATION_TRACE] persisted-after-reset', {
        quoteId,
        persistedRows: persistedHotels.length,
        munnarRows: persistedHotels.filter((row: any) =>
          [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || row?.itinerary_route_id || 0)),
        ).length,
        byGroup: persistedHotels.reduce((counts: Record<string, number>, row: any) => {
          const group = String(Number(row?.groupType || row?.group_type || 0));
          counts[group] = (counts[group] || 0) + 1;
          return counts;
        }, {}),
      });
    }
    const sanitized = await this.sanitizeLegacyResponse(persistedResponse, plan);
    const houseboatCities = await loadHouseboatCities(this.prisma);
    const houseboatRoutes = houseboatCities.length > 0
      ? await this.prisma.dvi_itinerary_route_details.findMany({
          where: { itinerary_plan_ID: plan.itinerary_plan_ID, deleted: 0 },
          select: { itinerary_route_ID: true, next_visiting_location: true, location_name: true, prefer_houseboats: true },
        })
      : [];
    const houseboatRouteIds = houseboatRoutes.length > 0
      ? await getHouseboatCityRouteIds(this.prisma, houseboatRoutes, houseboatCities)
      : new Set<number>();
    if (houseboatRouteIds.size > 0) {
      (sanitized as any).hotelAvailability = {
        ...(sanitized as any).hotelAvailability,
        houseboatPreferences: Object.fromEntries(houseboatRoutes
          .filter(route => houseboatRouteIds.has(route.itinerary_route_ID))
          .map(route => [route.itinerary_route_ID, route.prefer_houseboats === true])),
      };
    }
    // Saved selections also supply alternative cards in the other packages.
    // Their normalized nightly payable is authoritative; never reprice it
    // from legacy supplier totals or the trip-wide number of nights.
    const savedQuotes = new Map<string, any>();
    for (const group of (sanitized as any).hotelSelectionState || []) {
      for (const route of group.routes || []) {
        const selected = route.selectionStatus === 'SELECTED' ? route.selected : null;
        if (!selected) continue;
        const payable = Number(selected.pricePerNight);
        const quote = Number.isFinite(payable) && payable > 0 ? {
          basis: 'ROUTE_NIGHT', routeId: Number(route.routeId),
          date: String(route.routeDate || '').slice(0, 10),
          roomCount: Math.max(Number(plan.preferred_room_count || 1), 1),
          currency: String(selected.currency || selected.selectedCurrency || 'INR').toUpperCase(),
          payableAmount: Number(payable.toFixed(2)),
          baseAmount: Number(selected.totalRoomCost || 0),
        } : null;
        route.selected = { ...selected, cardQuote: quote };
        savedQuotes.set(`${Number(group.groupType)}|${Number(route.routeId)}`, quote);
      }
    }
    sanitized.hotels = sanitized.hotels.map((row: any) => {
      const key = `${Number(row.groupType)}|${Number(row.itineraryRouteId || row.routeId)}`;
      return row.isSelected === true && savedQuotes.has(key)
        ? { ...row, cardQuote: savedQuotes.get(key) } : row;
    });
    const persistedInventory = (sanitized as any)?.hotelAvailability?.sharedHotelInventory;
    if (Array.isArray(persistedInventory)) {
      (sanitized as any).hotelAvailability = {
        ...((sanitized as any).hotelAvailability || {}),
        sharedHotelInventory: await this.attachCardQuotes(
          await this.normalizePersistedMealPlanInventory(plan, persistedInventory, houseboatRouteIds), plan,
        ),
      };
    }
    const vsrHotelCardLimit = await this.getVsrHotelCardLimit();
    // The unfiltered page-read is intentionally compact, but it still needs
    // enough identity metadata for the hotel row editor and its load-more
    // action. Project availability in SQL so refresh never rehydrates the large
    // supplier payload to build this directory.
    // Controllers pass page=1 for the unfiltered read as a default, so page
    // alone cannot distinguish a complete snapshot from a paginated request.
    // pageSize=0 is the explicit complete-read contract and must still build
    // the compact hotel directory.
    const isCompleteSnapshotRead = options.pageSize === 0 &&
      !options.groupType &&
      !options.itineraryRouteId;
    if (isCompleteSnapshotRead) {
      const cachedRows = await this.prisma.$queryRaw<Array<{
        route_id: number;
        group_type: number;
        hotel_code: string;
        provider: string;
        hotel_name: string;
        rating: number;
        check_in_date: Date;
        hotelStayCompleteStayBookable: string | null;
        hotelStayIsSelectable: string | null;
        completeStayBookable: string | null;
        isSelectable: string | null;
        isBookable: string | null;
      }>>`
        SELECT c.route_id, c.group_type, c.hotel_code, c.provider, c.hotel_name,
               c.rating, c.check_in_date, availability.*
        FROM dvi_itinerary_hotel_search_cache c
        JOIN JSON_TABLE(
          CASE WHEN JSON_VALID(c.full_payload) THEN c.full_payload ELSE '{}' END,
          '$' COLUMNS (
            hotelStayCompleteStayBookable VARCHAR(5) PATH '$.hotelStayCompleteStayBookable',
            hotelStayIsSelectable VARCHAR(5) PATH '$.hotelStayIsSelectable',
            completeStayBookable VARCHAR(5) PATH '$.completeStayBookable',
            isSelectable VARCHAR(5) PATH '$.isSelectable',
            isBookable VARCHAR(5) PATH '$.isBookable'
          )
        ) availability ON TRUE
        WHERE c.quote_id = ${String(quoteId).trim()} AND c.plan_id = ${Number(plan?.itinerary_plan_ID || 0)}
          AND c.status = 1 AND c.deleted = 0
        ORDER BY c.sort_rank, c.id
      `;
      const priorityCodes = new Set<string>();
      const tboMasterByCode = new Map<string, any>();
      const masterCodes = Array.from(new Set(
        cachedRows
          .filter((row: any) => String(row?.provider || '').trim().toLowerCase() === 'tbo')
          .map((row: any) => String(row?.hotel_code || '').trim())
          .filter(Boolean),
      ));
      if (masterCodes.length > 0) {
        try {
          const masters = await (this.prisma as any).tbo_hotel_master?.findMany?.({
            where: { tbo_hotel_code: { in: masterCodes } },
            select: { tbo_hotel_code: true, hotel_name: true, star_rating: true, is_priority: true },
          }) || [];
          masters.forEach((master: any) => {
            tboMasterByCode.set(String(master?.tbo_hotel_code || '').trim().toLowerCase(), master);
            if (Number(master?.is_priority) === 1) {
              priorityCodes.add(String(master.tbo_hotel_code).trim().toLowerCase());
            }
          });
        } catch {
          // Legacy databases may not expose the priority column yet.
        }
      }
      const compactGroups = Array.from(new Set<number>([
        ...(Array.isArray((sanitized as any).hotelTabs)
          ? (sanitized as any).hotelTabs.map((tab: any) => Number(tab?.groupType || 0))
          : []),
        ...(Array.isArray((sanitized as any).hotelSelectionState)
          ? (sanitized as any).hotelSelectionState.map((group: any) => Number(group?.groupType || 0))
          : []),
      ].filter((groupType) => groupType > 0)));
      if (compactGroups.length === 0) compactGroups.push(1);

      const hotelIndex = new Map<string, any>();
      const routeTotals = new Map<string, { groupType: number; total: number }>();
      const cachedRouteIds = new Set<number>();
      const compactInventoryRows = cachedRows.flatMap((row: any) => {
        const routeId = Number(row?.route_id || 0);
        const rowGroupType = Number(row?.group_type || 0);
        if (!routeId) return [];
        cachedRouteIds.add(routeId);
        const provider = String(row?.provider || '').trim().toLowerCase();
        const hotelCode = String(row?.hotel_code || '').trim();
        const tboMaster = provider === 'tbo'
          ? tboMasterByCode.get(hotelCode.toLowerCase())
          : null;
        const hotelName = String(tboMaster?.hotel_name || row?.hotel_name || '').trim();
        const category = provider === 'tbo'
          ? normalizeHotelStarRating(tboMaster?.star_rating) ?? normalizeHotelStarRating(row?.rating) ?? 0
          : normalizeHotelStarRating(row?.rating) ?? 0;
        const isPriority = provider === 'tbo' && priorityCodes.has(hotelCode.toLowerCase());
        const groups = rowGroupType > 0 ? [rowGroupType] : compactGroups;
        return groups.map((groupType) => ({
          provider,
          providerDisplayName: provider === 'tbo' ? 'VSR' : provider,
          isPriority,
          hotelCode: hotelCode || undefined,
          providerHotelCode: hotelCode || undefined,
          hotelName,
          category,
          hotelDropdownBookable: isHotelDropdownBookable(row),
          groupType,
          routeId,
          date: row?.check_in_date,
        }));
      });
      const compactInventoryRowsWithImages = await this.attachDviGalleryImages(
        await this.attachTboMasterGalleryImages(compactInventoryRows),
      );
      const limitedCompactInventoryRows = await this.limitVsrHotelCards(
        this.coalesceHotelCardRows(compactInventoryRowsWithImages),
        vsrHotelCardLimit,
      );
      limitedCompactInventoryRows.forEach((row: any) => {
        const routeId = Number(row?.routeId || 0);
        const groupType = Number(row?.groupType || 0);
        if (!routeId || !groupType) return;
        const provider = String(row?.provider || '').trim().toLowerCase();
        const hotelCode = String(row?.hotelCode || '').trim();
        const hotelName = String(row?.hotelName || '').trim();
        const indexKey = [provider, hotelCode, hotelName.toLowerCase(), groupType, routeId].join('|');
        if (!hotelIndex.has(indexKey)) {
          hotelIndex.set(indexKey, {
            provider,
            providerDisplayName: provider === 'tbo' ? 'VSR' : provider,
            isPriority: Boolean(row?.isPriority),
            hotelCode: hotelCode || undefined,
            hotelName,
            category: row?.category,
            hotelDropdownBookable: row.hotelDropdownBookable === true,
            images: row?.images,
            primaryImageUrl: row?.primaryImageUrl,
            groupType,
            routeId,
            date: row?.date,
          });
        }
        const routeKey = `${groupType}-${routeId}`;
        const current = routeTotals.get(routeKey) || { groupType, total: 0 };
        current.total += 1;
        routeTotals.set(routeKey, current);
      });
      (sanitized as any).hotelAvailability = {
        ...((sanitized as any).hotelAvailability || {}),
        vsrHotelCardLimit,
      };
      // A previous response can retain empty-state metadata even after the
      // search cache has been populated. Cache rows are authoritative for a
      // database-only refresh, so stale blocks must not hide saved hotels.
      const existingEmptyStayBlocks = (sanitized as any).hotelAvailability?.emptyStayBlocks;
      if (Array.isArray(existingEmptyStayBlocks)) {
        (sanitized as any).hotelAvailability = {
          ...((sanitized as any).hotelAvailability || {}),
          emptyStayBlocks: existingEmptyStayBlocks.filter((block: any) => {
            const blockRouteIds = Array.isArray(block?.routeIds)
              ? block.routeIds.map((value: unknown) => Number(value)).filter((value: number) => value > 0)
              : [];
            return !blockRouteIds.some((routeId: number) => cachedRouteIds.has(routeId));
          }),
        };
      }
      const routePagination: Record<string, any> = {};
      routeTotals.forEach(({ groupType, total }, key) => {
        routePagination[key] = {
          page: 0,
          pageSize: 20,
          total,
          hasMore: total > 0,
          groupType,
        };
      });
      (sanitized as any).hotelIndex = Array.from(hotelIndex.values());
      (sanitized as any).routePagination = routePagination;
    }
    // The unfiltered controller read supplies page=1 as a default, but it is
    // still a complete snapshot read when pageSize=0. Do not replace the
    // persisted selected summary with the first inventory page on refresh.
    const hasPaginationRequest = !isCompleteSnapshotRead && Boolean(
      options.page || options.groupType || options.itineraryRouteId,
    );
    if (!hasPaginationRequest) return sanitized;

    // The compact initial check response deliberately omits the shared
    // inventory. Load-more reads that inventory from the persisted snapshot
    // and return only one route/group page, so the browser never has to
    // download the full supplier payload again.
    const availability = (sanitized as any).hotelAvailability || {};
    const requestedGroupType = Number(options.groupType || 0);
    const requestedRouteId = Number(options.itineraryRouteId || 0);
    let inventory = Array.isArray(availability.sharedHotelInventory)
      ? availability.sharedHotelInventory
      : [];
    if (inventory.length === 0) {
      const cacheModel = (this.prisma as any).dvi_itinerary_hotel_search_cache;
      const cachedRows = await cacheModel?.findMany?.({
        where: {
          quote_id: String(quoteId).trim(),
          plan_id: Number(plan?.itinerary_plan_ID || 0),
          status: 1,
          deleted: 0,
          ...(requestedRouteId ? { route_id: requestedRouteId } : {}),
        },
        orderBy: [{ sort_rank: 'asc' }, { id: 'asc' }],
      }) || [];
      inventory = cachedRows.map((row: any) => {
        try { return JSON.parse(String(row.full_payload || '{}')); } catch { return null; }
      }).filter(Boolean);
    }
    inventory = await this.attachDviGalleryImages(
      await this.attachTboMasterGalleryImages(
        await this.normalizePersistedMealPlanInventory(plan, inventory, houseboatRouteIds),
      ),
    );
    const page = Math.max(1, Number(options.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize || 20)));
    const routeIdsOf = (row: any): number[] => Array.from(new Set<number>([
      row?.routeId,
      row?.itineraryRouteId,
      ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
    ].map((value: unknown) => Number(value)).filter((value: number) => value > 0)));
    const matchesScope = (row: any): boolean => {
      const rowGroupType = Number(row?.groupType || row?.group_type || 0);
      return (!requestedGroupType || rowGroupType === 0 || rowGroupType === requestedGroupType) &&
        (!requestedRouteId || routeIdsOf(row).includes(requestedRouteId));
    };
    // Page by unique hotel cards. Each returned row retains its nested room,
    // meal-plan, and rate options, so the UI can render the card and its
    // dropdowns without transferring duplicate supplier rows as separate
    // hotels.
    const scopedInventory = await this.limitVsrHotelCards(
      this.coalesceHotelCardRows(inventory.filter(matchesScope)),
      vsrHotelCardLimit,
    );
    const start = (page - 1) * pageSize;
    const pageRows = await this.attachCardQuotes(scopedInventory
      .slice(start, start + pageSize)
      .map((row: any) => this.toClientHotelRow(row)), plan);
    const total = scopedInventory.length;
    const responseAvailability = { ...availability, vsrHotelCardLimit };
    delete responseAvailability.sharedHotelInventory;
    const routePagination: Record<string, { page: number; pageSize: number; total: number; hasMore: boolean; groupType: number }> = {};
    const pagination: Record<number, { page: number; pageSize: number; total: number; hasMore: boolean }> = {};
    const scopedGroups = Array.from(new Set<number>(
      scopedInventory
        .map((row: any) => Number(row?.groupType || row?.group_type || requestedGroupType || 0))
        .map((groupType: number) => groupType || requestedGroupType)
        .filter(Boolean),
    ));
    scopedGroups.forEach((groupType) => {
      const groupRows = scopedInventory.filter((row: any) => {
        const rowGroupType = Number(row?.groupType || row?.group_type || 0);
        return rowGroupType === 0 || rowGroupType === groupType;
      });
      pagination[groupType] = {
        page,
        pageSize,
        total: groupRows.length,
        hasMore: start + pageSize < groupRows.length,
      };
    });
    const routeGroupPairs = new Map<string, { groupType: number; routeId: number; total: number }>();
    scopedInventory.forEach((row: any) => {
      const groupType = Number(row?.groupType || row?.group_type || requestedGroupType || 0) || requestedGroupType || 1;
      routeIdsOf(row).forEach((routeId) => {
        if (requestedRouteId && routeId !== requestedRouteId) return;
        const key = `${groupType}-${routeId}`;
        const current = routeGroupPairs.get(key) || { groupType, routeId, total: 0 };
        current.total += 1;
        routeGroupPairs.set(key, current);
      });
    });
    routeGroupPairs.forEach(({ groupType, routeId, total: routeTotal }, key) => {
      // `scopedInventory` is already filtered to the requested route/group and
      // is the same deduplicated card set used to slice `pageRows`. Use that
      // set as the authoritative total instead of recounting nested route IDs,
      // which can drift for multi-night/shared inventory rows.
      const scopedRouteTotal = requestedRouteId === routeId
        ? scopedInventory.filter((row: any) => {
            const rowGroupType = Number(row?.groupType || row?.group_type || requestedGroupType || 0);
            return (!requestedGroupType || rowGroupType === 0 || rowGroupType === requestedGroupType);
          }).length
        : routeTotal;
      routePagination[key] = {
        page,
        pageSize,
        total: scopedRouteTotal,
        hasMore: start + pageSize < scopedRouteTotal,
        groupType,
      };
    });
    return {
      ...sanitized,
      hotels: pageRows,
      pagination,
      routePagination,
      hotelAvailability: responseAvailability,
    } as ItineraryHotelDetailsResponseDto;
  }

  private async buildFreshResponse(
    quoteId: string,
    plan: any,
    freshRows: any[],
    searchRunId: string,
    checkedAt: Date,
    routes: any[] = [],
    availabilityState: 'FRESH' | 'PARTIAL' = 'FRESH',
    extraAvailability: Record<string, unknown> = {},
  ): Promise<ItineraryHotelDetailsResponseDto> {
    const persisted = await this.readPersisted(quoteId, { page: 1, pageSize: 0 });
    const selectedByRouteGroup = new Map<string, any>();
    (persisted.hotels || []).forEach((selection: any) => {
      selectedByRouteGroup.set(
        hotelSelectionKeyFromRow(Number(plan.itinerary_plan_ID), selection),
        selection,
      );
    });
    // Reset retires editable hotel rows and rebuilds selected rates, while the
    // hotel_required=2 rows remain the authoritative previous-night markers.
    // Read those markers directly: the legacy hotel-details projection can
    // normalize them away before the fresh response is assembled.
    const previousDayBillingMarkers = await (this.prisma as any)
      .dvi_itinerary_plan_hotel_details.findMany({
        where: {
          itinerary_plan_id: Number(plan.itinerary_plan_ID),
          hotel_required: 2,
          status: 1,
          deleted: 0,
        },
        select: {
          group_type: true,
          itinerary_route_id: true,
          itinerary_route_date: true,
          hotel_check_in_date: true,
          actual_guest_arrival_at: true,
          early_checkin_extra_payment_applicable: true,
          early_checkin_payment_status: true,
          early_checkin_note: true,
        },
      });
    const previousDayBillingByRouteGroup = this.buildPreviousDayBillingByRouteGroup(
      Number(plan.itinerary_plan_ID),
      [...previousDayBillingMarkers, ...(persisted.hotels || [])],
    );
    const earlyArrivalMarkers = this.buildEarlyArrivalMarkers(previousDayBillingMarkers, routes);
    const effectiveMarginPercentage = await this.hotelPricingService.resolveEffectiveHotelMarginPercentage({});
    const noOfNights = Math.max(Number((plan as any).no_of_nights || 0), 0);
    const normalizedRows = this.dedupeRows(freshRows || [])
      .map((row: any) => this.normalizeRatePlanLabels(row))
      .map((row: any) => ({ ...row, searchRunId }))
      .map((row: any) => this.decorateSelection(
        row,
        selectedByRouteGroup,
        Number(plan.itinerary_plan_ID),
      ));
    // Re-run the complete-stay guard after coalescing the supplier rows into
    // the shared inventory returned to the hotel pane.  The raw search rows
    // can be complete per route while coalescing selects a parent row and
    // nested rateOptions from different dates.  Without this final pass, the
    // pane can show Choose and the select-intent request can be the first
    // place that discovers a missing night.
    const sharedHotelInventoryBeforeVsrLimit = (await this.applyCompleteStayAvailability(
      this.buildSharedHotelInventory(
        normalizedRows,
        effectiveMarginPercentage,
      ),
      routes,
      noOfNights,
    )).map((row: any) => ({
      ...row,
      rateOptions: this.canonicalizeRateOptions(row, row.rateOptions || []),
    }));
    const vsrHotelCardLimit = await this.getVsrHotelCardLimit();
    const sharedHotelInventory = await this.limitVsrHotelCards(
      sharedHotelInventoryBeforeVsrLimit,
      vsrHotelCardLimit,
    );
    const supplierHotels = sharedHotelInventory.filter((row: any) => {
      const provider = String(row?.provider || '').trim().toLowerCase();
      return row?.isBookable !== false && provider !== 'offline' && provider !== 'external';
    });
    const effectiveCoveredRouteIds = this.buildEffectiveCoveredRouteIds(
      routes,
      freshRows,
      (extraAvailability as any)?.authoritativeRecommendationRows,
      noOfNights,
    );
    const emptyStayBlocks = this.buildEmptyStayBlocks(
      routes,
      freshRows,
      noOfNights,
      effectiveCoveredRouteIds,
    );
    const providerErrors = Array.isArray((extraAvailability as any)?.providerErrors)
      ? (extraAvailability as any).providerErrors
      : [];
    // The persisted `hotels` array contains only rows that survived selection
    // reconciliation. After a destructive reset that can omit a complete
    // stay's anchor row even though the fresh recommendation engine produced
    // one in `authoritativeRecommendationRows` (for example, Pondicherry's
    // parent route). Keep the full rate inventory in sharedHotelInventory,
    // but expose only the missing authoritative anchors at the top level so
    // the UI can create the day pane and then browse the shared options.
    const authoritativeRows = Array.isArray((extraAvailability as any)?.authoritativeRecommendationRows)
      ? (extraAvailability as any).authoritativeRecommendationRows
      : [];
    const routeById = new Map(
      (routes || []).map((route: any) => [
        Number(route?.itinerary_route_ID || 0),
        route,
      ]),
    );
    const routeDayById = new Map(
      (routes || []).map((route: any, index: number) => [
        Number(route?.itinerary_route_ID || 0),
        Number(route?.day_number || route?.dayNumber || index + 1),
      ]),
    );
    const normalizeAnchorRouteDate = (value: unknown): string => {
      if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.toISOString().slice(0, 10);
      }
      const raw = String(value || '').trim();
      const isoDate = raw.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      if (isoDate) return isoDate;
      const parsed = raw ? new Date(raw) : null;
      return parsed && !Number.isNaN(parsed.getTime())
        ? parsed.toISOString().slice(0, 10)
        : '';
    };
    const authoritativeAnchorRows = authoritativeRows.flatMap((row: any) => {
      const coveredRouteIds = Array.isArray(row?.routeIds)
        ? row.routeIds.map(Number).filter((routeId: number) => routeId > 0)
        : [Number(row?.itineraryRouteId || row?.routeId || 0)].filter((routeId) => routeId > 0);
      return coveredRouteIds.map((routeId: number, index: number) => {
        const route = routeById.get(routeId);
        const routeDate = normalizeAnchorRouteDate(route?.itinerary_route_date);
        const dayNumber = routeDayById.get(routeId) || index + 1;
        // A continuous stay is persisted as one authoritative anchor row,
        // normally on its first route. Projecting the raw supplier row onto
        // later nights would replace the persisted payable total with the
        // supplier's pre-margin subtotal. Reuse the matching persisted
        // selection for every linked route so all day rows share the same
        // server-owned financial fields.
        const persistedAnchor = (persisted.hotels || []).find((selection: any) => {
          const selectionGroup = Number(selection?.groupType || selection?.group_type || 0);
          const rowGroup = Number(row?.groupType || row?.group_type || 0);
          const linkedRoutes = Array.isArray(selection?.authoritativeRouteIds)
            ? selection.authoritativeRouteIds
            : (() => {
                const snapshot = parseHotelSelectionSnapshot(selection) as any;
                return Array.isArray(snapshot?.authoritativeRouteIds) ? snapshot.authoritativeRouteIds : [];
              })();
          return selectionGroup === rowGroup && (
            linkedRoutes.map(Number).includes(routeId) ||
            (row.tboMultiBatchStay && Number(selection.itineraryRouteId || selection.routeId) === routeId)
          );
        });
        const anchorSource = persistedAnchor && row.tboMultiBatchStay
          ? persistedAnchor
          : persistedAnchor
          ? {
              ...row,
              ...persistedAnchor,
              // A persisted selection is one concrete room. Keep the fresh
              // inventory variants on the projected continuous-stay row so
              // Day 2 can still browse every valid room type for the hotel.
              rateOptions: this.canonicalizeRateOptions(row, [
                ...(Array.isArray(row?.rateOptions) ? row.rateOptions : []),
                ...(Array.isArray(persistedAnchor?.rateOptions) ? persistedAnchor.rateOptions : []),
              ]),
            }
          : row;
        return {
          ...anchorSource,
          itineraryRouteId: routeId,
          routeId,
          // Top-level hotel rows are day-pane anchors. Keep each projected
          // anchor in its own route bucket so the UI renders both nights of
          // a continuous stay; the complete multi-night identity remains in
          // sharedHotelInventory and the original authoritative row.
          routeIds: [routeId],
          ...(routeDate
            ? {
                date: routeDate,
                checkInDate: routeDate,
                day: `Day ${dayNumber} | ${routeDate}`,
              }
            : {}),
        };
      });
    });
    // A selected continuous stay is stored as one authoritative anchor row,
    // but the Check Availability contract is route/night based.  Do not make
    // the client reconstruct later nights from hotelSelectionState: materialize
    // the persisted selection here, using the route ids and nightly snapshot
    // that were saved with that selection.
    const persistedRouteNightRows = (Array.isArray((persisted as any).hotels)
      ? (persisted as any).hotels
      : []).filter((row: any) => row?.previousDayBillingSynthetic !== true).flatMap((row: any) => {
        const snapshot = parseHotelSelectionSnapshot(row) as any;
        const routeIds = Array.from(new Set<number>([
          ...(Array.isArray(row?.authoritativeRouteIds) ? row.authoritativeRouteIds : []),
          ...(Array.isArray(snapshot?.authoritativeRouteIds) ? snapshot.authoritativeRouteIds : []),
          ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
        ].map((value: unknown) => Number(value)).filter((value: number) => value > 0)));
        const nightlyRates = Array.isArray(row?.nightlyRates)
          ? row.nightlyRates
          : (Array.isArray(snapshot?.nightlyRates) ? snapshot.nightlyRates : []);
        if (routeIds.length < 2) return [row];

        return routeIds.map((routeId, index) => {
          const route = routeById.get(routeId);
          const routeDate = normalizeAnchorRouteDate(route?.itinerary_route_date) ||
            normalizeAnchorRouteDate(nightlyRates[index]?.date);
          const provider = String(row?.provider || row?.hotel_provider || snapshot?.provider || '').trim().toLowerCase();
          const nightlyRate = normalizeAxisRoomsChildSupplement(
            nightlyRates.find((night: any) =>
              Number(night?.routeId || night?.itineraryRouteId || night?.itinerary_route_id || 0) === routeId,
            ) || nightlyRates[index] || {},
            provider,
          );
          const dayNumber = routeDayById.get(routeId) || index + 1;
          // For mixed-room selections, the persisted parent contains the
          // authoritative aggregate room cost. A nightly supplier rate can
          // describe only one room category and would understate the day
          // total when it is used for the response projection.
          const hasPersistedRoomBreakdown = Array.isArray(row?.roomTypeBreakdown) ||
            Array.isArray(snapshot?.roomTypeBreakdown);
          const routeNightBase = hasPersistedRoomBreakdown
            ? Math.max(Number(row?.totalRoomCost ?? row?.total_room_cost ?? row?.baseTotalPrice ?? row?.baseHotelCost ?? 0), 0)
            : Number(
              nightlyRate?.baseAmount ?? nightlyRate?.baseTotalPrice ?? NaN,
            );
          const amount = (value: unknown): number => {
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
          };
          const count = (nightlyValue: unknown, rowValue: unknown): number =>
            Math.max(amount(nightlyValue ?? rowValue), 0);
          const rate = (nightlyValue: unknown, rowValue: unknown): number =>
            amount(nightlyValue ?? rowValue);
          const extraBed = resolveHotelSupplementPricing({
            count: count(nightlyRate?.extraBedCount, row?.extraBedCount),
            rate: rate(nightlyRate?.extraBedRate, row?.extraBedRate),
            amount: nightlyRate?.extraBedAmount,
          });
          const childWithBed = resolveHotelSupplementPricing({
            count: count(nightlyRate?.childWithBedCount, row?.childWithBedCount),
            rate: rate(nightlyRate?.childWithBedRate, row?.childWithBedRate),
            amount: nightlyRate?.childWithBedAmount,
          });
          const childWithoutBed = resolveHotelSupplementPricing({
            count: count(nightlyRate?.childWithoutBedCount, row?.childWithoutBedCount),
            rate: rate(nightlyRate?.childWithoutBedRate, row?.childWithoutBedRate),
            amount: nightlyRate?.childWithoutBedAmount,
            cost: nightlyRate?.extraChildAmount,
          });
          const { count: extraBedCount, rate: extraBedRate, amount: extraBedAmount } = extraBed;
          const { count: childWithBedCount, rate: childWithBedRate, amount: childWithBedAmount } = childWithBed;
          const { count: childWithoutBedCount, rate: childWithoutBedRate, amount: childWithoutBedAmount } = childWithoutBed;
          const tboMapFallbackApplied = (provider === 'tbo' || provider === 'vsr') && (
            row?.tboMapFallbackApplied === true ||
            snapshot?.tboMapFallbackApplied === true ||
            nightlyRate?.tboMapFallbackApplied === true
          );
          const tboMapFallbackDinnerTotal = tboMapFallbackApplied
            ? amount(
                nightlyRate?.tboMapFallbackDinnerTotal ??
                snapshot?.tboMapFallbackDinnerTotal ??
                row?.tboMapFallbackDinnerTotal,
              )
            : 0;
          const tboMapFallbackDinnerPerNight = tboMapFallbackApplied
            ? amount(
                nightlyRate?.tboMapFallbackDinnerPerNight ??
                snapshot?.tboMapFallbackDinnerPerNight ??
                row?.tboMapFallbackDinnerPerNight,
              ) || Number((tboMapFallbackDinnerTotal / Math.max(nightlyRates.length, routeIds.length, 1)).toFixed(2))
            : 0;
          // TBO fallback metadata stores the dinner amount for the complete
          // stay, while this response is one route/night. Use the per-night
          // amount here so margin and payable totals are not multiplied once
          // per displayed night.
          const mealPlanAmount = tboMapFallbackApplied
            ? tboMapFallbackDinnerPerNight
            : amount(
                nightlyRate?.hotelMealPlanCost ?? nightlyRate?.mealPlanAmount ?? row?.hotelMealPlanCost,
              );
          const calculatedBase = Number.isFinite(routeNightBase)
            ? routeNightBase
            : amount(row?.baseTotalPrice ?? row?.baseHotelCost ?? row?.roomRate);
          const supplementTotal = extraBedAmount + childWithBedAmount + childWithoutBedAmount;
          const marginBase = calculatedBase + supplementTotal + mealPlanAmount;
          const marginPercentage = amount(
            nightlyRate?.marginPercentage ?? row?.hotelMarginPercentage,
          );
          const hasVsrNightPrice = (provider === 'tbo' || provider === 'vsr') &&
            nightlyRate?.pricingIncludesHotelMargin === true && nightlyRate.marginAmount != null &&
            amount(nightlyRate.sellAmount) > 0;
          const marginAmount = hasVsrNightPrice
            ? amount(nightlyRate.marginAmount)
            : Number((marginBase * marginPercentage / 100).toFixed(2));
          const taxAmount = amount(
            nightlyRate?.totalHotelTaxAmount ?? nightlyRate?.hotelTaxAmount ?? 0,
          );
          const routeNightSell = hasVsrNightPrice
            ? amount(nightlyRate.sellAmount)
            : Number((marginBase + marginAmount + taxAmount).toFixed(2));

          return {
            ...row,
            itineraryRouteId: routeId,
            routeId,
            itinerary_route_id: routeId,
            routeIds: [routeId],
            ...(routeDate ? {
              itineraryRouteDate: routeDate,
              itinerary_route_date: routeDate,
              date: routeDate,
              checkInDate: routeDate,
              check_in_date: routeDate,
              day: `Day ${dayNumber} | ${routeDate}`,
            } : {}),
            ...(Number.isFinite(calculatedBase) && calculatedBase >= 0 ? {
              baseTotalPrice: calculatedBase,
              baseHotelCost: calculatedBase,
              totalRoomCost: calculatedBase,
              roomRate: Number((calculatedBase / Math.max(Number(row?.roomCount || 1), 1)).toFixed(2)),
              basePricePerNight: Number((calculatedBase / Math.max(Number(row?.roomCount || 1), 1)).toFixed(2)),
              totalExtraBedCost: extraBedAmount,
              totalChildWithBedCost: childWithBedAmount,
              totalChildWithoutBedCost: childWithoutBedAmount,
              extraBedCount,
              extraBedRate,
              extraBedAmount,
              childWithBedCount,
              childWithBedRate,
              childWithBedAmount,
              childWithoutBedCount,
              childWithoutBedRate,
              childWithoutBedAmount,
              hotelMealPlanCost: mealPlanAmount,
              totalHotelMealPlanCost: mealPlanAmount,
              ...(tboMapFallbackApplied ? {
                tboMapFallbackApplied: true,
                tboMapFallbackTargetMealPlan: String(
                  nightlyRate?.tboMapFallbackTargetMealPlan ??
                  snapshot?.tboMapFallbackTargetMealPlan ??
                  row?.tboMapFallbackTargetMealPlan ??
                  row?.mealPlanCode ??
                  row?.mealPlan ??
                  '',
                ),
                tboMapFallbackSourceMealPlan: String(
                  nightlyRate?.tboMapFallbackSourceMealPlan ??
                  snapshot?.tboMapFallbackSourceMealPlan ??
                  row?.tboMapFallbackSourceMealPlan ??
                  'CP',
                ),
                tboMapFallbackBreakfastRate: amount(
                  nightlyRate?.tboMapFallbackBreakfastRate ??
                  nightlyRate?.tboMapFallbackBreakfastPerPerson ??
                  snapshot?.tboMapFallbackBreakfastRate ??
                  snapshot?.tboMapFallbackBreakfastPerPerson ??
                  row?.tboMapFallbackBreakfastRate ??
                  row?.tboMapFallbackBreakfastPerPerson,
                ),
                tboMapFallbackBreakfastPerPerson: amount(
                  nightlyRate?.tboMapFallbackBreakfastPerPerson ??
                  nightlyRate?.tboMapFallbackBreakfastRate ??
                  snapshot?.tboMapFallbackBreakfastPerPerson ??
                  snapshot?.tboMapFallbackBreakfastRate ??
                  row?.tboMapFallbackBreakfastPerPerson ??
                  row?.tboMapFallbackBreakfastRate,
                ),
                tboMapFallbackBreakfastPerNight: amount(
                  nightlyRate?.tboMapFallbackBreakfastPerNight ??
                  snapshot?.tboMapFallbackBreakfastPerNight ??
                  row?.tboMapFallbackBreakfastPerNight,
                ),
                tboMapFallbackBreakfastTotal: amount(
                  nightlyRate?.tboMapFallbackBreakfastTotal ??
                  snapshot?.tboMapFallbackBreakfastTotal ??
                  row?.tboMapFallbackBreakfastTotal,
                ),
                tboMapFallbackDinnerRate: amount(
                  nightlyRate?.tboMapFallbackDinnerRate ??
                  snapshot?.tboMapFallbackDinnerRate ??
                  row?.tboMapFallbackDinnerRate,
                ),
                tboMapFallbackDinnerPerPerson: amount(
                  nightlyRate?.tboMapFallbackDinnerPerPerson ??
                  snapshot?.tboMapFallbackDinnerPerPerson ??
                  row?.tboMapFallbackDinnerPerPerson,
                ),
                tboMapFallbackDinnerPerNight,
                tboMapFallbackDinnerTotal: mealPlanAmount,
              } : {}),
              hotelMarginBaseAmount: marginBase,
              hotelMarginPercentage: marginPercentage,
              hotelMarginAmount: marginAmount,
              hotelMarginTotalAmount: marginAmount,
              totalHotelTaxAmount: taxAmount,
            } : {}),
            ...(Number.isFinite(routeNightSell) && routeNightSell >= 0 ? {
              totalHotelCost: routeNightSell,
              totalStayPrice: routeNightSell,
              totalPrice: routeNightSell,
              selectedPricePerNight: routeNightSell,
              selected_price_per_night: routeNightSell,
              price: routeNightSell,
              pricePerNight: routeNightSell,
            } : {}),
          };
        });
      });

    const responseHotels = this.mergePreviousDayBillingMetadata(this.dedupeRows([
      ...persistedRouteNightRows,
      ...authoritativeAnchorRows,
    ]), previousDayBillingByRouteGroup, Number(plan.itinerary_plan_ID));
    return {
      ...persisted,
      hotels: responseHotels,
      hotelAvailability: {
        ...((persisted as any).hotelAvailability || {}),
        ...extraAvailability,
        sharedHotelInventory: await this.attachCardQuotes(sharedHotelInventory, plan),
        vsrHotelCardLimit,
        hasSupplierHotels: supplierHotels.length > 0,
        supplierHotelCount: supplierHotels.length,
        availabilityState,
        searchRunId,
        checkedAt: checkedAt.toISOString(),
        providerErrors,
        totalSearchRoutes: resolveHotelRequiredRoutes(routes || [], noOfNights).length,
        emptySearchRoutes: emptyStayBlocks.length,
        emptyStayBlocks,
        earlyArrivalMarkers,
        message: providerErrors.length > 0
          ? 'Some hotel providers could not be verified. Saved selections were preserved and availability can be retried.'
          : sharedHotelInventory.length > 0
            ? 'Showing freshly validated hotel availability.'
            : 'No hotel rates are available for the current itinerary.',
      },
    } as ItineraryHotelDetailsResponseDto;
  }

  private mergePreviousDayBillingMetadata(
    rows: any[],
    previousDayBillingByRouteGroup: Map<string, Record<string, unknown>>,
    planId: number,
  ): any[] {
    return (rows || [])
      .filter((row: any) => row?.previousDayBillingSynthetic !== true)
      .map((row: any) => {
        const previousDayBilling = previousDayBillingByRouteGroup.get(
          this.hotelRouteGroupKey(planId, row),
        );
        if (!previousDayBilling) return row;

        return {
          ...row,
          earlyCheckIn: true,
          previousDayBilling,
          previousDayBillingSynthetic: false,
          earlyCheckInExtraPaymentApplicable: Boolean(
            previousDayBilling.earlyCheckInExtraPaymentApplicable,
          ),
          earlyCheckInPaymentStatus: previousDayBilling.earlyCheckInPaymentStatus || null,
          hotelCheckInDate: previousDayBilling.hotelCheckInDate || previousDayBilling.date,
          actualGuestArrivalAt: previousDayBilling.actualGuestArrivalAt || null,
          hotelierEarlyCheckInNote: previousDayBilling.hotelierEarlyCheckInNote || null,
        };
      });
  }

  private buildPreviousDayBillingByRouteGroup(
    planId: number,
    persistedHotels: any[],
  ): Map<string, Record<string, unknown>> {
    const result = new Map<string, Record<string, unknown>>();
    (persistedHotels || [])
      .filter((selection: any) =>
        selection?.previousDayBillingSynthetic === true ||
        (Number(selection?.hotel_required ?? 0) === 2 && Number(selection?.hotel_id ?? 0) === 0),
      )
      .forEach((marker: any) => {
        const date = marker.date || marker.itineraryRouteDate || marker.itinerary_route_date;
        if (!date) return;
        result.set(this.hotelRouteGroupKey(planId, marker), {
          date,
          hotelCheckInDate: marker.hotelCheckInDate || marker.hotel_check_in_date || date,
          actualGuestArrivalAt: marker.actualGuestArrivalAt || marker.actual_guest_arrival_at || null,
          earlyCheckInExtraPaymentApplicable: marker.earlyCheckInExtraPaymentApplicable === true,
          earlyCheckInPaymentStatus: marker.earlyCheckInPaymentStatus || 'RATE_PENDING',
          hotelierEarlyCheckInNote: marker.hotelierEarlyCheckInNote || marker.early_checkin_note || null,
        });
      });
    return result;
  }

  private buildEarlyArrivalMarkers(markers: any[], routes: any[]): Array<{
    routeId: number;
    groupType: number;
    blockedFromDate: string;
    location: string;
  }> {
    const routeById = new Map<number, any>(
      (routes || []).map((route: any) => [Number(route?.itinerary_route_ID || 0), route]),
    );
    const uniqueMarkers = new Map<string, {
      routeId: number;
      groupType: number;
      blockedFromDate: string;
      location: string;
    }>();

    (markers || []).forEach((marker: any) => {
      const routeId = Number(marker?.itinerary_route_id || 0);
      const groupType = Number(marker?.group_type || 0);
      const rawDate = marker?.itinerary_route_date;
      const blockedFromDate = rawDate instanceof Date
        ? rawDate.toISOString().slice(0, 10)
        : String(rawDate || '').slice(0, 10);
      if (!routeId || !groupType || !blockedFromDate) return;

      const route = routeById.get(routeId);
      uniqueMarkers.set(`${routeId}|${groupType}`, {
        routeId,
        groupType,
        blockedFromDate,
        location: String(route?.next_visiting_location || route?.location_name || '').trim(),
      });
    });

    return Array.from(uniqueMarkers.values());
  }

  private hotelRouteGroupKey(planId: number, row: any): string {
    return [
      Number(planId || 0),
      Number(row?.itinerary_route_id ?? row?.itineraryRouteId ?? row?.routeId ?? 0),
      Number(row?.group_type ?? row?.groupType ?? 0),
    ].join('|');
  }

  async searchAndPersist(
    quoteId: string,
    requestType: 'CREATE' | 'CHECK_AVAILABILITY',
    createdBy = 0,
    resetSelections = false,
    reconciliation = false,
    preferenceRefreshRouteIds?: Set<number>,
  ): Promise<{
    searchRunId: string;
    response: ItineraryHotelDetailsResponseDto;
    changeSummary: HotelAvailabilityChangeSummary;
    previewId?: string;
  }> {
    // Every fresh availability operation compares against the durable
    // selection first. CREATE normally has no rows yet; if an edited/retried
    // create does have rows, preserving them is safer than deleting the only
    // previous-state evidence before reconciliation.
    const shouldForceFreshSearch = resetSelections || requestType === 'CREATE';
    const plan = await this.findPlan(quoteId);
    // Ordinary availability checks are read/compare operations. Only CREATE
    // and the explicit Reset flow may mutate saved auto-selections.
    // With reconciliation disabled, an explicit availability check is the
    // normal refresh flow and must persist refreshed automatic selections.
    // Reconciliation only proposes selection changes until acknowledgement.
    const shouldPersist = requestType !== 'CHECK_AVAILABILITY' || resetSelections || !reconciliation;
    const roomCount = Number(plan.preferred_room_count);
    const mayRefreshSplitInventory = !shouldPersist &&
      Number.isInteger(roomCount) && roomCount >= 7 && roomCount <= 25;
    const needsLock = shouldPersist || mayRefreshSplitInventory;
    const lockName = `itinerary_hotel_availability:${plan.itinerary_plan_ID}`;
    const databaseUrl = String(process.env.DATABASE_URL || '').trim();
    if (needsLock && !databaseUrl) throw new Error('DATABASE_URL is required for hotel availability coordination');

    const connection = needsLock ? await createConnection(databaseUrl) : null;
    let acquired = false;
    const startedAt = Date.now();
    const checkedAt = new Date();
    const searchRunId = `hotel-${plan.itinerary_plan_ID}-${randomUUID()}`;

    try {
      if (connection) {
        const [lockRows] = await connection!.query<any[]>('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
        acquired = Number(lockRows?.[0]?.acquired || 0) === 1;
        if (!acquired) {
          throw new ConflictException({
            message: 'Hotel availability is already running for this itinerary.',
            code: 'HOTEL_AVAILABILITY_IN_PROGRESS',
            planId: plan.itinerary_plan_ID,
            searchRunId,
          });
        }
      }

      this.logger.log('[HOTEL_AVAILABILITY_START]', {
        quoteId,
        planId: plan.itinerary_plan_ID,
        searchRunId,
        requestType,
      });
      if (resetSelections) {
        // Reset/edit is a destructive rebuild of the hotel portion of this
        // itinerary.  Clear the short-lived supplier caches before searching
        // so neither the old provider response nor the old offline catalog can
        // be reused as the new snapshot.
        this.tboHotelDetails.clearCacheForQuote?.(quoteId);
        this.offlineHotelCatalog?.clearCache?.();
      }
      const logStage = (stage: string, stageStartedAt: number) => {
      const details = {
        quoteId,
        planId: plan.itinerary_plan_ID,
        searchRunId,
        stage,
        durationMs: Date.now() - stageStartedAt,
      };
      this.logger.log(`[HOTEL_AVAILABILITY_OUTER_STAGE] ${JSON.stringify(details)}`);
      HotelAvailabilityTimingLogger.log('HOTEL_AVAILABILITY_OUTER_STAGE', details);
      };
      const routes = await this.prisma.dvi_itinerary_route_details.findMany({
        where: { itinerary_plan_ID: plan.itinerary_plan_ID, deleted: 0 },
        orderBy: { itinerary_route_date: 'asc' },
      });
      const hotelSearchRoutes = await withEarlyArrivalHotelCheckIn(this.prisma, plan.itinerary_plan_ID, routes);
      const searchableRouteIds = this.getSearchableRouteIds(
        routes,
        Math.max(Number((plan as any).no_of_nights || 0), 0),
      );
      const liveSearchStartedAt = Date.now();
      const liveResponse = await this.tboHotelDetails.getHotelDetailsByQuoteIdFromTbo(
        quoteId,
        undefined,
        undefined,
        undefined,
        undefined,
        shouldForceFreshSearch,
        true,
        // A refresh must build recommendation packages only from the fresh
        // supplier result. Persisted selections are reconciled below, after
        // the new snapshot exists. Reading them here lets a stale selection
        // overwrite an incomplete package total immediately before that same
        // selection is deactivated by reconcileSelections().
        true,
      );
      logStage('supplier-and-provider-search', liveSearchStartedAt);
      // Supplier responses can contain a route id from the current itinerary
      // together with a stale stay date (this is especially easy to reproduce
      // after editing dates and then resetting availability).  Never persist
      // that mixed identity: the current route table is authoritative for the
      // stay dates used by the snapshot and by auto-selection.
      // The top-level `hotels` array contains recommendation candidates and
      // may already be reduced by category/meal rules. Reset persistence must
      // retain the complete group-neutral inventory returned by the supplier
      // search so every recommendation pane can display the same properties.
      const sharedHotelInventory = (liveResponse as any)?.hotelAvailability?.sharedHotelInventory;
      const liveInventoryRows = Array.isArray(sharedHotelInventory)
        ? sharedHotelInventory
        : sharedHotelInventory && typeof sharedHotelInventory === 'object'
          ? Object.values(sharedHotelInventory)
          : (Array.isArray(liveResponse.hotels) ? liveResponse.hotels : []);
      const currentDatedLiveRows = this.normalizeRowsToCurrentRouteDates(
        liveInventoryRows,
        hotelSearchRoutes,
      );
      let sourceRows = this.filterSearchableLiveRows(
        currentDatedLiveRows,
        searchableRouteIds,
      );
      sourceRows = await this.applyAuthoritativeAxisRoomsRates(sourceRows, plan);
      let authoritativeRecommendationRows = this.filterSearchableLiveRows(
        this.normalizeRowsToCurrentRouteDates(
          this.extractAuthoritativeRecommendationRows(liveResponse),
          hotelSearchRoutes,
        ),
        searchableRouteIds,
      );
      authoritativeRecommendationRows = await this.applyAuthoritativeAxisRoomsRates(
        authoritativeRecommendationRows,
        plan,
      );
      if (String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true') {
        const target = (value: any) => [11275, 11276].includes(Number(value?.routeId || value?.itineraryRouteId || 0));
        this.logger.log('[HOTEL_RECOMMENDATION_TRACE] snapshot-authoritative-input', {
          sharedRows: currentDatedLiveRows.filter(target).length,
          sourceRows: sourceRows.filter(target).length,
          authoritativeRows: authoritativeRecommendationRows.filter(target).length,
          authoritativeByGroup: authoritativeRecommendationRows.filter(target).reduce((counts: Record<string, number>, row: any) => {
            const group = String(Number(row?.groupType || row?.group_type || 0));
            counts[group] = (counts[group] || 0) + 1;
            return counts;
          }, {}),
        });
      }
      const hasUsableLiveInventory = sourceRows.some((row: any) => {
        const name = String(row?.hotelName || row?.hotel_name || '').trim().toLowerCase();
        return name &&
          name !== 'no hotel available' &&
          name !== 'no hotels available' &&
          name !== 'availability marker' &&
          name !== 'no availability';
      });
      if (!hasUsableLiveInventory && requestType !== 'CHECK_AVAILABILITY') {
        throw new ServiceUnavailableException({
          message: 'Hotel availability returned no usable inventory; the previous snapshot was retained.',
          code: 'HOTEL_AVAILABILITY_EMPTY',
          planId: plan.itinerary_plan_ID,
          quoteId,
          searchRunId,
          previousSnapshotRetained: true,
        });
      }
      // CREATE, RESET, and CHECK AVAILABILITY all need the same complete
      // inventory snapshot. The recommendation package prefers distinct
      // live properties while an eligible live rate exists for the stay;
      // this merge must retain both pools for that decision.
      const noOfNights = Math.max(Number((plan as any).no_of_nights || 0), 0);
      const offlineRowsFromLive = new Map<number, any[]>();
      for (const row of (liveInventoryRows as any[])) {
        if (String(row?.provider || row?.hotel_provider || '').trim().toLowerCase() !== 'offline') continue;
        const routeId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || 0);
        if (routeId <= 0) continue;
        const rowsForRoute = offlineRowsFromLive.get(routeId) || [];
        rowsForRoute.push(row);
        offlineRowsFromLive.set(routeId, rowsForRoute);
      }
      const reusedOfflineByRoute = (liveResponse as any).__offlineHotelsByRoute as Map<number, any[]> | undefined;
        // The shared inventory is already the exact offline result produced by
        // the supplier service. Use it as a fallback hand-off even if a DTO or
        // interceptor cloned away the non-enumerable internal map.
      const offlineByRouteFromResponse = reusedOfflineByRoute ||
        (offlineRowsFromLive.size > 0 ? offlineRowsFromLive : undefined);
      const offlineFetchStartedAt = Date.now();
      const offlineByRoute = offlineByRouteFromResponse || await this.offlineHotelCatalog.fetchOfflineHotelsForRoutes(
        routes,
        noOfNights,
        String((plan as any).guest_nationality || 'IN').trim().toUpperCase() || 'IN',
        Math.max(Number((plan as any).preferred_room_count || 1), 1),
        Math.max(Number((plan as any).total_adult || 0), 0),
        Math.max(Number((plan as any).total_children || 0), 0),
        [],
        String((plan as any).meal_plan_code || ''),
        [],
        {
          extraBedCount: Number((plan as any).total_extra_bed || 0),
          childWithBedCount: Number((plan as any).total_child_with_bed || 0),
          childWithoutBedCount: Number((plan as any).total_child_without_bed || 0),
        },
      );
      if (offlineByRouteFromResponse) {
        logStage('offline-fetch-reused-from-supplier-search', offlineFetchStartedAt);
      } else {
        logStage('offline-fetch-in-reset-coordinator', offlineFetchStartedAt);
      }
      const recommendationGroupTypes = await this.getRecommendationGroupTypes(plan.itinerary_plan_ID, [], sourceRows);
      const offlineRows = this.materializeOfflineRows(offlineByRoute, routes, recommendationGroupTypes);
      // Apply the same route-date authority to every provider, including the
      // offline catalog.  This keeps a mixed supplier response from becoming
      // a mixed-date current-request row after an itinerary edit.
      let rows = this.normalizeRowsToCurrentRouteDates(
        [...sourceRows, ...offlineRows, ...authoritativeRecommendationRows.flatMap((row: any) =>
          row.tboMultiBatchStay
            ? row.tboMultiBatchStay.routeIds.map((routeId: number) => projectTboBatchRecommendationNight(row, routeId))
            : [row],
        )],
        hotelSearchRoutes,
      );
      if (String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true') {
        const traceRows = (value: any[]) => value.filter((row: any) =>
          [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0)),
        );
        const traceCandidates = (value: any[]) => traceRows(value).filter((row: any) =>
          row?.autoSelectionCandidate === true || row?.autoSelectionIdentity,
        );
        this.logger.log('[HOTEL_RECOMMENDATION_TRACE] authoritative-propagation', {
          beforeNormalize: traceCandidates([...sourceRows, ...offlineRows, ...authoritativeRecommendationRows]).length,
          afterNormalize: traceCandidates(rows).length,
          candidateHotels: traceCandidates(rows).map((row: any) => ({
            provider: row?.provider,
            hotelName: row?.hotelName,
            routeId: row?.routeId || row?.itineraryRouteId,
            groupType: row?.groupType,
          })).slice(0, 32),
        });
      }
      if (rows.length === 0 && requestType !== 'CHECK_AVAILABILITY') {
        throw new ServiceUnavailableException({
          message: 'Hotel availability returned no options; the previous snapshot was retained.',
          code: 'HOTEL_AVAILABILITY_EMPTY',
          planId: plan.itinerary_plan_ID,
          quoteId,
          searchRunId,
          previousSnapshotRetained: true,
        });
      }
      rows = await this.applyCompleteStayAvailability(rows, hotelSearchRoutes, noOfNights);
      if (String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true') {
        this.logger.log('[HOTEL_RECOMMENDATION_TRACE] authoritative-propagation-after-stay', {
          candidates: rows.filter((row: any) =>
            [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0)) &&
            (row?.autoSelectionCandidate === true || row?.autoSelectionIdentity),
          ).length,
        });
      }
      rows = this.dedupeRows(rows);
      // Keep the exact supplier search run on the persisted payload as well as
      // on the top-level response. Choose/preview uses this value to resolve
      // the same snapshot that Reset Hotels displayed.
      rows = rows.map((row: any) => ({ ...row, searchRunId }));
      if (String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true') {
        this.logger.log('[HOTEL_RECOMMENDATION_TRACE] snapshot-persistence-input', {
          rows: rows.length,
          munnarRows: rows.filter((row: any) => [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0))).length,
          munnarAuthoritativeRows: rows.filter((row: any) => [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0)) && row?.authoritativeRecommendation === true).length,
          munnarCandidateRows: rows.filter((row: any) => [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0)) && row?.autoSelectionCandidate === true).map((row: any) => ({
            provider: row?.provider,
            hotelName: row?.hotelName,
            routeId: row?.routeId || row?.itineraryRouteId,
            groupType: row?.groupType,
            rateOptionId: row?.rateOptionId,
            rateOptions: Array.isArray(row?.rateOptions) ? row.rateOptions.length : 0,
          })),
        });
      }
      const providerErrors = Array.isArray(liveResponse.hotelAvailability?.providerErrors)
        ? liveResponse.hotelAvailability.providerErrors
        : [];
      const failedProviders = new Set(providerErrors.map((error: any) => String(
        error?.provider || error?.providerName || error?.source || '',
      ).trim().toLowerCase()).filter(Boolean));
      const persistenceStartedAt = Date.now();
      let changeSummary: HotelAvailabilityChangeSummary;
      let previewId: string | undefined;
      const proposals = requestType === 'CHECK_AVAILABILITY' && !resetSelections
        ? new Map<number, HotelAvailabilityProposal>()
        : undefined;
      if (!shouldPersist) {
        // Reconciliation mode is read-only for itinerary data. The preview
        // record stores the exact supplier result for the later acknowledgement
        // so the server never trusts prices or hotel identities from the client.
        changeSummary = await this.reconcileSelections(
          this.prisma,
          plan.itinerary_plan_ID,
          rows,
          searchRunId,
          createdBy,
          false,
          undefined,
          this.getPlanMealPlanCode(plan),
          this.getPlanMealPlanFlags(plan),
          failedProviders,
          routes,
          true,
          proposals,
        );
      } else {
        // Persist only selected itinerary rows. Fresh inventory remains scoped
        // to this request and is returned directly to the mounted React page.
        // Keep a compact server-side cache as well so the pane can request
        // page 2+ after the initial response without re-running suppliers.
        changeSummary = await this.prisma.$transaction(async (tx) => {
          if (resetSelections) {
            await this.clearEditableHotelSelections(tx, plan.itinerary_plan_ID);
          }
          await this.replaceHotelSearchCache(
            tx,
            quoteId,
            plan,
            rows,
            searchRunId,
            checkedAt,
          );
          return this.reconcileSelections(
            tx,
            plan.itinerary_plan_ID,
            rows,
            searchRunId,
            createdBy,
            false,
            undefined,
            this.getPlanMealPlanCode(plan),
            this.getPlanMealPlanFlags(plan),
            failedProviders,
            routes,
            false,
            proposals,
            preferenceRefreshRouteIds,
          );
        }, { maxWait: 15000, timeout: 120000 });
      }
      if (proposals && (reconciliation || proposals.size > 0)) {
        previewId = await this.storeAvailabilityPreview(quoteId, plan.itinerary_plan_ID, {
          proposals: [...proposals.values()],
        });
      }
      logStage('selection-reconciliation', persistenceStartedAt);

      const readStartedAt = Date.now();
      const hasPartialAvailability = Number(liveResponse.hotelAvailability?.emptySearchRoutes || 0) > 0 ||
        (Array.isArray(liveResponse.hotelAvailability?.providerErrors) && liveResponse.hotelAvailability.providerErrors.length > 0);
      const response = await this.buildFreshResponse(
        quoteId,
        plan,
        rows,
        searchRunId,
        checkedAt,
        hotelSearchRoutes,
        hasPartialAvailability ? 'PARTIAL' : 'FRESH',
        // Preserve the authoritative package output in the reset response.
        // The UI may use the compact inventory, but diagnostics and regression
        // checks must be able to verify that grouped logical-stay winners were
        // actually produced before persistence.
        { providerErrors, authoritativeRecommendationRows },
      );
      // The card pane pages through the cache even when the user keeps the
      // saved hotels. Publish the complete inventory separately from the
      // selection proposals so both paths see the same supplier search.
      if (mayRefreshSplitInventory && hasUsableLiveInventory && rows.length > 0 &&
          !hasPartialAvailability && response.hotelAvailability?.emptySearchRoutes === 0) {
        // Group-specific split projections are for reconciliation, where they
        // carry a per-night selection price. Cards use the original search
        // offer, including its full-stay dates, rates, and meal-plan options.
        const cardRows = rows.filter(row => !row.tboMultiBatchStay);
        await this.prisma.$transaction(
          (tx) => this.replaceHotelSearchCache(tx, quoteId, plan, cardRows, searchRunId, checkedAt),
          { maxWait: 15000, timeout: 120000 },
        );
        response.hotelAvailability.inventorySearchRunId = searchRunId;
      }
      logStage('build-fresh-response', readStartedAt);
      if (shouldPersist) {
        this.tboMasterGallery?.enqueueMissingFromSearchResults(rows);
      }
      this.logger.log('[HOTEL_AVAILABILITY_COMPLETE]', {
        quoteId,
        planId: plan.itinerary_plan_ID,
        searchRunId,
        optionCount: rows.length,
        durationMs: Date.now() - startedAt,
      });
      return { searchRunId, response, changeSummary, ...(previewId ? { previewId } : {}) };
    } catch (error) {
      this.logger.warn('[HOTEL_AVAILABILITY_FAILED]', {
        quoteId,
        planId: plan.itinerary_plan_ID,
        searchRunId,
        durationMs: Date.now() - startedAt,
        message: String((error as any)?.message || error || 'Hotel availability failed'),
      });
      if (error instanceof ConflictException) {
        throw error;
      }

      if (error instanceof BadRequestException) {
        throw error;
      }
      if (error instanceof ServiceUnavailableException) {
        const response = error.getResponse();
        if (response && typeof response === 'object' && (response as any).previousSnapshotRetained === true) {
          throw error;
        }
      }
      throw new ServiceUnavailableException({
        message: 'Hotel availability refresh failed. The previous saved hotel snapshot was retained.',
        code: 'HOTEL_AVAILABILITY_REFRESH_FAILED',
        planId: plan.itinerary_plan_ID,
        quoteId,
        searchRunId,
        previousSnapshotRetained: true,
        cause: String((error as any)?.message || error || 'Hotel availability failed'),
      });
    } finally {
      if (acquired) {
        try { await connection!.query('SELECT RELEASE_LOCK(?) AS released', [lockName]); } catch (error) {
          this.logger.error('[HOTEL_AVAILABILITY_LOCK_RELEASE_FAILED]', String((error as any)?.message || error));
        }
      }
      await connection?.end();
    }
  }

  async getActiveRows(quoteId: string): Promise<any[] | null> {
    const persisted = await this.persistedHotelDetails.getHotelDetailsByQuoteId(quoteId);
    return Array.isArray(persisted.hotels) ? persisted.hotels : [];
  }

  /** Apply only supplier changes previously staged in the durable selection. */
  async applyAcceptedSelectionChanges(
    quoteId: string,
    selectionIds: number[],
    createdBy = 0,
    previewId?: string,
  ): Promise<{ appliedCount: number; selectionIds: number[] }> {
    const plan = await this.findPlan(quoteId);
    const requestedIds = Array.from(new Set(
      (Array.isArray(selectionIds) ? selectionIds : [])
        .map(Number)
        .filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (requestedIds.length === 0) return { appliedCount: 0, selectionIds: [] };

    const databaseUrl = String(process.env.DATABASE_URL || '').trim();
    if (!databaseUrl) throw new Error('DATABASE_URL is required for hotel availability coordination');
    const lockName = `itinerary_hotel_availability:${plan.itinerary_plan_ID}`;
    const connection = await createConnection(databaseUrl);
    let acquired = false;
    try {
      const [lockRows] = await connection.query<any[]>('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
      acquired = Number(lockRows?.[0]?.acquired || 0) === 1;
      if (!acquired) {
        throw new ConflictException({
          message: 'Hotel availability is already running for this itinerary.',
          code: 'HOTEL_AVAILABILITY_IN_PROGRESS',
          planId: plan.itinerary_plan_ID,
        });
      }

      const appliedIds = await this.prisma.$transaction(async (tx) => {
        if (previewId) {
          // Lock before the first consistent read so the preview is checked
          // against the current rows. Comparing a Prisma number to a MySQL
          // FLOAT in an update predicate can reject an unchanged decimal price.
          await tx.$queryRaw`
            SELECT itinerary_plan_hotel_details_ID
            FROM dvi_itinerary_plan_hotel_details
            WHERE itinerary_plan_id = ${plan.itinerary_plan_ID}
              AND itinerary_plan_hotel_details_ID IN (${Prisma.join(requestedIds)})
            ORDER BY itinerary_plan_hotel_details_ID
            FOR UPDATE
          `;
        }
        const proposals = previewId ? await this.readAvailabilityPreview(tx, quoteId, previewId) : undefined;
        const acceptedIds = await this.applyPendingSelectionChanges(
          tx, plan.itinerary_plan_ID, requestedIds, createdBy, proposals,
        );
        if (previewId) {
          const claimed = await tx.dvi_itinerary_hotel_availability_preview.updateMany({
            where: { preview_id: previewId, quote_id: quoteId.trim(), status: 1, expires_at: { gt: new Date() } },
            data: { status: 0, updatedon: new Date() },
          });
          if (claimed.count !== 1) throw this.staleAvailabilityPreview();
        }
        return acceptedIds;
      },
        { maxWait: 15000, timeout: 120000 },
      );

      return { appliedCount: appliedIds.length, selectionIds: appliedIds };
    } finally {
      if (acquired) {
        try { await connection.query('SELECT RELEASE_LOCK(?) AS released', [lockName]); } catch (error) {
          this.logger.error('[HOTEL_AVAILABILITY_LOCK_RELEASE_FAILED]', String((error as any)?.message || error));
        }
      }
      await connection.end();
    }
  }

  private async applyPendingSelectionChanges(
    tx: any,
    planId: number,
    requestedIds: number[],
    createdBy: number,
    proposals?: Map<number, HotelAvailabilityProposal>,
  ): Promise<number[]> {
    const selections = await tx.dvi_itinerary_plan_hotel_details.findMany({
      where: {
        itinerary_plan_id: planId,
        itinerary_plan_hotel_details_ID: { in: requestedIds },
        deleted: 0,
        status: 1,
        hotel_required: 1,
      },
    });
    const heldSelectionIds = await this.getHeldSelectionIds(tx, planId);
    if (proposals && (selections.length !== requestedIds.length || selections.some((row: any) => {
      const proposal = proposals.get(Number(row.itinerary_plan_hotel_details_ID));
      return !proposal || isProtectedHotelSelection(row) ||
        heldSelectionIds.has(Number(row.itinerary_plan_hotel_details_ID)) || proposal.revision !== this.selectionRevision(row);
    }))) throw this.staleAvailabilityPreview();
    const completedSplitStays = new Set<string>();
    const accepted: number[] = [];
    for (const selection of selections) {
      const snapshot = parseHotelSelectionSnapshot(selection) as any;
      const pending = proposals
        ? { ...proposals.get(Number(selection.itinerary_plan_hotel_details_ID)), requiresAcceptance: true }
        : snapshot?.pendingAvailabilityChange;
      const option = pending?.option;
      if (!option || pending?.requiresAcceptance !== true) continue;

      const origin = String(pending.origin || selectionOriginFromRow(selection) || 'AUTO_SELECTED');
      const searchRunId = String(pending.searchRunId || snapshot.searchRunId || 'accepted-change');
      const stay = option.tboMultiBatchStay;
      if (stay && origin === 'AUTO_SELECTED') {
        const groupType = Number(selection.group_type);
        const splitKey = `${groupType}|${stay.anchorRouteId}`;
        if (completedSplitStays.has(splitKey)) continue;
        assertTboMultiBatchStay(stay);
        if (!isFreshTboMultiBatchStay(stay)) throw this.staleAvailabilityPreview();
        const current = await tx.dvi_itinerary_plan_hotel_details.findMany({
          where: { itinerary_plan_id: planId, group_type: groupType, deleted: 0, status: 1,
            hotel_required: 1, itinerary_route_id: { in: stay.routeIds } },
        });
        const latestByRoute = new Map<number, any>();
        for (const row of current) {
          const routeId = Number(row.itinerary_route_id);
          const id = Number(row.itinerary_plan_hotel_details_ID);
          const rowPending = proposals?.get(id) || (parseHotelSelectionSnapshot(row) as any).pendingAvailabilityChange;
          if (latestByRoute.has(routeId) || isProtectedHotelSelection(row) || heldSelectionIds.has(id) ||
              selectionOriginFromRow(row) !== 'AUTO_SELECTED' || !requestedIds.includes(id) ||
              JSON.stringify(rowPending?.option?.tboMultiBatchStay) !== JSON.stringify(stay)) {
            throw this.staleAvailabilityPreview();
          }
          latestByRoute.set(routeId, row);
        }
        for (const routeId of stay.routeIds) {
          const row = latestByRoute.get(routeId);
          const night = projectTboBatchRecommendationNight(option, routeId);
          if (!row) {
            await this.createSplitRecommendationNight(tx, planId, night, searchRunId, createdBy);
            continue;
          }
          const data = { ...this.buildSelectionUpdate(row, night, 'AUTO_SELECTED', searchRunId), requires_price_reacceptance: false };
          const changed = await tx.dvi_itinerary_plan_hotel_details.update({
            where: { itinerary_plan_hotel_details_ID: row.itinerary_plan_hotel_details_ID }, data,
          });
          await this.syncSelectedRoom(tx, changed, night, createdBy);
          accepted.push(Number(row.itinerary_plan_hotel_details_ID));
        }
        completedSplitStays.add(splitKey);
        continue;
      }
      const rawCategory = option.category ?? selection.hotel_category_id ?? 0;
      const numericCategory = Number(rawCategory);
      const hotelCategoryId = Number.isFinite(numericCategory)
        ? Math.trunc(numericCategory)
        : 0;
      const updateData = {
        ...this.buildSelectionUpdate(selection, option, origin, searchRunId),
        // Prisma requires this legacy scalar on acknowledgement updates.
        // Normalize null/invalid supplier categories before sending the data.
        hotel_category_id: hotelCategoryId,
        requires_price_reacceptance: false,
      };
      const where = { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID };
      await tx.dvi_itinerary_plan_hotel_details.update({ where, data: updateData });
      await this.syncSelectedRoom(tx, selection, option, createdBy);
      accepted.push(Number(selection.itinerary_plan_hotel_details_ID));
    }
    return accepted;
  }

  /**
   * Add a supplier-scoped refresh to the current durable snapshot.  A selected
   * hotel refresh must participate in the same snapshot used by selection-cost
   * preview and final selection; returning fresh rows only to the browser would
   * leave those API validations reading stale availability.
   */
  async mergeSelectedHotelRates(
    quoteId: string,
    routeId: number,
    provider: string,
    hotelCode: string,
    hotels: any[],
  ): Promise<void> {
    // Selected-hotel refresh results are request-scoped. The caller receives
    // them directly and a later selection persists only the chosen option.
    void quoteId;
    void routeId;
    void provider;
    void hotelCode;
    void hotels;
  }

  private async findPlan(quoteId: string): Promise<any> {
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({
      where: { itinerary_quote_ID: String(quoteId).trim(), deleted: 0 },
    });
    if (!plan) throw new BadRequestException('Itinerary not found');
    return plan;
  }

  private async replaceHotelSearchCache(
    tx: Prisma.TransactionClient,
    quoteId: string,
    plan: any,
    rows: any[],
    searchRunId: string,
    checkedAt: Date,
  ): Promise<void> {
    await tx.dvi_itinerary_hotel_search_cache?.deleteMany?.({
      where: { quote_id: quoteId.trim(), plan_id: plan.itinerary_plan_ID },
    });
    await this.persistHotelSearchCache(tx, quoteId, plan, rows, searchRunId, checkedAt);
  }

  private async persistHotelSearchCache(
    tx: any,
    quoteId: string,
    plan: any,
    rows: any[],
    searchRunId: string,
    checkedAt: Date,
  ): Promise<void> {
    const model = tx?.dvi_itinerary_hotel_search_cache;
    if (!model?.createMany) return;
    const cacheRows = new Map<string, any>();
    rows.forEach((row: any, index: number) => {
      const routeId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || 0);
      const groupType = Number(row?.groupType || row?.group_type || 0);
      const provider = String(row?.provider || row?.hotel_provider || 'unknown').trim().toLowerCase();
      const hotelCode = String(row?.hotelCode || row?.providerHotelCode || row?.hotelId || row?.hotelName || '').trim();
      const checkIn = this.toDate(row?.checkInDate || row?.date);
      if (!routeId || !hotelCode || !String(row?.hotelName || '').trim()) return;
      const key = `${routeId}|${groupType}|${provider}|${hotelCode}`;
      if (cacheRows.has(key)) return;
      const checkOut = this.toDate(row?.checkOutDate || this.addDays(checkIn, 1));
      cacheRows.set(key, {
        quote_id: String(quoteId).trim(),
        plan_id: Number(plan?.itinerary_plan_ID || 0),
        route_id: routeId,
        group_type: groupType,
        hotel_code: hotelCode.slice(0, 100),
        provider: provider.slice(0, 30),
        hotel_name: String(row.hotelName).slice(0, 255),
        rating: [row.category, row.rating, row.starRating, row.hotelCategory]
          .map((value: unknown) => normalizeHotelStarRating(value))
          .find((value: number | null): value is number => value !== null) ?? 0,
        price: Number(row.totalPrice || row.price || row.totalHotelCost || 0),
        room_type: String(row.roomType || row.roomTypeName || '').trim() || null,
        meal_plan: String(row.mealPlan || row.mealPlanCode || '').trim() || null,
        search_reference: String(row.searchReference || row.bookingCode || '').trim() || null,
        full_payload: JSON.stringify({ ...row, searchRunId }),
        check_in_date: checkIn,
        check_out_date: checkOut,
        sort_rank: index,
        synced_at: checkedAt,
        status: 1,
        deleted: 0,
        recommendation_algorithm_version: resolveHotelRecommendationAlgorithm(),
        recommendation_search_run_id: searchRunId,
        recommendation_generated_at: checkedAt,
      });
    });
    if (cacheRows.size > 0) {
      await model.createMany({ data: Array.from(cacheRows.values()) });
    }
  }

  private async storeAvailabilityPreview(
    quoteId: string,
    planId: number,
    payload: Record<string, unknown>,
  ): Promise<string> {
    const previewId = `hotel-preview-${planId}-${randomUUID()}`;
    const model = (this.prisma as any).dvi_itinerary_hotel_availability_preview;
    if (!model?.create || !model?.updateMany) {
      throw new ServiceUnavailableException('Hotel availability preview storage is not configured.');
    }
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    await model.updateMany({
      where: { quote_id: String(quoteId).trim(), plan_id: planId, status: 1 },
      data: { status: 0, updatedon: now },
    });
    await model.create({
      data: {
        preview_id: previewId,
        quote_id: String(quoteId).trim(),
        plan_id: planId,
        payload_json: JSON.stringify(payload),
        expires_at: expiresAt,
        status: 1,
        createdon: now,
        updatedon: now,
      },
    });
    return previewId;
  }

  private async readAvailabilityPreview(
    tx: any,
    quoteId: string,
    previewId: string,
  ): Promise<Map<number, HotelAvailabilityProposal>> {
    const model = tx.dvi_itinerary_hotel_availability_preview;
    const preview = await model?.findFirst?.({
      where: {
        preview_id: String(previewId).trim(),
        quote_id: String(quoteId).trim(),
        status: 1,
        expires_at: { gt: new Date() },
      },
    });
    if (!preview) throw this.staleAvailabilityPreview();
    let payload: any;
    try { payload = JSON.parse(String(preview.payload_json || '{}')); } catch { payload = null; }
    if (!Array.isArray(payload?.proposals)) throw this.staleAvailabilityPreview();
    return new Map(payload.proposals.map((proposal: HotelAvailabilityProposal) => [proposal.selectionId, proposal]));
  }

  private staleAvailabilityPreview(): ConflictException {
    return new ConflictException({
      message: 'The saved hotel selection or availability preview has changed. Refresh availability and review it again.',
      code: 'HOTEL_AVAILABILITY_PREVIEW_EXPIRED',
    });
  }

  private selectionRevision(selection: any): string {
    return createHash('sha256').update(JSON.stringify([
      selection.itinerary_route_id, selection.itinerary_route_date, selection.group_type,
      selection.hotel_id, selection.hotel_code, selection.hotel_provider,
      selection.selected_rate_option_id, selection.selected_total_price, selection.updatedon,
      selection.selected_price_snapshot,
    ])).digest('hex');
  }

  private getSearchableRouteIds(routes: any[], noOfNights: number): Set<number> {
    return new Set(
      resolveHotelRequiredRoutes(routes || [], noOfNights)
        .map((route: any) => Number(route?.itinerary_route_ID || 0))
        .filter((routeId: number) => routeId > 0),
    );
  }

  private filterSearchableLiveRows(rows: any[], searchableRouteIds: Set<number>): any[] {
    if (searchableRouteIds.size === 0) return rows;
    return rows.filter((row: any) => {
      const routeId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || 0);
      return routeId > 0 && searchableRouteIds.has(routeId);
    });
  }

  async resetAndPersist(
    quoteId: string,
    createdBy = 0,
  ): Promise<{
    searchRunId: string;
    response: ItineraryHotelDetailsResponseDto;
    changeSummary: HotelAvailabilityChangeSummary;
  }> {
    // searchAndPersist owns the complete reset lifecycle. Keeping this method
    // as a thin entry point prevents reset and edit from drifting apart.
    const result = await this.searchAndPersist(quoteId, 'CREATE', createdBy, true);
    const hotelRows = Array.isArray((result.response as any)?.hotels)
      ? (result.response as any).hotels
      : [];

    // Reset normally performs the fresh CREATE search above. If that search
    // leaves a persisted snapshot with no hotel rows, immediately retry via
    // the explicit live-availability path. This handles transient supplier
    // responses without making React invent hotel rows or totals from an
    // empty snapshot.
    if (hotelRows.length === 0) {
      this.logger.warn('[HOTEL_AVAILABILITY_RESET_EMPTY_FALLBACK]', {
        quoteId,
        initialSearchRunId: result.searchRunId,
        message: 'Reset persisted zero hotel rows; retrying live availability rebuild.',
      });
      return this.searchAndPersist(quoteId, 'CHECK_AVAILABILITY', createdBy, true);
    }

    return result;
  }

  /**
   * Clear the editable hotel selections without fetching supplier inventory.
   * The explicit check-availability endpoint owns the subsequent fresh search.
   */
  async resetSelectionsOnly(quoteId: string): Promise<void> {
    const plan = await this.findPlan(quoteId);
    this.tboHotelDetails.clearCacheForQuote?.(quoteId);
    this.offlineHotelCatalog?.clearCache?.();

    await this.prisma.$transaction(async (tx) => {
      await this.clearEditableHotelSelections(tx, plan.itinerary_plan_ID);
      await tx?.dvi_itinerary_hotel_search_cache?.deleteMany?.({
        where: {
          quote_id: String(quoteId).trim(),
          plan_id: plan.itinerary_plan_ID,
        },
      });
    }, { maxWait: 15000, timeout: 120000 });
  }

  /**
   * Mark a selected stay as intentionally arranged externally by the traveler.
   * Keep the route/group row active so reads and later resets retain the user's
   * decision, but clear all commercial hotel identity and pricing fields.
   */
  async removeHotelSelection(
    quoteId: string,
    hotelDetailsId: number,
    removedBy = 0,
  ): Promise<{ removed: boolean; hotelDetailsId: number; routeIds: number[]; groupType: number }> {
    const plan = await this.findPlan(quoteId);
    const selectionId = Number(hotelDetailsId || 0);
    if (!selectionId) {
      throw new BadRequestException('Hotel selection ID is required');
    }

    const selection = await (this.prisma as any).dvi_itinerary_plan_hotel_details.findFirst({
      where: {
        itinerary_plan_hotel_details_ID: selectionId,
        itinerary_plan_id: Number(plan.itinerary_plan_ID),
        status: 1,
        deleted: 0,
      },
    });
    if (!selection) {
      throw new BadRequestException('The selected hotel is no longer active');
    }
    if (Number(selection.hotel_required || 0) === 2) {
      throw new ConflictException('Previous-night billing markers cannot be removed as hotel selections');
    }
    if (isProtectedHotelSelection(selection)) {
      throw new ConflictException('A confirmed hotel selection cannot be removed here');
    }

    const snapshot = parseHotelSelectionSnapshot(selection) as Record<string, any>;
    const routeIds = Array.from(new Set([
      Number(selection.itinerary_route_id || 0),
      ...(Array.isArray(snapshot.removedRouteIds) ? snapshot.removedRouteIds : []),
      ...(Array.isArray(snapshot.authoritativeRouteIds) ? snapshot.authoritativeRouteIds : []),
      ...(Array.isArray(snapshot.completeStayRouteIds) ? snapshot.completeStayRouteIds : []),
      ...(Array.isArray(snapshot.hotelStayCompleteStayRouteIds) ? snapshot.hotelStayCompleteStayRouteIds : []),
      ...(Array.isArray(snapshot.routeIds) ? snapshot.routeIds : []),
    ].map(Number).filter((routeId) => routeId > 0)));
    const groupType = Number(selection.group_type || 0);
    const removedSnapshot = JSON.stringify({
      selectionOrigin: USER_REMOVED_SELECTION_ORIGIN,
      removedRouteIds: routeIds,
      availabilityStatus: 'NO_SUPPLIER_AVAILABILITY',
      availabilityMessage: 'Hotel removed; traveler will arrange this stay independently.',
      removedAt: new Date().toISOString(),
      removedBy: Number(removedBy || 0) || null,
    });
    const emptySelectionData = {
      hotel_required: 0,
      hotel_category_id: 0,
      hotel_id: null,
      hotel_margin_percentage: 0,
      hotel_margin_gst_type: 0,
      hotel_margin_gst_percentage: 0,
      hotel_margin_rate: 0,
      hotel_margin_rate_tax_amt: 0,
      hotel_code: null,
      hotel_provider: null,
      hotel_booking_mode: null,
      price_source: null,
      is_live_rate: false,
      selected_rate_option_id: null,
      selected_price_per_night: null,
      selected_total_price: null,
      selected_currency: null,
      selection_origin: USER_REMOVED_SELECTION_ORIGIN,
      selected_price_snapshot: removedSnapshot,
      hotel_breakfast_cost: 0,
      hotel_breakfast_cost_gst_amount: 0,
      hotel_lunch_cost: 0,
      hotel_lunch_cost_gst_amount: 0,
      hotel_dinner_cost: 0,
      hotel_dinner_cost_gst_amount: 0,
      total_hotel_meal_plan_cost: 0,
      total_hotel_meal_plan_cost_gst_amount: 0,
      total_extra_bed_cost: 0,
      total_extra_bed_cost_gst_amount: 0,
      total_childwith_bed_cost: 0,
      total_childwith_bed_cost_gst_amount: 0,
      total_childwithout_bed_cost: 0,
      total_childwithout_bed_cost_gst_amount: 0,
      total_no_of_rooms: 0,
      total_room_cost: 0,
      total_room_gst_amount: 0,
      total_hotel_cost: 0,
      total_amenities_cost: 0,
      total_amenities_gst_amount: 0,
      total_hotel_tax_amount: 0,
      hotel_approval_status: 'NOT_REQUESTED',
      manual_confirmation_status: 'NOT_STARTED',
      requires_price_reacceptance: false,
      updatedon: new Date(),
      status: 1,
      deleted: 0,
    };

    await this.prisma.$transaction(async (tx: any) => {
      await tx.dvi_itinerary_plan_hotel_details.update({
        where: { itinerary_plan_hotel_details_ID: selectionId },
        data: emptySelectionData,
      });
      await tx?.dvi_itinerary_plan_hotel_room_details?.updateMany?.({
        where: {
          itinerary_plan_hotel_details_id: selectionId,
          status: 1,
          deleted: 0,
        },
        data: { status: 0, deleted: 1, updatedon: new Date() },
      });
      await tx?.dvi_itinerary_plan_hotel_room_amenities?.updateMany?.({
        where: {
          itinerary_plan_hotel_details_id: selectionId,
          status: 1,
          deleted: 0,
        },
        data: { status: 0, deleted: 1, updatedon: new Date() },
      });
    }, { maxWait: 15000, timeout: 120000 });

    return {
      removed: true,
      hotelDetailsId: selectionId,
      routeIds,
      groupType,
    };
  }

  /**
   * Retire all editable hotel selections and their dependent room data for a
   * scoped plan reset. Previous-night billing marker rows use hotel_required=2
   * and are intentionally preserved because they are itinerary timeline data,
   * not hotel-rate selections.
   */
  private async clearEditableHotelSelections(tx: any, planId: number): Promise<void> {
    const resetData = { status: 0, deleted: 1, updatedon: new Date() };
    const selectionWhere = {
      itinerary_plan_id: Number(planId),
      hotel_required: 1,
      status: 1,
      deleted: 0,
      // An explicit USER_REMOVED row is the user's Own Stay decision. Reset
      // clears editable supplier choices, but must not resurrect a hotel on a
      // route the user intentionally left for self-arrangement.
      OR: [
        { selection_origin: null },
        { selection_origin: { not: USER_REMOVED_SELECTION_ORIGIN } },
      ],
    };

    await tx?.dvi_itinerary_plan_hotel_room_details?.updateMany?.({
      where: { itinerary_plan_id: Number(planId), status: 1, deleted: 0 },
      data: resetData,
    });
    await tx?.dvi_itinerary_plan_hotel_room_amenities?.updateMany?.({
      where: { itinerary_plan_id: Number(planId), status: 1, deleted: 0 },
      data: resetData,
    });
    await tx?.dvi_itinerary_plan_hotel_details?.updateMany?.({
      where: selectionWhere,
      data: resetData,
    });

    const remaining = await tx?.dvi_itinerary_plan_hotel_details?.count?.({
      where: selectionWhere,
    });
    if (Number(remaining || 0) > 0) {
      throw new Error(`Hotel reset left ${remaining} editable selection(s) active`);
    }
  }

  async fetchOfflineForStay(
    quoteId: string,
    routeId?: number,
    createdBy = 0,
  ): Promise<{
    response: ItineraryHotelDetailsResponseDto;
    changeSummary: HotelAvailabilityChangeSummary;
  }> {
    const { plan, requestedRoutes, requestedRouteIds, rows, offlineFetch } = await this.loadOfflineCatalogue(quoteId, routeId);
    const searchRunId = `offline-${plan.itinerary_plan_ID}-${randomUUID()}`;
    const checkedAt = new Date();

    const changeSummary = await this.prisma.$transaction((tx) => this.reconcileSelections(
      tx,
      plan.itinerary_plan_ID,
      rows,
      searchRunId,
      createdBy,
      true,
      requestedRouteIds,
      this.getPlanMealPlanCode(plan),
      this.getPlanMealPlanFlags(plan),
    ));
    const response = await this.buildFreshResponse(
      quoteId, plan, rows, searchRunId, checkedAt, requestedRoutes, 'FRESH', { offlineFetch },
    );
    return { response, changeSummary };
  }

  async readOfflineCatalogue(quoteId: string, routeId: number) {
    const { rows, routes, noOfNights } = await this.loadOfflineCatalogue(quoteId, routeId);
    const margin = await this.hotelPricingService.resolveEffectiveHotelMarginPercentage({});
    const normalised = rows.map((row) => this.normalizeRatePlanLabels(row));
    const hotels = await this.applyCompleteStayAvailability(this.buildSharedHotelInventory(normalised, margin), routes, noOfNights);
    return { hotels };
  }

  private async loadOfflineCatalogue(quoteId: string, routeId?: number) {
    const plan = await this.findPlan(quoteId);
    const routes = await this.prisma.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: plan.itinerary_plan_ID, deleted: 0 },
      orderBy: { itinerary_route_date: 'asc' },
    });
    const noOfNights = Math.max(Number((plan as any).no_of_nights || 0), 0);
    const hotelSearchRoutes = await withEarlyArrivalHotelCheckIn(this.prisma, plan.itinerary_plan_ID, routes);
    const requestedRoutes = routeId
      ? await this.getContinuousStayRoutes(hotelSearchRoutes, Number(routeId), noOfNights)
      : hotelSearchRoutes.filter((_, index) => !(index === hotelSearchRoutes.length - 1 && index >= noOfNights));
    const requestedRouteIds = new Set(requestedRoutes.map((route: any) => Number(route.itinerary_route_ID || 0)));
    if (requestedRouteIds.size === 0) throw new BadRequestException('Hotel stay route was not found');

    const roomCount = Math.max(Number((plan as any).preferred_room_count || 1), 1);
    const adultCount = Math.max(Number((plan as any).total_adult || 0), 0);
    const childCount = Math.max(Number((plan as any).total_children || 0), 0);
    const childAges = childCount > 0
      ? (await this.prisma.dvi_itinerary_traveller_details.findMany({
          where: { itinerary_plan_ID: plan.itinerary_plan_ID, traveller_type: 2, deleted: 0 },
          orderBy: { traveller_details_ID: 'asc' },
        })).map((traveller: any) => Math.trunc(Number(traveller.traveller_age)))
        .filter((age: number) => Number.isFinite(age) && age >= 0 && age <= 11)
      : [];
    const guestNationality = String((plan as any).guest_nationality || 'IN').trim().toUpperCase() || 'IN';
    const offlineByRoute = await this.offlineHotelCatalog.fetchOfflineHotelsForRoutes(
      requestedRoutes,
      Math.max(requestedRoutes.length, 1),
      guestNationality,
      roomCount,
      adultCount,
      childCount,
      childAges,
      String((plan as any).meal_plan_code || ''),
      [],
      {
        extraBedCount: Number((plan as any).total_extra_bed || 0),
        childWithBedCount: Number((plan as any).total_child_with_bed || 0),
        childWithoutBedCount: Number((plan as any).total_child_without_bed || 0),
      },
    );

    const recommendationGroupTypes = await this.getRecommendationGroupTypes(plan.itinerary_plan_ID);
    const offlineRows = this.materializeOfflineRows(offlineByRoute, requestedRoutes, recommendationGroupTypes);
    const offlineNoResultRouteIds = requestedRoutes
      .filter((route: any) => (offlineByRoute.get(Number(route.itinerary_route_ID || 0)) || []).length === 0)
      .map((route: any) => Number(route.itinerary_route_ID || 0))
      .filter((id: number) => id > 0);
    const offlineFetch = {
      requestedRouteIds: Array.from(requestedRouteIds),
      fetchedHotelCount: offlineRows.length,
      noResultRouteIds: offlineNoResultRouteIds,
    };
    return { plan, routes: hotelSearchRoutes, noOfNights, requestedRoutes, requestedRouteIds, rows: this.dedupeRows(offlineRows), offlineFetch };
  }

  private async resolveStayCityByRouteId(routes: any[], db: any = this.prisma): Promise<Map<number, string>> {
    const routeLocationIds = Array.from(new Set(
      (routes || [])
        .map((route: any) => String(route?.location_id ?? '').trim())
        .filter((value: string) => /^\d+$/.test(value)),
    ));
    const storedLocations = routeLocationIds.length > 0 && db?.dvi_stored_locations?.findMany
      ? await db.dvi_stored_locations.findMany({
          where: { location_ID: { in: routeLocationIds.map((value) => BigInt(value)) } },
          select: { location_ID: true, destination_location_city: true },
        })
      : [];
    const cityEntries = (storedLocations || []).map((location: any): [string, string] => [
        String(location?.location_ID ?? ''),
        String(location?.destination_location_city ?? '').trim(),
      ]);
    const cityByLocationId = new Map<string, string>(cityEntries);
    const routeCities = (routes || []).map((route: any): [number, string] => {
      const routeId = Number(route?.itinerary_route_ID || route?.itineraryRouteId || 0);
      const mappedCity = cityByLocationId.get(String(route?.location_id ?? '')) || '';
      const label = String(route?.next_visiting_location || route?.nextVisitingLocation || route?.location_name || '').trim();
      const canonicalCity = normalizeCityName(mappedCity || label);
      return [routeId, canonicalCity || label.toLowerCase()];
    });
    return new Map<number, string>(routeCities.filter(([routeId, city]) => routeId > 0 && Boolean(city)));
  }

  private async getContinuousStayRoutes(routes: any[], routeId: number, noOfNights: number): Promise<any[]> {
    const eligibleRoutes = (routes || []).filter((route: any, index: number) =>
      !(index === routes.length - 1 && index >= noOfNights),
    );
    const targetIndex = eligibleRoutes.findIndex((route: any) => Number(route.itinerary_route_ID || 0) === routeId);
    if (targetIndex < 0) return [];
    const stayCityByRouteId = await this.resolveStayCityByRouteId(eligibleRoutes);
    const destinationOf = (route: any) => stayCityByRouteId.get(Number(route.itinerary_route_ID || 0)) || '';
    const dateOf = (route: any) => new Date(route.itinerary_route_date).getTime();
    let start = targetIndex;
    let end = targetIndex;
    while (start > 0 && destinationOf(eligibleRoutes[start - 1]) === destinationOf(eligibleRoutes[targetIndex]) &&
      sameHouseboatPreference(eligibleRoutes[start - 1], eligibleRoutes[targetIndex]) &&
      dateOf(eligibleRoutes[start]) - dateOf(eligibleRoutes[start - 1]) === 24 * 60 * 60 * 1000) start -= 1;
    while (end < eligibleRoutes.length - 1 && destinationOf(eligibleRoutes[end + 1]) === destinationOf(eligibleRoutes[targetIndex]) &&
      sameHouseboatPreference(eligibleRoutes[end + 1], eligibleRoutes[targetIndex]) &&
      dateOf(eligibleRoutes[end + 1]) - dateOf(eligibleRoutes[end]) === 24 * 60 * 60 * 1000) end += 1;
    return eligibleRoutes.slice(start, end + 1);
  }

  private materializeOfflineRows(
    offlineByRoute: Map<number, any[]>,
    routes: any[],
    recommendationGroupTypes: number[] = [1],
  ): any[] {
    const groupTypes = this.normalizeRecommendationGroupTypes(recommendationGroupTypes);
    return (routes || []).flatMap((route: any, routeIndex: number) => {
      const routeId = Number(route?.itinerary_route_ID || 0);
      if (routeId <= 0) return [];
      const routeDate = route?.itinerary_route_date instanceof Date
        ? route.itinerary_route_date.toISOString().slice(0, 10)
        : String(route?.itinerary_route_date || '').slice(0, 10);
      const destination = String(route?.next_visiting_location || route?.location_name || '').trim();
      return (offlineByRoute.get(routeId) || []).flatMap((row: any) => {
        const isOffline = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase() === 'offline';
        const nightlyRates = Array.isArray(row?.nightlyRates) ? row.nightlyRates : [];
        const routeNight = isOffline
          ? nightlyRates.find((night: any) => String(night?.date || '').slice(0, 10) === routeDate)
          : null;
        const roomCount = Math.max(Number(row?.roomCount || row?.noOfRooms || row?.total_no_of_rooms || 1), 1);
        const routeFields = routeNight
          ? {
              // Keep totalStayPrice/price as the full continuous-stay offer
              // total for recommendation ranking. These fields are the
              // route-night values consumed by a selected itinerary row.
              basePricePerNight: Number((Number(routeNight.baseAmount || 0) / roomCount).toFixed(2)),
              baseTotalPrice: Number(routeNight.baseAmount || 0),
              pricePerNight: Number(routeNight.sellAmount || 0),
              hotelMarginAmount: Number(routeNight.marginAmount || 0),
              offlineRouteNightApplied: true,
              // Keep route-level catalog coverage separate from the final
              // complete-stay selection decision. A partial offline offer
              // must remain visible so the stay decorator can report the
              // exact missing night, but it must never become selectable.
              stayCoverageAvailable: Array.isArray(row?.availableDates) && row.availableDates.length > 0
                ? row.availableDates.map(String).includes(routeDate)
                : true,
            }
          : {};
        return groupTypes.map((groupType) => ({
          ...row,
          ...routeFields,
          groupType,
          itineraryRouteId: routeId,
          routeId,
          itineraryRouteDate: routeDate,
          date: routeDate,
          day: row.day || `Day ${routeIndex + 1} | ${routeDate}`,
          destination: row.destination || destination,
        }));
      });
    });
  }

  private extractRecommendationGroupTypes(values: unknown[]): number[] {
    return Array.from(new Set((values || [])
      .map((value: any) => Number(value?.group_type ?? value?.groupType ?? value))
      .filter((value: number) => Number.isInteger(value) && value >= 1 && value <= 4)))
      .sort((a, b) => a - b);
  }

  private normalizeRecommendationGroupTypes(values: unknown[], fallbackValues: unknown[] = []): number[] {
    const groups = this.extractRecommendationGroupTypes(values);
    if (groups.length > 0) return groups;
    const fallbackGroups = this.extractRecommendationGroupTypes(fallbackValues);
    return fallbackGroups.length > 0 ? fallbackGroups : [1];
  }

  private async getRecommendationGroupTypes(planId: number, planRows: any[] = [], fallbackRows: any[] = []): Promise<number[]> {
    const persistedRows = planRows.length > 0
      ? planRows
      : await (this.prisma as any).dvi_itinerary_plan_hotel_details.findMany({
          where: { itinerary_plan_id: Number(planId || 0), deleted: 0, status: 1 },
          select: { group_type: true },
        }).catch(() => []);
    // An empty persisted selection set is not Group 1. Preserve that absence
    // so reset/create can derive all active package groups from the fresh
    // response. Previously normalizeRecommendationGroupTypes([]) returned
    // [1], causing offline inventory (and therefore auto-selection) to be
    // materialized only for Recommended #1.
    const persistedGroups = this.extractRecommendationGroupTypes(persistedRows);
    return planRows.length > 0 || persistedGroups.length > 0
      ? persistedGroups
      : this.normalizeRecommendationGroupTypes([], fallbackRows.length > 0 ? fallbackRows : [1, 2, 3, 4]);
  }

  private async sanitizeLegacyResponse(
    response: ItineraryHotelDetailsResponseDto,
    plan: any,
  ): Promise<ItineraryHotelDetailsResponseDto> {
    const hotels = await this.attachDviGalleryImages(await this.attachTboMasterGalleryImages(
      (Array.isArray(response?.hotels) ? response.hotels : [])
      .filter((row: any) => {
        const name = String(row?.hotelName || '').trim().toLowerCase();
        if (row?.isPlaceholder === true || row?.synthetic === true) return false;
        if (name.includes('previously selected hotel') || name === 'no hotels available') return false;
        return Number(row?.itineraryRouteId || row?.routeId || 0) > 0 &&
          Boolean(String(row?.date || row?.checkInDate || '').trim());
        })
      .map((row: any) => this.toClientHotelRow(row)),
    ));
    const availability = (response as any)?.hotelAvailability || {};
    // The compact response intentionally contains only the first card page.
    // Selection state is a separate contract, so it must not be derived from
    // that page: a persisted selection can legitimately be outside page 1.
    // Load only the scalar selection fields needed by hotelSelectionState;
    // never append these rows to `hotels` or reintroduce the large payload.
    const persistedSelectionRows = await (this.prisma as any).dvi_itinerary_plan_hotel_details
      ?.findMany?.({
        where: {
          itinerary_plan_id: Number(plan?.itinerary_plan_ID || 0),
          hotel_required: 1,
          status: 1,
          deleted: 0,
        },
        select: {
          itinerary_plan_hotel_details_ID: true,
          group_type: true,
          itinerary_plan_id: true,
          itinerary_route_id: true,
          itinerary_route_date: true,
          hotel_id: true,
          hotel_code: true,
          hotel_provider: true,
          hotel_booking_mode: true,
          price_source: true,
          selected_rate_option_id: true,
          selected_price_per_night: true,
          selected_total_price: true,
          selected_currency: true,
          selected_price_snapshot: true,
          total_no_of_rooms: true,
          selection_origin: true,
        },
      }) || [];
    const persistedTboCodes = Array.from(new Set(
      persistedSelectionRows
        .filter((row: any) => ['tbo', 'vsr'].includes(String(row?.hotel_provider || '').trim().toLowerCase()))
        .map((row: any) => {
          const snapshot = parseHotelSelectionSnapshot(row);
          return String(row?.hotel_code || snapshot.providerHotelCode || snapshot.hotelCode || '').trim();
        })
        .filter(Boolean),
    ));
    let persistedTboMasters: any[] = [];
    if (persistedTboCodes.length > 0) {
      try {
        persistedTboMasters = await (this.prisma as any).tbo_hotel_master?.findMany?.({
          where: { tbo_hotel_code: { in: persistedTboCodes }, status: 1 },
          select: { tbo_hotel_code: true, hotel_name: true, star_rating: true },
        }) || [];
      } catch (error) {
        this.logger.warn(`Unable to enrich persisted TBO identities: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const persistedTboMasterMap = new Map(
      persistedTboMasters.map((master: any) => [String(master?.tbo_hotel_code || '').trim(), master]),
    );
    const persistedSelectionRowsWithIdentity = persistedSelectionRows.map((row: any) => {
      const snapshot = parseHotelSelectionSnapshot(row);
      const provider = String(row?.hotel_provider || snapshot.provider || '').trim().toLowerCase();
      const code = String(row?.hotel_code || snapshot.providerHotelCode || snapshot.hotelCode || '').trim();
      if (provider !== 'tbo' && provider !== 'vsr') return row;
      const identity = resolvePersistedHotelIdentity(row, null, persistedTboMasterMap.get(code) || null);
      return {
        ...row,
        ...(identity.hotelName ? { hotelName: identity.hotelName } : {}),
        ...(identity.category > 0 ? { category: identity.category } : {}),
      };
    });
    const routeDetailsModel = (this.prisma as any).dvi_itinerary_route_details;
    const currentRoutes = routeDetailsModel?.findMany
      ? await routeDetailsModel.findMany({
          where: { itinerary_plan_ID: Number(plan?.itinerary_plan_ID || 0), deleted: 0 },
          orderBy: { itinerary_route_date: 'asc' },
          select: {
            itinerary_route_ID: true,
            itinerary_route_date: true,
            next_visiting_location: true,
            location_name: true,
          },
        })
      : [];
    const noOfNights = Math.max(Number(plan?.no_of_nights || 0), 0);
    const searchableRoutes = resolveHotelRequiredRoutes(currentRoutes, noOfNights);
    const toDateOnly = (value: unknown): string => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
      const parsed = value instanceof Date ? value : new Date(raw);
      if (Number.isNaN(parsed.getTime())) return '';
      const businessDate = new Date(parsed.getTime() + 330 * 60 * 1000);
      return businessDate.toISOString().slice(0, 10);
    };
    const stayRoutes = searchableRoutes
      .map((route: any, index: number) => {
        const routeId = Number(route?.itinerary_route_ID || 0);
        const date = toDateOnly(route?.itinerary_route_date);
        if (!routeId || !date) return null;
        return {
          routeId,
          dayNumber: index + 1,
          date,
          destination: String(route?.next_visiting_location || route?.location_name || '').trim(),
        };
      })
      .filter((route: any): route is { routeId: number; dayNumber: number; date: string; destination: string } => Boolean(route));
    const hasSharedInventory = Array.isArray(availability.sharedHotelInventory);
    const sharedInventory = hasSharedInventory
      ? await this.attachTboMasterGalleryImages(availability.sharedHotelInventory)
      : [];
    const effectiveCoveredRouteIds = this.buildEffectiveCoveredRouteIds(
      currentRoutes,
      sharedInventory,
      [],
      noOfNights,
    );
    // A persisted selected row is not availability evidence. Empty-state
    // blocks must be derived from the current shared supplier snapshot, or a
    // stale selection can hide a genuinely empty stay (and vice versa).
    const emptyStayBlocks = stayRoutes
      .filter((route) => !effectiveCoveredRouteIds.has(route.routeId))
      .map((route) => ({
        routeIds: [route.routeId],
        dayNumbers: [route.dayNumber],
        dates: [route.date],
        destination: route.destination,
      }));
    const supplierHotels = hotels.filter((row: any) => {
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      return row?.isBookable !== false && provider !== 'offline' && provider !== 'external';
    });
    const existingTabs = Array.isArray(response.hotelTabs)
      ? response.hotelTabs
      : [];
    const recommendationTabs = existingTabs;

    const hotelSelectionState = buildHotelSelectionState({
      tabs: recommendationTabs,
      rows: [...hotels, ...persistedSelectionRowsWithIdentity],
      requiredRoutes: searchableRoutes,
    });

    return {
      ...response,
      hotelTabs: synchronizeHotelTabTotals(recommendationTabs, hotelSelectionState),
      hotelSelectionState,
      hotels,
      totalRoomCount: hotels.length,
      hotelAvailability: {
        ...availability,
        ...(hasSharedInventory ? { sharedHotelInventory: sharedInventory } : {}),
        hasSupplierHotels: availability.hasSupplierHotels ?? supplierHotels.length > 0,
        supplierHotelCount: availability.supplierHotelCount ?? supplierHotels.length,
        placeholderRowCount: 0,
        totalSearchRoutes: stayRoutes.length,
        emptySearchRoutes: emptyStayBlocks.length,
        isPlaceholderOnly: false,
        availabilityState: availability.availabilityState || 'NOT_CHECKED',
        stayRoutes,
        emptyStayBlocks,
        message: hotels.length > 0
          ? 'Showing persisted hotel availability while the latest rates are validated automatically.'
          : 'No persisted hotel options are available yet. Availability will be searched automatically.',
      },
    } as ItineraryHotelDetailsResponseDto;
  }

  private parsePayload(payload: unknown): any | null {
    if (payload && typeof payload === 'object') return payload;
    try { return JSON.parse(String(payload || '')); } catch { return null; }
  }

  /**
   * Persisted/cache rows must reflect the active TBO master gallery. Image
   * fields are presentation data; pricing, selection, and rate identity stay
   * unchanged.
   */
  private async attachTboMasterGalleryImages(rows: any[]): Promise<any[]> {
    if (!Array.isArray(rows) || rows.length === 0) return rows || [];

    const isTboRow = (row: any): boolean => {
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      const providerDisplayName = String(row?.providerDisplayName || '').trim().toLowerCase();
      return provider === 'tbo' || providerDisplayName === 'vsr';
    };
    const getCode = (row: any): string => String(
      row?.providerHotelCode || row?.provider_hotel_code || row?.hotelCode || row?.hotel_code || '',
    ).trim();
    const codes = Array.from(new Set(
      rows
        .filter(isTboRow)
        .map(getCode)
        .filter(Boolean),
    ));
    if (codes.length === 0 || !this.tboMasterGallery) return rows;

    const galleries = await this.tboMasterGallery.getHotelImagesForCodes(codes);
    if (galleries.size === 0) return rows;
    const galleryForCode = (code: string) => galleries.get(code) || galleries.get(
      codes.find((candidate) => candidate.toLowerCase() === code.toLowerCase()) || '',
    ) || [];

    return rows.map((row: any) => {
      if (!isTboRow(row)) return row;
      const gallery = galleryForCode(getCode(row));
      if (gallery.length === 0) return row;
      return {
        ...row,
        images: gallery.map((image) => image.url),
        primaryImageUrl: gallery.find((image) => image.isPrimary)?.url || gallery[0]?.url || null,
      };
    });
  }

  /**
   * Persisted/cache rows can contain stale one-image snapshots. Refresh AX and
   * Offline image fields from the active DVI gallery; pricing, room identity,
   * selection, and provider fields remain unchanged.
   */
  private async attachDviGalleryImages(rows: any[]): Promise<any[]> {
    if (!Array.isArray(rows) || rows.length === 0) return rows || [];

    const isDviRow = (row: any): boolean => {
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      const providerDisplayName = String(row?.providerDisplayName || '').trim().toLowerCase();
      return provider === 'offline' || provider === 'axisrooms' || provider === 'ax' ||
        providerDisplayName === 'offline' || providerDisplayName === 'axisrooms';
    };
    const getHotelId = (row: any): number => Number(
      row?.canonicalHotelId || row?.hotelId || row?.hotel_id || 0,
    );
    const ids = Array.from(new Set(
      rows
        .filter(isDviRow)
        .map(getHotelId)
        .filter((id) => Number.isInteger(id) && id > 0),
    ));
    if (ids.length === 0 || !this.prisma?.dvi_hotel_gallery_details) return rows;

    const galleryRows = await this.prisma.dvi_hotel_gallery_details.findMany({
      where: { hotel_id: { in: ids }, status: 1, deleted: 0 },
      orderBy: [{ hotel_id: 'asc' }, { sort_order: 'asc' }, { hotel_gallery_details_id: 'asc' }],
      select: { hotel_id: true, hotel_gallery_name: true, is_primary: true },
    });
    const galleries = new Map<number, Array<{ url: string; isPrimary: boolean }>>();
    for (const image of galleryRows) {
      const id = Number(image.hotel_id);
      const bucket = galleries.get(id) || [];
      bucket.push({
        url: `/uploads/hotel_gallery/${id}/${encodeURIComponent(String(image.hotel_gallery_name || ''))}`,
        isPrimary: Number(image.is_primary) === 1,
      });
      galleries.set(id, bucket);
    }

    return rows.map((row: any) => {
      if (!isDviRow(row)) return row;
      const gallery = galleries.get(getHotelId(row)) || [];
      if (gallery.length === 0) return row;
      return {
        ...row,
        images: gallery.map((image) => image.url),
        primaryImageUrl: gallery.find((image) => image.isPrimary)?.url || gallery[0]?.url || null,
      };
    });
  }

  /** Same payable basis on fresh and cached pages, without changing rate data. */
  private async attachCardQuotes(rows: any[], plan: any): Promise<any[]> {
    if (!rows.length) return rows;
    const fallbackMargin = await this.hotelPricingService.resolveEffectiveHotelMarginPercentage({});
    const hotelIds = Array.from(new Set<number>(rows
      .filter(row => String(row.provider || '').toLowerCase() === 'axisrooms')
      .map(row => this.persistedHotelId(row)).filter(id => id > 0)));
    const masters = hotelIds.length && (this.prisma as any).dvi_hotel?.findMany
      ? await (this.prisma as any).dvi_hotel.findMany({
          where: { hotel_id: { in: hotelIds } }, select: { hotel_id: true, hotel_margin: true },
        }) : [];
    const margins = new Map<number, number>(masters.map((hotel: any) => [Number(hotel.hotel_id), Number(hotel.hotel_margin)]));
    const rooms = Math.max(Number(plan?.preferred_room_count || 1), 1);
    const batchMealConfig = rows.some(row => getTboBatchSearchTotal(row, rooms) !== null)
      ? await this.getMapDinnerFallbackConfig() : null;
    return rows.map(row => {
      const margin = Number(margins.get(this.persistedHotelId(row)) || row.hotelMarginPercentage || fallbackMargin || 0);
      const quote = (option: any) => buildHotelCardQuote({
        // A nested rate owns its money and room-night breakdown. Inheriting
        // the parent's fare would price another room using the default room.
        ...option,
        provider: option.provider || row.provider,
        currency: option.currency || row.currency,
        numberOfNights: option.numberOfNights ?? row.numberOfNights,
        nights: option.nights ?? row.nights,
        itineraryRouteId: row.itineraryRouteId || row.routeId,
        date: row.date || row.itineraryRouteDate || row.checkInDate,
      }, Number(margins.get(this.persistedHotelId(row)) || option.hotelMarginPercentage || margin), rooms);
      const supplierFare = getTboBatchSearchTotal(row, rooms);
      const currency = String(row.currency || row.tboRoomBatches?.[0]?.currency || 'INR').toUpperCase();
      const batchMargin = Math.max(Number(fallbackMargin || 0), 0);
      const dates = Number((Date.parse(row.checkOutDate) - Date.parse(row.checkInDate)) / 86400000);
      const stayNights = Number.isInteger(dates) && dates > 0 ? dates : 1;
      const batchMealPlanQuotes = supplierFare !== null && batchMealConfig
        ? getTboBatchMealPlanQuotes(row, stayNights, batchMargin, batchMealConfig)
        : undefined;
      return {
        ...row, cardQuote: quote(row),
        ...(supplierFare === null ? {} : {
          batchSupplierQuote: {
            amount: Math.round(supplierFare * (100 + batchMargin)) / 100,
            currency,
          },
          batchMealPlanQuotes,
        }),
        ...(Array.isArray(row.rateOptions) ? {
          rateOptions: row.rateOptions.map((option: any) => ({ ...option, cardQuote: quote(option) })),
        } : {}),
      };
    });
  }

  private toClientHotelRow(row: any): any {
    const snapshot = parseHotelSelectionSnapshot(row) as any;
    const fallbackSource = row?.tboMapFallbackApplied === true ? row : snapshot;
    const tboMapFallbackMetadata = fallbackSource?.tboMapFallbackApplied === true
      ? {
          tboMapFallbackApplied: true,
          tboMapFallbackTargetMealPlan: fallbackSource.tboMapFallbackTargetMealPlan || fallbackSource.mealPlanCode || fallbackSource.mealPlan || null,
          tboMapFallbackBreakfastRate: Number(fallbackSource.tboMapFallbackBreakfastRate || fallbackSource.tboMapFallbackBreakfastPerPerson || 0),
          tboMapFallbackBreakfastPerPerson: Number(fallbackSource.tboMapFallbackBreakfastPerPerson || fallbackSource.tboMapFallbackBreakfastRate || 0),
          tboMapFallbackBreakfastPerNight: Number(fallbackSource.tboMapFallbackBreakfastPerNight || 0),
          tboMapFallbackBreakfastTotal: Number(fallbackSource.tboMapFallbackBreakfastTotal || 0),
          tboMapFallbackSourceMealPlan: fallbackSource.tboMapFallbackSourceMealPlan || 'CP',
          tboMapFallbackDinnerRate: Number(fallbackSource.tboMapFallbackDinnerRate || fallbackSource.tboMapFallbackDinnerPerPerson || 0),
          tboMapFallbackDinnerPerPerson: Number(fallbackSource.tboMapFallbackDinnerPerPerson || fallbackSource.tboMapFallbackDinnerRate || 0),
          tboMapFallbackDinnerComponentPerNight: Number(fallbackSource.tboMapFallbackDinnerComponentPerNight || 0),
          tboMapFallbackDinnerComponentTotal: Number(fallbackSource.tboMapFallbackDinnerComponentTotal || 0),
          tboMapFallbackDinnerPerNight: Number(fallbackSource.tboMapFallbackDinnerPerNight || fallbackSource.tboMapFallbackDinnerTotal || fallbackSource.hotelMealPlanCost || 0),
          tboMapFallbackDinnerTotal: Number(fallbackSource.tboMapFallbackDinnerTotal || fallbackSource.totalHotelMealPlanCost || fallbackSource.hotelMealPlanCost || 0),
          hotelMealPlanCost: Number(fallbackSource.hotelMealPlanCost || fallbackSource.tboMapFallbackDinnerPerNight || fallbackSource.tboMapFallbackDinnerTotal || 0),
          totalHotelMealPlanCost: Number(fallbackSource.totalHotelMealPlanCost || fallbackSource.tboMapFallbackDinnerTotal || fallbackSource.hotelMealPlanCost || 0),
        }
      : {};
    const {
      recommendationTabs: _recommendationTabs,
      offlineFetch: _offlineFetch,
      authoritativeRecommendation: _authoritativeRecommendation,
      autoSelectionStatus: _autoSelectionStatus,
      autoSelectionCandidate: _autoSelectionCandidate,
      autoSelectionIdentity: _autoSelectionIdentity,
      autoSelectionFallbackFromGroup: _autoSelectionFallbackFromGroup,
      authoritativeStayKey: _authoritativeStayKey,
      authoritativeParentRouteId: _authoritativeParentRouteId,
      authoritativeRouteIds: _authoritativeRouteIds,
      authoritativeCheckInDate: _authoritativeCheckInDate,
      authoritativeCheckOutDate: _authoritativeCheckOutDate,
      stayCoverageAvailable: _stayCoverageAvailable,
      tboAvailabilityHotelCode: _tboAvailabilityHotelCode,
      ...clientRow
    } = row || {};
    const canonical = clientRow.providerHotelCode || clientRow.hotelCode;
    if (String(clientRow.provider || '').toLowerCase() === 'tbo') {
      const source = verifyTboAvailabilityFallbackCode(
        canonical, clientRow.searchReference, clientRow.bookingCode, clientRow.rateOptionId,
      );
      if (source) clientRow.tboAvailabilityHotelCode = source;
    }
    if (Array.isArray(clientRow.rateOptions)) {
      clientRow.rateOptions = this.canonicalizeRateOptions(clientRow, clientRow.rateOptions)
        .map((option: any) => this.toClientRateOption(option, clientRow.provider, canonical));
    }
    if (getTboBatchSearchTotal(clientRow) !== null) {
      // Older cached previews have already gone through single-rate stay
      // coverage, which treated their missing parent BookingCode as no rate.
      // Expose the search match while keeping the ordinary card unselectable.
      const availabilityMessage = 'Rates found for all supplier batches. Verify the complete stay before choosing.';
      return {
        ...clientRow,
        ...tboMapFallbackMetadata,
        availabilityStatus: 'BATCH_SEARCH_MATCH',
        hotelStayAvailabilityStatus: 'BATCH_SEARCH_MATCH',
        availabilityMessage,
        hotelStayAvailabilityMessage: availabilityMessage,
        unavailableDates: [],
        hotelStayUnavailableDates: [],
      };
    }
    return { ...clientRow, ...tboMapFallbackMetadata };
  }

  private toClientRateOption(option: any, parentProvider?: unknown, parentHotelCode?: unknown): any {
    const source = option && typeof option === 'object' ? option : {};
    const fields = [
      'rateOptionId', 'rate_option_id', 'optionKey', 'option_key', 'bookingCode', 'booking_code', 'isPriority',
      'searchReference', 'search_reference', 'roomId', 'room_id', 'rateId', 'rate_id',
      'roomTypeId', 'room_type_id', 'roomType', 'roomTypeName', 'mealPlan', 'mealPlanCode',
      'ratePlanName', 'provider', 'providerDisplayName', 'providerHotelCode', 'currency',
      'pricePerNight', 'totalStayPrice', 'totalPrice', 'totalAmount', 'price', 'basePricePerNight',
      'baseTotalPrice', 'startingFromAmount', 'startingFromBaseAmount', 'priceDifference', 'cardQuote',
      'numberOfNights', 'nights', 'checkInDate', 'checkOutDate',
      'bookingMode', 'priceSource', 'isLiveRate', 'isLiveBookable', 'isSelectable',
      'requiresHotelApproval', 'approvalStatus', 'manualConfirmationStatus', 'isBookable',
      'availabilityStatus', 'availabilityState', 'availabilityMessage',
      'availableDates', 'unavailableDates', 'completeStayBookable', 'completeStayRouteIds', 'rateConditions',
      'cancellationPolicy', 'inclusions', 'facilities', 'amenities', 'mandatorySupplements',
      'supplementSummary',
      'hotelMarginPercentage', 'hotelMarginAmount', 'hotelMarginStayAmount',
      'hotelMarginTotalAmount', 'amountIncludesHotelMargin', 'pricingIncludesHotelMargin',
      'hotelMealPlanCost', 'totalHotelMealPlanCost',
      'tboMapFallbackApplied', 'tboMapFallbackSourceMealPlan',
      'tboMapFallbackTargetMealPlan',
      'tboMapFallbackBreakfastRate', 'tboMapFallbackBreakfastPerPerson',
      'tboMapFallbackBreakfastPerNight', 'tboMapFallbackBreakfastTotal',
      'tboMapFallbackDinnerRate', 'tboMapFallbackDinnerPerPerson',
      'tboMapFallbackDinnerComponentPerNight', 'tboMapFallbackDinnerComponentTotal',
      'tboMapFallbackDinnerPerNight', 'tboMapFallbackDinnerTotal',
      'tboRoomNightBreakdown', 'tboChildWithBedRooming', 'supplierSearchCompletedAt', 'supplierSessionExpiresAt',
    ];
    const result = fields.reduce((result: any, field: string) => {
      if (source[field] === undefined) return result;
      if (field === 'tboRoomNightBreakdown' && String(source.provider || parentProvider || '').trim().toLowerCase() !== 'tbo') {
        return result;
      }
      result[field] = source[field];
      return result;
    }, {});
    const optionHotelCode = source.providerHotelCode || source.hotelCode || parentHotelCode;
    if (String(source.provider || parentProvider || '').toLowerCase() === 'tbo' &&
        String(optionHotelCode || '') === String(parentHotelCode || '')) {
      const supplierCode = verifyTboAvailabilityFallbackCode(
        optionHotelCode,
        source.searchReference || source.search_reference,
        source.bookingCode || source.booking_code,
        source.rateOptionId || source.rate_option_id,
      );
      if (supplierCode) result.tboAvailabilityHotelCode = supplierCode;
    }
    return result;
  }

  /**
   * Stored recommendation tabs are metadata, not another hotel inventory.
   * Older snapshots embedded complete package hotel arrays in each tab;
   * returning those arrays repeated the inventory on top of `hotels` and
   * `sharedHotelInventory`. Keep only the documented tab/stay fields needed
   * by the client for totals and group identity.
   */
  private toClientHotelTab(tab: any): any {
    const source = tab && typeof tab === 'object' ? tab : {};
    const stayResults = Array.isArray(source.stayResults)
      ? source.stayResults.map((stay: any) => ({
          stayKey: String(stay?.stayKey || '').trim(),
          parentRouteId: Number(stay?.parentRouteId || 0),
          routeIds: Array.isArray(stay?.routeIds)
            ? stay.routeIds.map((id: any) => Number(id || 0)).filter((id: number) => id > 0)
            : [],
          destination: String(stay?.destination || '').trim(),
          checkInDate: String(stay?.checkInDate || '').trim(),
          checkOutDate: String(stay?.checkOutDate || '').trim(),
          nights: Number(stay?.nights || 0),
          state: stay?.state,
          ...(stay?.reason ? { reason: String(stay.reason) } : {}),
          ...(stay?.totalPrice != null ? { totalPrice: Number(stay.totalPrice) } : {}),
        }))
      : [];

    return {
      groupType: Number(source.groupType || 0),
      label: String(source.label || '').trim(),
      totalAmount: source.totalAmount == null ? null : Number(source.totalAmount),
      ...(source.partialTotal != null ? { partialTotal: Number(source.partialTotal) } : {}),
      ...(source.targetAmount != null ? { targetAmount: Number(source.targetAmount) } : {}),
      ...(source.complete != null ? { complete: Boolean(source.complete) } : {}),
      ...(source.diversityScore != null ? { diversityScore: Number(source.diversityScore) } : {}),
      ...(Array.isArray(source.repeatedAcrossGroupsHotelIds)
        ? { repeatedAcrossGroupsHotelIds: source.repeatedAcrossGroupsHotelIds.map(String) }
        : {}),
      ...(Array.isArray(source.sameOptionAcrossGroups)
        ? { sameOptionAcrossGroups: source.sameOptionAcrossGroups.map(String) }
        : {}),
      ...(Array.isArray(source.duplicateWithinPackageHotelIds)
        ? { duplicateWithinPackageHotelIds: source.duplicateWithinPackageHotelIds.map(String) }
        : {}),
      ...(Array.isArray(source.repeatedFromGroups)
        ? { repeatedFromGroups: source.repeatedFromGroups.map((id: any) => Number(id || 0)).filter((id: number) => id > 0) }
        : {}),
      stayResults,
    };
  }

  private async applyCompleteStayAvailability(rows: any[], routes: any[], noOfNights: number): Promise<any[]> {
    const searchableRoutes = resolveHotelRequiredRoutes(routes || [], noOfNights);
    const stayCityByRouteId = await this.resolveStayCityByRouteId(searchableRoutes);
    const normalizedDestination = (route: any): string =>
      stayCityByRouteId.get(Number(route?.itinerary_route_ID || 0)) || '';
    const routeDate = (route: any): string => this.toDateOnly(route?.itinerary_route_date);
    const routeId = (route: any): number => Number(route?.itinerary_route_ID || 0);
    type AvailabilityStayBlock = { routeIds: number[]; dates: string[]; previousNightDate?: string };
    const stayBlocks: AvailabilityStayBlock[] = [];

    for (const route of searchableRoutes) {
      const currentRouteId = routeId(route);
      const currentDate = routeDate(route);
      if (!currentRouteId || !currentDate) continue;
      const previousBlock = stayBlocks[stayBlocks.length - 1];
      const previousRouteId = previousBlock?.routeIds[previousBlock.routeIds.length - 1];
      const previousRoute = previousRouteId
        ? searchableRoutes.find((candidate: any) => routeId(candidate) === previousRouteId)
        : null;
      const previousDate = previousRoute ? routeDate(previousRoute) : '';
      const previousTime = previousDate ? new Date(`${previousDate}T00:00:00.000Z`).getTime() : NaN;
      const currentTime = new Date(`${currentDate}T00:00:00.000Z`).getTime();
      const currentParent = Number(route?.parentStayRouteId || route?.parent_stay_route_id || currentRouteId);
      const previousParent = Number(previousRoute?.parentStayRouteId || previousRoute?.parent_stay_route_id || previousRouteId || 0);
      const currentStayGroup = String(route?.stayGroupId || route?.stay_group_id || '').trim();
      const previousStayGroup = String(previousRoute?.stayGroupId || previousRoute?.stay_group_id || '').trim();
      const currentCheckIn = this.toDateOnly(route?.checkInDate || route?.hotelCheckInDate || route?.hotel_check_in_date);
      const currentCheckOut = this.toDateOnly(route?.checkOutDate || route?.hotelCheckOutDate || route?.hotel_check_out_date);
      const previousCheckIn = this.toDateOnly(previousRoute?.checkInDate || previousRoute?.hotelCheckInDate || previousRoute?.hotel_check_in_date);
      const previousCheckOut = this.toDateOnly(previousRoute?.checkOutDate || previousRoute?.hotelCheckOutDate || previousRoute?.hotel_check_out_date);
      const explicitlyLinked = Boolean(
        previousRoute && (
          (currentStayGroup && currentStayGroup === previousStayGroup) ||
          (currentParent > 0 && (currentParent === previousParent || currentParent === previousRouteId)) ||
          (currentCheckIn && currentCheckOut && currentCheckIn === previousCheckIn && currentCheckOut === previousCheckOut)
        ),
      );
      const continuous = Boolean(
        previousBlock && previousRoute &&
        sameHouseboatPreference(previousRoute, route) &&
        (explicitlyLinked || normalizedDestination(previousRoute) === normalizedDestination(route)) &&
        Number.isFinite(previousTime) && currentTime - previousTime === 24 * 60 * 60 * 1000,
      );
      if (continuous) {
        previousBlock.routeIds.push(currentRouteId);
        previousBlock.dates.push(currentDate);
      } else {
        const previousNightDate = this.toDateOnly(route.hotelCheckInDate);
        stayBlocks.push({
          routeIds: [currentRouteId],
          dates: [currentDate],
          ...(previousNightDate && hotelDatesBetween(previousNightDate, currentDate) === 1
            ? { previousNightDate } : {}),
        });
      }
    }

    const blockByRouteId = new Map<number, AvailabilityStayBlock>();
    stayBlocks.forEach((block) => block.routeIds.forEach((id) => blockByRouteId.set(id, block)));
    const normalizeIdentity = (value: unknown): string => String(value ?? '').trim().toLowerCase();
    const propertyIdentity = (row: any): string => {
      const provider = normalizeIdentity(row?.provider || row?.hotel_provider);
      const canonicalHotelId = Number(row?.canonicalHotelId || row?.canonical_hotel_id || row?.hotelId || 0);
      if (canonicalHotelId > 0) return `${provider}|canonical:${canonicalHotelId}`;
      const providerHotelCode = normalizeIdentity(row?.providerHotelCode || row?.provider_hotel_code || row?.hotelCode || row?.hotel_code);
      if (providerHotelCode) return `${provider}|supplier:${providerHotelCode}`;
      return `${provider}|name:${normalizeIdentity(row?.hotelName || row?.hotel_name)}`;
    };
    const optionIdentity = (row: any): string => {
      const roomType = normalizeIdentity(row?.roomTypeName || row?.roomType || row?.room_type || row?.roomTypeId || row?.room_type_id);
      const mealPlan = normalizeIdentity(row?.mealPlan || row?.mealPlanCode || row?.meal_plan);
      if (roomType || mealPlan) return `${propertyIdentity(row)}|room:${roomType}|meal:${mealPlan}`;
      return `${propertyIdentity(row)}|rate:${normalizeIdentity(row?.rateOptionId || row?.rate_option_id || row?.optionKey || row?.option_key || row?.bookingCode || row?.booking_code || row?.searchReference || row?.search_reference || row?.rateId || row?.rate_id)}`;
    };
    const rowRouteIds = (row: any): number[] => {
      const primaryRouteId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || row?.itinerary_route_id || 0);
      // Search results are one-night rows. Some providers copy the complete
      // logical-stay routeIds onto every row; treating those IDs as coverage
      // would make night 1 falsely cover night 2 when night 2 has no rate.
      // Coverage must therefore come from the row's actual route. Only use
      // routeIds as a fallback for legacy rows that have no primary route.
      if (primaryRouteId > 0) return [primaryRouteId];
      return Array.isArray(row?.routeIds)
        ? [...new Set<number>(row.routeIds
          .map((id: unknown): number => Number(id))
          .filter((id: number): boolean => id > 0))]
        : [];
    };
    const isAvailabilityEligible = (row: any): boolean => {
      const provider = normalizeIdentity(row?.provider || row?.hotel_provider);
      const availabilityStatus = String(row?.availabilityStatus || '').trim().toUpperCase();
      const approvalRequired = provider === 'offline' || availabilityStatus === 'OFFLINE_APPROVAL_REQUIRED' ||
        String(row?.bookingMode || '').trim().toUpperCase() === 'MANUAL_APPROVAL' || row?.requiresHotelApproval === true;
      if (row?.isSelectable === false) return false;
      if (!approvalRequired && row?.isBookable === false) return false;
      return row?.isPlaceholder !== true;
    };
    const isCoverageEligible = (row: any): boolean => {
      if (row.tboMultiBatchStay) return isFreshTboMultiBatchStay(row.tboMultiBatchStay);
      if (typeof row?.stayCoverageAvailable === 'boolean') {
        return row.stayCoverageAvailable && row?.isPlaceholder !== true;
      }
      return isAvailabilityEligible(row);
    };
    const propertyCoverage = new Map<string, Set<number>>();
    const optionCoverage = new Map<string, Set<number>>();
    for (const row of rows || []) {
      const routeIds = rowRouteIds(row);
      if (isCoverageEligible(row)) {
        const key = propertyIdentity(row);
        const covered = propertyCoverage.get(key) || new Set<number>();
        routeIds.forEach((id) => covered.add(id));
        propertyCoverage.set(key, covered);
      }
      const rateOptions = Array.isArray(row?.rateOptions) && row.rateOptions.length > 0 ? row.rateOptions : [row];
      for (const option of rateOptions) {
        const mergedOption = { ...row, ...option };
        if (!isCoverageEligible(mergedOption)) continue;
        const key = optionIdentity(mergedOption);
        const covered = optionCoverage.get(key) || new Set<number>();
        routeIds.forEach((id) => covered.add(id));
        optionCoverage.set(key, covered);
      }
    }
    const formatDate = (date: string): string => {
      const parsed = new Date(`${date}T00:00:00.000Z`);
      return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
    };
    const decorate = (row: any, coverage: Set<number>, block: AvailabilityStayBlock): any => {
      const isOffline = normalizeIdentity(row?.provider || row?.hotel_provider) === 'offline';
      let availableDates = block.dates.filter((_, index) => coverage.has(block.routeIds[index]));
      let unavailableDates = block.dates.filter((_, index) => !coverage.has(block.routeIds[index]));
      if (isOffline && block.previousNightDate) {
        const requiredDates = [block.previousNightDate, ...block.dates];
        const offers = row.rateOptions?.length ? row.rateOptions : [row];
        // The extra night has no route ID. Only the date-specific rates
        // from one catalogue offer can establish coverage for the full stay.
        const offerDates = offers.map((offer: any) => requiredDates.filter(date =>
          Array.isArray(offer.availableDates) && offer.availableDates.includes(date),
        )).sort((left: string[], right: string[]) => right.length - left.length);
        availableDates = offerDates[0] || [];
        unavailableDates = requiredDates.filter(date => !availableDates.includes(date));
      }
      const completeStayBookable = unavailableDates.length === 0;
      const availabilityMessage = completeStayBookable ? row?.availabilityMessage : isOffline
        ? `Not available on ${unavailableDates.join(', ')}. The continuous stay is unavailable because rates are missing for another linked night.`
        : [
          availableDates.length > 0 ? `Available on ${availableDates.map(formatDate).join(', ')}.` : null,
          unavailableDates.length > 0 ? `Not available on ${unavailableDates.map(formatDate).join(', ')}.` : null,
        ].filter(Boolean).join(' ');
      return {
        ...row,
        availableDates,
        unavailableDates,
        completeStayBookable,
        completeStayRouteIds: [...block.routeIds],
        ...(completeStayBookable ? {} : {
          isSelectable: false,
          availabilityStatus: 'NO_AVAILABILITY',
          availabilityState: 'UNAVAILABLE',
          selectionStatus: 'UNAVAILABLE',
        }),
        availabilityMessage,
      };
    };
    const decoratedRows = (rows || []).map((row: any) => {
      const block = rowRouteIds(row).map((id) => blockByRouteId.get(id)).find(Boolean);
      if (!block) return row;
      const decoratedRow = decorate(row, propertyCoverage.get(propertyIdentity(row)) || new Set<number>(), block);
      // The pane represents a hotel/property, while nested options represent
      // one concrete room/rate. A hotel-level selection is allowed to use a
      // different room on another night, so expose the property decision
      // separately instead of forcing the UI to infer it from a room option.
      const hotelStayAvailability = {
        hotelStayAvailableDates: decoratedRow.availableDates,
        hotelStayUnavailableDates: decoratedRow.unavailableDates,
        hotelStayCompleteStayBookable: decoratedRow.completeStayBookable,
        hotelStayCompleteStayRouteIds: decoratedRow.completeStayRouteIds,
        hotelStayAvailabilityMessage: decoratedRow.availabilityMessage,
        // `row` can carry a strict room/rate status from an earlier search
        // (for example NO_AVAILABILITY) even though the property has valid
        // rates on every requested night.  That status must not be reused for
        // the hotel-level card: the property coverage calculated above is the
        // authority for a HOTEL selection.
        hotelStayAvailabilityStatus: decoratedRow.completeStayBookable
          ? (normalizeIdentity(row?.provider) === 'offline'
            ? 'OFFLINE_APPROVAL_REQUIRED'
            : 'AVAILABLE')
          : decoratedRow.availabilityStatus,
        hotelStayIsSelectable: decoratedRow.completeStayBookable && decoratedRow.isSelectable !== false,
      };
      if (!Array.isArray(row?.rateOptions)) return decoratedRow;
      return {
        ...decoratedRow,
        ...hotelStayAvailability,
        rateOptions: row.rateOptions.map((option: any) => {
          const mergedOption = { ...row, ...option };
          return {
            ...decorate({ provider: row.provider, ...option }, optionCoverage.get(optionIdentity(mergedOption)) || new Set<number>(), block),
            ...hotelStayAvailability,
          };
        }),
      };
    });

    // A supplier response is route-oriented and can omit a property entirely
    // on one night.  The hotel pane is stay-oriented: a property that covers
    // only part of a continuous stay must still be visible on every linked
    // night, but it must be UNAVAILABLE on every pane because the stay cannot
    // be booked as one unit.  Create a route marker for an omitted night from
    // the property's existing row and apply the same stay-level decoration.
    const rowsByPropertyAndBlock = new Map<string, { block: AvailabilityStayBlock; rows: any[] }>();
    for (const row of decoratedRows) {
      const block = rowRouteIds(row).map((id) => blockByRouteId.get(id)).find(Boolean);
      if (!block) continue;
      const key = `${propertyIdentity(row)}|${block.routeIds.join(',')}`;
      const entry = rowsByPropertyAndBlock.get(key) || { block, rows: [] };
      entry.rows.push(row);
      rowsByPropertyAndBlock.set(key, entry);
    }
    const generatedMarkers: any[] = [];
    for (const { block, rows: propertyRows } of rowsByPropertyAndBlock.values()) {
      const coveredRouteIds = new Set<number>(propertyRows.flatMap((row: any) => rowRouteIds(row)));
      if (coveredRouteIds.size >= block.routeIds.length) continue;
      const representative = propertyRows[0];
      for (let index = 0; index < block.routeIds.length; index += 1) {
        const missingRouteId = block.routeIds[index];
        if (coveredRouteIds.has(missingRouteId)) continue;
        const marker = {
          ...representative,
          itineraryRouteId: missingRouteId,
          routeId: missingRouteId,
          itinerary_route_id: missingRouteId,
          routeIds: [missingRouteId],
          date: block.dates[index],
          itineraryRouteDate: block.dates[index],
          checkInDate: block.dates[index],
          day: representative.dayNumber ? `Day ${representative.dayNumber} | ${block.dates[index]}` : representative.day,
          isSelected: false,
          selectionId: undefined,
          selectionStatus: 'UNAVAILABLE',
          isSelectable: false,
          availabilityStatus: 'NO_AVAILABILITY',
          availabilityState: 'UNAVAILABLE',
          availabilityMessage: `Not available on ${formatDate(block.dates[index])}. The continuous stay is unavailable because rates are missing for another linked night.`,
        };
        const decoratedMarker = decorate(marker, propertyRows.reduce((set: Set<number>, row: any) => {
          rowRouteIds(row).forEach((id) => set.add(id));
          return set;
        }, new Set<number>()), block);
        generatedMarkers.push({
          ...decoratedMarker,
          isSelected: false,
          selectionId: undefined,
          selectionStatus: 'UNAVAILABLE',
          isSelectable: false,
          availabilityStatus: 'NO_AVAILABILITY',
          availabilityState: 'UNAVAILABLE',
          hotelStayAvailabilityStatus: 'NO_AVAILABILITY',
          hotelStayIsSelectable: false,
        });
      }
    }
    return [...decoratedRows, ...generatedMarkers];
  }

  private buildSharedHotelInventory(rows: any[], effectiveMarginPercentage: number): any[] {
    const groupNeutralRows = (rows || []).map((row: any) => {
      const {
        selection: _selection,
        selectionId: _selectionId,
        selectionOrigin: _selectionOrigin,
        selectionStatus: _selectionStatus,
        isSelected: _isSelected,
        ...inventoryRow
      } = this.toClientHotelRow(projectHotelPayablePricing(row, effectiveMarginPercentage));

      return {
        ...inventoryRow,
        groupType: 0,
        isSelected: false,
        selectionId: 0,
        selectionStatus: 'AVAILABLE',
      };
    });

    const canonicalRows = this.coalesceInventoryRows(groupNeutralRows, false)
      .map((row: any) => ({
        ...row,
        rateOptions: this.canonicalizeRateOptions(row, row.rateOptions || []),
      }));
    // The shared inventory is the source for the hotel pane.  A property can
    // be present from both AxisRooms and the offline catalogue, but the pane
    // must expose one card per property/stay. Keep all concrete offers as
    // nested rateOptions and use the cheapest offer for the card summary;
    // AxisRooms wins a price tie over offline.
    const providerRank = (provider: unknown): number => {
      const normalized = String(provider || '').trim().toLowerCase();
      if (normalized === 'axisrooms') return 0;
      if (normalized === 'tbo') return 1;
      if (normalized === 'staah') return 2;
      if (normalized === 'offline') return 3;
      return 4;
    };
    const amountOf = (row: any): number => Number(
      row?.totalHotelCost ?? row?.totalStayPrice ?? row?.totalPrice ?? row?.totalAmount ?? row?.price ?? row?.pricePerNight ?? 0,
    );
    const propertyKey = (row: any): string => {
      const canonicalId = Number(row?.canonicalHotelId || row?.canonical_hotel_id || row?.hotelId || 0);
      const name = String(row?.hotelName || row?.hotel_name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
      const property = canonicalId > 0 ? `id:${canonicalId}` : `name:${name}`;
      return [
        Number(row?.itineraryRouteId || row?.routeId || 0),
        String(row?.date || row?.checkInDate || row?.itineraryRouteDate || '').slice(0, 10),
        property,
      ].join('|');
    };
    const grouped = new Map<string, any>();
    for (const row of canonicalRows) {
      const key = propertyKey(row);
      const existing = grouped.get(key);
      const offers = [
        ...(Array.isArray(row.rateOptions) && row.rateOptions.length > 0 ? row.rateOptions : [row]),
      ];
      if (!existing) {
        grouped.set(key, { ...row, rateOptions: offers });
        continue;
      }
      const existingAmount = amountOf(existing);
      const candidateAmount = amountOf(row);
      const candidateWins = candidateAmount < existingAmount || (
        candidateAmount === existingAmount &&
        providerRank(row.provider || row.hotel_provider) < providerRank(existing.provider || existing.hotel_provider)
      );
      const mergedOptions = this.canonicalizeRateOptions(existing, [
        ...(existing.rateOptions || []),
        ...offers,
      ]);
      grouped.set(key, {
        ...(candidateWins ? row : existing),
        rateOptions: mergedOptions,
      });
    }
    const oneCardPerProperty = Array.from(grouped.values()).map((row: any) => ({
      ...row,
      rateOptions: this.canonicalizeRateOptions(row, row.rateOptions || []),
    }));
    return decorateHotelCardPricing(
      // Shared inventory is deliberately group-neutral. The same physical
      // hotel/rate must appear once for a stay, not once per recommendation
      // group. Group identity belongs to the automatic selection state, not
      // to the common inventory shown in every pane.
      oneCardPerProperty,
      new Map(),
    );
  }

  private buildClientStaySummaryRows(rows: any[]): any[] {
    const byStay = new Map<string, any>();
    const stayKey = (row: any): string => {
      const groupType = Number(row?.groupType || row?.group_type || 0);
      const routeId = Number(row?.itineraryRouteId || row?.routeId || 0);
      const date = String(row?.date || row?.checkInDate || row?.itineraryRouteDate || '').slice(0, 10);
      // The compact response feeds all recommendation tabs. Group is part of
      // the identity; omitting it collapses Groups 2-4 into Group 1 before
      // the frontend can render their early-arrival Day 0 metadata.
      return `${groupType}|${routeId}|${date}`;
    };
    const rank = (row: any): number => {
      if (row?.isSelected === true || String(row?.selectionOrigin || '').trim()) return 0;
      if (row?.isPlaceholder === true) return 3;

      // The compact `hotels` response is also used for the itinerary header.
      // Live and offline rows can exist for the same stay, but offline must
      // not win merely because it was inserted first. Authoritative package
      // selections are ranked first; this provider rank only orders remaining
      // unselected display rows.
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      if (provider === 'offline') return 2;
      if (row?.isBookable !== false && row?.isSelectable !== false) return 1;
      return 2;
    };

    const rowsWithContinuousStayCoverage = (rows || []).flatMap((row: any) => {
      // Only a selected continuous-stay row should project into the compact
      // client table. Unselected rows remain route-scoped so a live supplier
      // option is not hidden by an offline availability candidate.
      if (row?.isSelected !== true || row?.completeStayBookable !== true ||
        !Array.isArray(row?.completeStayRouteIds) || row.completeStayRouteIds.length < 2) {
        return [row];
      }

      const anchorDate = this.toDateOnly(row?.date || row?.checkInDate || row?.itineraryRouteDate);
      const availableDates = Array.isArray(row?.availableDates)
        ? row.availableDates.map((value: unknown) => this.toDateOnly(value))
        : [];
      const routeIds = row.completeStayRouteIds
        .map((value: unknown) => Number(value))
        .filter((value: number) => Number.isFinite(value) && value > 0);

      return routeIds.map((routeId: number, index: number) => {
        const date = availableDates[index] || (
          anchorDate
            ? this.addDays(this.toDate(anchorDate), index).toISOString().slice(0, 10)
            : ''
        );
        return {
          ...row,
          itineraryRouteId: routeId,
          routeId,
          itinerary_route_id: routeId,
          itineraryRouteDate: date,
          itinerary_route_date: date,
          date,
          checkInDate: date,
          check_in_date: date,
          routeIds: [routeId],
        };
      });
    });

    for (const row of rowsWithContinuousStayCoverage) {
      const key = stayKey(row);
      if (!key || key === '0|0|') continue;
      const current = byStay.get(key);
      if (!current || rank(row) < rank(current)) byStay.set(key, row);
    }
    return Array.from(byStay.values());
  }

  private buildEmptySnapshotRow(plan: any, quoteId: string, searchRunId: string, checkedAt: Date): Record<string, unknown> {
    const checkIn = this.toDate(plan?.trip_start_date_and_time || checkedAt);
    return {
      quote_id: quoteId,
      plan_id: Number(plan?.itinerary_plan_ID || 0),
      route_id: 0,
      group_type: 0,
      hotel_code: EMPTY_AVAILABILITY_MARKER,
      provider: 'system',
      hotel_name: 'Availability marker',
      rating: 0,
      price: 0,
      room_type: null,
      meal_plan: null,
      search_reference: null,
      full_payload: JSON.stringify({
        availabilityMarker: EMPTY_AVAILABILITY_MARKER,
        searchRunId,
        availabilityMessage: 'Live hotel availability could not be loaded. Reopen the itinerary to retry automatically.',
      }),
      check_in_date: checkIn,
      check_out_date: this.addDays(checkIn, Number(plan?.no_of_nights || 1)),
      sort_rank: 0,
      synced_at: checkedAt,
      status: 1,
      deleted: 0,
      recommendation_algorithm_version: resolveHotelRecommendationAlgorithm(),
      recommendation_search_run_id: searchRunId,
      recommendation_generated_at: checkedAt,
    };
  }

  private dedupeRows(rows: any[]): any[] {
    const byIdentity = new Map<string, any>();
    const authoritativeFields = [
      'authoritativeRecommendation',
      'autoSelectionCandidate',
      'autoSelectionIdentity',
      'requestedCategory',
      'selectedCategory',
      'categoryFallbackApplied',
      'categoryFallbackReason',
      'autoSelectionFallbackFromGroup',
      'selectedRateOptionId',
      'selectedPriceSnapshot',
      'selectionOrigin',
    ];
    const rank = (row: any): number =>
      (row?.authoritativeRecommendation === true ? 8 : 0) +
      (row?.autoSelectionCandidate === true ? 4 : 0) +
      (row?.selectionOrigin === 'AUTO_SELECTED' ? 2 : 0);
    const identity = (row: any): string => {
      const canonical = Number(row?.canonicalHotelId || row?.canonical_hotel_id || 0);
      const property = canonical > 0
        ? `canonical:${canonical}`
        : [
            String(row?.provider || row?.hotel_provider || '').trim().toLowerCase(),
            String(row?.hotelCode || row?.hotel_code || row?.providerHotelCode || row?.provider_hotel_code || '').trim().toLowerCase(),
            String(row?.hotelName || row?.hotel_name || '').trim().toLowerCase(),
          ].join('|');
      const rate = String(
        row?.selectedRateOptionId || row?.selected_rate_option_id || row?.rateOptionId ||
        row?.rate_option_id || row?.rateId || row?.rate_id || row?.bookingCode ||
        row?.booking_code || row?.searchReference || row?.search_reference || this.optionKey(row),
      ).trim().toLowerCase();
      return [
        Number(row?.itineraryRouteId || row?.routeId || 0),
        Number(row?.groupType || 0),
        property,
        rate,
      ].join('|');
    };

    for (const row of rows) {
      const key = identity(row);
      const existing = byIdentity.get(key);
      if (!existing) {
        byIdentity.set(key, row);
        continue;
      }

      const preferred = rank(row) >= rank(existing) ? row : existing;
      const secondary = preferred === row ? existing : row;
      const merged = { ...secondary, ...preferred };
      const mergedRateOptions = [
        ...(Array.isArray(secondary?.rateOptions) ? secondary.rateOptions : []),
        ...(Array.isArray(preferred?.rateOptions) ? preferred.rateOptions : []),
      ];
      if (mergedRateOptions.length > 0) {
        const optionsByKey = new Map<string, any>();
        for (const option of mergedRateOptions) {
          optionsByKey.set(this.optionKey({ ...merged, ...option }), option);
        }
        merged.rateOptions = Array.from(optionsByKey.values());
      }
      // Preserve explicit authoritative fields even when the generic source
      // row was encountered later in the input array.
      for (const field of authoritativeFields) {
        if (preferred[field] !== undefined) merged[field] = preferred[field];
      }
      byIdentity.set(key, merged);
    }
    return Array.from(byIdentity.values());
  }

  /**
   * Some supplier rows carry the rate-plan identity only in a booking/rate
   * reference (for example CP_PLAN or MAP_PLAN) and leave mealPlan as '-'.
   * Normalize both the card row and nested rates before the UI filters them.
   */
  private normalizeRatePlanLabels(row: any): any {
    const rateOptions = Array.isArray(row?.rateOptions)
      ? row.rateOptions.map((option: any) => normalizeSupplierRateIdentity(option))
      : row?.rateOptions;
    return normalizeSupplierRateIdentity({
      ...row,
      ...(Array.isArray(rateOptions) ? { rateOptions } : {}),
    });
  }

  /**
   * The legacy cache has one uniqueness row per property/provider/stay, while
   * supplier search returns many room/rate rows for that property. Store one
   * canonical card row and retain every rate as nested `rateOptions`.
   */
  private coalesceInventoryRows(rows: any[], includeGroupType = true): any[] {
    const grouped = new Map<string, any>();
    for (const row of rows) {
      const key = [
        Number(row.itineraryRouteId || row.routeId || 0),
        ...(includeGroupType ? [Number(row.groupType || 0)] : []),
        String(row.provider || 'external').trim().toLowerCase(),
        String(row.hotelCode || row.hotelId || row.canonicalHotelId || '0'),
        String(row.hotelName || row.hotel_name || '').trim().toLowerCase(),
      ].join('|');
      const existing = grouped.get(key);
      const optionCandidates = Array.isArray(row.rateOptions) && row.rateOptions.length > 0
        ? row.rateOptions
        : [row];
      if (!existing) {
        grouped.set(key, {
          ...row,
          rateOptions: this.canonicalizeRateOptions(row, optionCandidates),
        });
        continue;
      }

      const options = this.canonicalizeRateOptions(existing, [
        ...(existing.rateOptions || []), ...optionCandidates,
      ]);
      const seenOptions = new Set<string>();
      existing.rateOptions = options.filter((option: any) => {
        const optionKey = this.optionKey({ ...existing, ...option });
        if (seenOptions.has(optionKey)) return false;
        seenOptions.add(optionKey);
        return true;
      });

      const currentPrice = Number(existing.totalHotelCost ?? existing.totalStayPrice ?? existing.price ?? 0);
      const candidatePrice = Number(row.totalHotelCost ?? row.totalStayPrice ?? row.price ?? 0);
      const currentProvider = String(existing.provider || '').toLowerCase();
      const candidateProvider = String(row.provider || '').toLowerCase();
      const shouldPromote = candidateProvider === 'offline' && row.offlineRouteNightApplied === true && existing.offlineRouteNightApplied !== true ||
        candidateProvider === 'axisrooms' && currentProvider !== 'axisrooms' ||
        candidateProvider !== 'offline' && currentProvider === 'offline' ||
        currentPrice <= 0 || candidatePrice > 0 && candidatePrice < currentPrice;
      if (shouldPromote) {
        grouped.set(key, { ...row, rateOptions: existing.rateOptions });
      }
    }
    return Array.from(grouped.values());
  }

  /**
   * Pagination is a hotel-card contract, not a supplier-rate-row contract.
   * Older snapshots can contain one row per room/rate for the same displayed
   * property, which made the API counter decrease while the UI kept showing
   * the same four cards. Coalesce by the identity used by the card renderer
   * and retain every room/meal/rate as nested options.
   */
  private coalesceHotelCardRows(rows: any[]): any[] {
    const grouped = new Map<string, any>();
    const normalizeName = (value: unknown): string => String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');

    for (const row of rows || []) {
      const routeId = Number(row?.itineraryRouteId || row?.routeId || 0);
      const groupType = Number(row?.groupType || row?.group_type || 0);
      const provider = String(row?.provider || 'external').trim().toLowerCase();
      const hotelName = String(row?.hotelName || row?.hotel_name || '').trim();
      const hotelIdentity = normalizeName(hotelName) || String(
        row?.hotelCode || row?.providerHotelCode || row?.hotelId || row?.canonicalHotelId || 'unknown',
      ).trim().toLowerCase();
      const key = [routeId, groupType, provider, hotelIdentity].join('|');
      const existing = grouped.get(key);
      const candidates = Array.isArray(row?.rateOptions) && row.rateOptions.length > 0
        ? row.rateOptions
        : [row];

      if (!existing) {
        grouped.set(key, {
          ...row,
          rateOptions: this.canonicalizeRateOptions(row, candidates),
        });
        continue;
      }

      existing.rateOptions = this.canonicalizeRateOptions(existing, [
        ...(Array.isArray(existing.rateOptions) ? existing.rateOptions : []),
        ...candidates,
      ]);
    }

    return Array.from(grouped.values());
  }

  private async getVsrHotelCardLimit(): Promise<number> {
    try {
      const settings = await (this.prisma as any).dvi_global_settings?.findFirst?.({
        where: { deleted: 0, status: 1 },
        orderBy: { global_settings_ID: 'asc' },
        select: { vsr_hotel_card_limit: true },
      });
      const configured = Number(settings?.vsr_hotel_card_limit);
      return Number.isInteger(configured) && configured > 0
        ? Math.min(configured, 500)
        : 50;
    } catch {
      // The default keeps older databases safe while the additive column is
      // being deployed or when a legacy snapshot is read.
      return 50;
    }
  }

  /**
   * Limit VSR by unique property card per route/group and apply the final
   * inventory ordering contract. Priority properties are admitted first,
   * then low-priority properties fill the remaining capacity. The completed
   * inventory contains providers that are appended in separate fetches, so
   * filtering alone cannot preserve the required live/VSR/offline buckets.
   */
  private async limitVsrHotelCards(rows: any[], limit: number): Promise<any[]> {
    if (!Array.isArray(rows) || rows.length === 0) return rows || [];

    const isVsr = (row: any): boolean => {
      const provider = String(row?.provider || '').trim().toLowerCase();
      const providerName = String(row?.providerDisplayName || '').trim().toLowerCase();
      const code = String(row?.providerHotelCode || row?.hotelCode || '').trim().toUpperCase();
      return (provider === 'tbo' || providerName === 'vsr') && !code.startsWith('AX_');
    };
    const normalize = (value: unknown): string => String(value || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
    const propertyKey = (row: any): string => {
      const name = normalize(row?.hotelName || row?.hotel_name);
      const code = normalize(row?.providerHotelCode || row?.hotelCode || row?.hotelId || row?.canonicalHotelId);
      return name || code || 'unknown';
    };
    const routeIdsOf = (row: any): number[] => Array.from(new Set<number>([
      row?.routeId,
      row?.itineraryRouteId,
      ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
    ].map((value: unknown) => Number(value)).filter((value: number) => value > 0)));
    const groupTypeOf = (row: any): number => Number(row?.groupType || row?.group_type || 0);

    // Legacy snapshots may not carry the priority flag. Recover it from the
    // master table once for the codes present in this response.
    const masterCodes = Array.from(new Set(
      rows
        .filter(isVsr)
        .map((row: any) => String(row?.providerHotelCode || row?.hotelCode || '').trim())
        .filter(Boolean),
    ));
    const priorityCodes = new Set<string>();
    if (masterCodes.length > 0) {
      try {
        const masters = await (this.prisma as any).tbo_hotel_master?.findMany?.({
          where: { tbo_hotel_code: { in: masterCodes } },
          select: { tbo_hotel_code: true, is_priority: true },
        }) || [];
        masters.forEach((master: any) => {
          if (Number(master?.is_priority) === 1) {
            priorityCodes.add(String(master.tbo_hotel_code).trim());
          }
        });
      } catch {
        // Rows with an explicit isPriority flag still remain usable.
      }
    }
    const isPriority = (row: any): boolean => Boolean(row?.isPriority) ||
      (Number(row?.is_priority) === 1) ||
      priorityCodes.has(String(row?.providerHotelCode || row?.hotelCode || '').trim());

    const scopeRows = new Map<string, any[]>();
    rows.forEach((row) => {
      if (!isVsr(row)) return;
      const routeIds = routeIdsOf(row);
      const scopes = routeIds.length > 0 ? routeIds : [0];
      const group = groupTypeOf(row);
      scopes.forEach((routeId) => {
        const key = `${group}-${routeId}`;
        const scoped = scopeRows.get(key) || [];
        scoped.push(row);
        scopeRows.set(key, scoped);
      });
    });

    const allowedByScope = new Map<string, Set<string>>();
    scopeRows.forEach((scopedRows, scopeKey) => {
      const unique = new Map<string, any>();
      scopedRows.forEach((row) => {
        if (!unique.has(propertyKey(row))) unique.set(propertyKey(row), row);
      });
      const priority = Array.from(unique.values()).filter(isPriority);
      const lowPriority = Array.from(unique.values()).filter((row) => !isPriority(row));
      const selected = priority.length >= limit
        ? priority.slice(0, limit)
        : [...priority, ...lowPriority.slice(0, Math.max(0, limit - priority.length))];
      allowedByScope.set(scopeKey, new Set(selected.map(propertyKey)));
    });

    const retained = rows.filter((row) => {
      if (!isVsr(row)) return true;
      const routeIds = routeIdsOf(row);
      const scopes = (routeIds.length > 0 ? routeIds : [0])
        .map((routeId) => `${groupTypeOf(row)}-${routeId}`);
      return scopes.some((scope) => allowedByScope.get(scope)?.has(propertyKey(row)));
    });

    const amountOf = (row: any): number => {
      const amount = Number(
        row?.totalHotelCost ??
        row?.totalStayPrice ??
        row?.totalPrice ??
        row?.totalAmount ??
        row?.price ??
        row?.pricePerNight,
      );
      return Number.isFinite(amount) ? amount : Number.MAX_SAFE_INTEGER;
    };
    const bucketOf = (row: any): number => {
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      if (provider === 'offline') return 2;
      if (isVsr(row)) return isPriority(row) ? 0 : 1;
      return 0;
    };
    const scopeKeyOf = (row: any): string => {
      const routeId = routeIdsOf(row)[0] || 0;
      // Shared inventory is group-neutral. A persisted page can therefore
      // contain group-zero rows alongside the requested recommendation group;
      // keeping groupType in this key would split one visible route into two
      // independently sorted blocks and allow live rows after offline rows.
      return String(routeId);
    };

    // Keep route/group blocks in their original order, but normalize each
    // block so live inventory is price-ordered before non-priority VSR and
    // offline inventory. The original index makes equal-price ordering stable.
    const scopedRows = new Map<string, Array<{ row: any; index: number }>>();
    retained.forEach((row, index) => {
      const scope = scopeKeyOf(row);
      const scoped = scopedRows.get(scope) || [];
      scoped.push({ row, index });
      scopedRows.set(scope, scoped);
    });

    return Array.from(scopedRows.values()).flatMap((scoped) => scoped
      .sort((left, right) =>
        bucketOf(left.row) - bucketOf(right.row) ||
        amountOf(left.row) - amountOf(right.row) ||
        left.index - right.index,
      )
      .map(({ row }) => row));
  }

  private decoratePropertySelection(row: any, selection: any, planId: number): any {
    const snapshot = parseHotelSelectionSnapshot(selection) as any;
    const selectionId = Number(selection?.itinerary_plan_hotel_details_ID || 0);
    const roomCount = Math.max(
      Number(snapshot?.totalRooms || snapshot?.total_no_of_rooms || selection?.total_no_of_rooms || 0),
      Number(row?.noOfRooms || row?.total_no_of_rooms || 0),
      1,
    );
    const selectedOption = this.selectedRateOption(selection, row);
    const persistedRateId = String(
      selection?.selected_rate_option_id || snapshot?.rateOptionId || '',
    ).trim();
    const currentRow = selectedOption ? { ...row, ...selectedOption } : row;
    // The property fallback is only an identity reconciliation. It must not
    // copy the persisted price from an older room/rate/provider onto the
    // current availability row. The current snapshot is authoritative for
    // price; persisted values are used only when the current row has none.
    const currentTotal = Number(
      currentRow?.totalPrice ??
      currentRow?.totalStayPrice ??
      currentRow?.totalHotelCost ??
      currentRow?.total_hotel_cost ??
      currentRow?.totalAmount ??
      currentRow?.price ??
      0,
    );
    const currentPerNight = Number(
      currentRow?.pricePerNight ??
      currentRow?.price_per_night ??
      currentRow?.perNightAmount ??
      currentRow?.price ??
      0,
    );
    const persistedTotal = Number(
      selection?.selected_total_price ||
      selection?.total_hotel_cost ||
      snapshot?.totalPrice ||
      0,
    );
    const snapshotHasSupplement = [
      snapshot?.extraBedAmount, snapshot?.childWithBedAmount, snapshot?.childWithoutBedAmount,
    ].some((value) => Number(value || 0) > 0);
    const snapshotTotal = Number(snapshot?.totalPrice ?? snapshot?.totalStayPrice ?? snapshot?.totalHotelCost ?? 0);
    const persistedPerNight = Number(
      selection?.selected_price_per_night ||
      snapshot?.pricePerNight ||
      0,
    );
    const hasPersistedSelection = Boolean(
      selection?.selected_rate_option_id ||
      selection?.selected_price_snapshot ||
      selection?.itinerary_plan_hotel_details_ID,
    );
    const selectedProvider = String(selection?.hotel_provider || snapshot?.provider || '').trim().toLowerCase();
    const currentProvider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
    const providerMatches = !selectedProvider || !currentProvider || selectedProvider === currentProvider;
    // Property fallback is used when the refreshed snapshot has the same
    // hotel/property but no exact room/rate identity. In that case the
    // persisted selection is still the financial source of truth. A stale
    // selection from another provider is rejected by hotelPropertyMatchesSelection
    // before this method is called, so this does not resurrect old TBO money
    // on a new offline/live row.
    let selectedTotal = snapshotHasSupplement && snapshotTotal > 0
      ? snapshotTotal
      : selectedOption && currentTotal > 0
      ? currentTotal
      : hasPersistedSelection && providerMatches && persistedTotal > 0
      ? persistedTotal
      : currentTotal > 0
        ? currentTotal
        : persistedTotal;
    let selectedPerNight = snapshotHasSupplement && snapshotTotal > 0
      ? snapshotTotal
      : selectedOption && currentPerNight > 0
      ? currentPerNight
      : hasPersistedSelection && providerMatches && persistedPerNight > 0
      ? persistedPerNight
      : currentPerNight > 0
        ? currentPerNight
        : persistedPerNight;
    const persistedBaseTotal = Number(
      snapshot?.baseTotalPrice ??
      snapshot?.base_total_price ??
      selection?.total_room_cost ??
      0,
    );
    const selectedBasePerNight = Number(
      snapshot?.basePricePerNight ??
      snapshot?.base_price_per_night ??
      selectedOption?.basePricePerNight ??
      selectedOption?.base_price_per_night ??
      selectedOption?.baseHotelCost ??
      currentRow?.basePricePerNight ??
      currentRow?.baseHotelCost ??
      (persistedBaseTotal > 0 ? persistedBaseTotal / roomCount : 0),
    );
    const explicitMarginPercentage = Number(
      snapshot?.hotelMarginPercentage ||
      selection?.hotel_margin_percentage ||
      selectedOption?.hotelMarginPercentage ||
      currentRow?.hotelMarginPercentage ||
      0,
    );
    const inferredMarginAmount = persistedBaseTotal > 0 && selectedTotal > persistedBaseTotal
      ? this.money(selectedTotal - persistedBaseTotal)
      : 0;
    const selectedMarginPercentage = explicitMarginPercentage > 0
      ? explicitMarginPercentage
      : persistedBaseTotal > 0 && inferredMarginAmount > 0
        ? Number(((inferredMarginAmount / persistedBaseTotal) * 100).toFixed(2))
        : 0;
    let selectedMarginAmount = Number(
      snapshot?.hotelMarginTotalAmount ||
      snapshot?.hotelMarginAmount ||
      selection?.hotel_margin_rate ||
      currentRow?.hotelMarginAmount ||
      inferredMarginAmount ||
      0,
    );
    const normalizedComponentPricing = this.normalizeSelectedComponentPricing(
      selection,
      currentRow,
      snapshot,
      persistedBaseTotal,
      selectedMarginPercentage,
    );
    if (normalizedComponentPricing) {
      selectedTotal = normalizedComponentPricing.totalPrice;
      selectedPerNight = normalizedComponentPricing.totalPrice;
      selectedMarginAmount = normalizedComponentPricing.hotelMarginAmount;
    }
    const display = hotelDisplaySnapshot({
      ...currentRow,
      ...(normalizedComponentPricing || {}),
      totalPrice: selectedTotal,
      pricePerNight: selectedPerNight,
    });
    // Persisted user selections are authoritative after a refresh. Supplier
    // rows can still contain the original/default CP label even when the
    // saved selection is MAP/AP.
    const roomType = String(
      currentRow?.roomTypeName ||
      currentRow?.roomType ||
      snapshot?.roomType ||
      snapshot?.roomTypeName ||
      snapshot?.room_type_title ||
      selection?.room_type ||
      '',
    ).trim();
    const mealPlan = currentRow?.mealPlan || currentRow?.mealPlanCode || snapshot?.mealPlan || selection?.meal_plan || null;

    return {
      ...currentRow,
      hotelName: display.hotelName || currentRow.hotelName,
      category: display.category || currentRow.category,
      hotelCode: display.hotelCode || currentRow.hotelCode,
      roomType: roomType || currentRow.roomType,
      mealPlan,
      totalPrice: selectedTotal || currentRow.totalPrice,
      totalHotelCost: selectedTotal || currentRow.totalHotelCost,
      totalStayPrice: selectedTotal || currentRow.totalStayPrice,
      pricePerNight: selectedPerNight || currentRow.pricePerNight,
      ...(normalizedComponentPricing || {}),
      ...(selectedBasePerNight > 0 ? {
        basePricePerNight: selectedBasePerNight,
        baseHotelCost: this.money(selectedBasePerNight * roomCount),
      } : {}),
      ...(selectedMarginPercentage >= 0 ? {
        hotelMarginPercentage: selectedMarginPercentage,
        hotelMarginAmount: selectedMarginAmount,
      } : {}),
      noOfRooms: roomCount,
      total_no_of_rooms: roomCount,
      roomSelections: Array.isArray(selection.roomSelections) ? selection.roomSelections : undefined,
      isSelected: true,
      isSelectable: true,
      selectionOrigin: selectionOriginFromRow(selection),
      selectionId,
      itineraryPlanHotelDetailsId: selectionId,
      selectionStatus: 'AVAILABLE',
      selectedRateOptionId: selectedOption?.rateOptionId || selectedOption?.optionKey ||
        selectedOption?.searchReference || selectedOption?.bookingCode ||
        selection.selected_rate_option_id || snapshot.rateOptionId || null,
      selectedPricePerNight: selectedPerNight,
      selectedTotalPrice: selectedTotal,
      selectedCurrency: currentRow.currency || selection.selected_currency || snapshot.currency || 'INR',
      selectedPriceSnapshot: JSON.stringify({
        ...(snapshot || {}),
        ...display,
        ...(normalizedComponentPricing || {}),
        // The public selected price is the complete payable amount for this
        // itinerary day. Do not allow a legacy per-room snapshot field to
        // overwrite it during response decoration.
        pricePerNight: selectedPerNight || display.pricePerNight,
        totalPrice: selectedTotal || display.totalPrice,
        ...(selectedBasePerNight > 0 ? {
          basePricePerNight: selectedBasePerNight,
          baseTotalPrice: this.money(selectedBasePerNight * roomCount),
          roomCostTaxAmount: Number(snapshot?.roomCostTaxAmount ?? 0),
          hotelMarginPercentage: selectedMarginPercentage,
          hotelMarginAmount: selectedMarginAmount,
        } : {}),
        selectionOrigin: selectionOriginFromRow(selection),
        selectionId,
      }),
      selection: {
        ...display,
        hotelName: display.hotelName || currentRow.hotelName,
        roomType: roomType || display.roomType,
        mealPlan,
        totalPrice: selectedTotal || display.totalPrice,
        pricePerNight: selectedPerNight || display.pricePerNight,
        totalRooms: roomCount,
        roomSelections: Array.isArray(selection.roomSelections) ? selection.roomSelections : undefined,
        status: 'AVAILABLE',
        selectionOrigin: selectionOriginFromRow(selection),
        selectionId,
      },
      optionKey: currentRow.optionKey || this.optionKey(currentRow),
    };
  }

  private earlyArrivalDisplayFields(selection: any): Record<string, unknown> {
    const earlyCheckIn = Number(selection?.early_checkin ?? 0) === 1 || selection?.earlyCheckIn === true;
    if (!earlyCheckIn) return {};

    const hotelCheckInDate = selection?.hotel_check_in_date ?? selection?.hotelCheckInDate ?? null;
    const hotelCheckOutDate = selection?.hotel_check_out_date ?? selection?.hotelCheckOutDate ?? null;
    const actualGuestArrivalAt = selection?.actual_guest_arrival_at ?? selection?.actualGuestArrivalAt ?? null;
    const earlyCheckInExtraPaymentApplicable =
      Number(selection?.early_checkin_extra_payment_applicable ?? 0) === 1 ||
      selection?.earlyCheckInExtraPaymentApplicable === true;
    const earlyCheckInPaymentStatus =
      selection?.early_checkin_payment_status ?? selection?.earlyCheckInPaymentStatus ?? null;
    const earlyCheckInNote = selection?.early_checkin_note ?? selection?.hotelierEarlyCheckInNote ?? null;

    return {
      earlyCheckIn: true,
      earlyCheckInExtraPaymentApplicable,
      earlyCheckInPaymentStatus,
      hotelCheckInDate,
      hotel_check_in_date: hotelCheckInDate,
      hotelCheckOutDate,
      hotel_check_out_date: hotelCheckOutDate,
      actualGuestArrivalAt,
      earlyCheckInNote,
      hotelierEarlyCheckInNote: earlyCheckInNote,
      previousDayBillingSynthetic: false,
    };
  }

  private decorateSelection(row: any, selectedByRouteGroup: Map<string, any>, planId: number): any {
      const selection = selectedByRouteGroup.get(hotelSelectionKeyFromRow(planId, row));
    // Availability rows may carry selection flags from an older snapshot.
    // Selection state must come only from the current plan selection rows;
    // otherwise a stale response row can remain selected alongside the user's
    // current hotel after a reload.
    const normalized = {
      ...row,
      // Early-arrival billing belongs to the persisted route selection, not
      // to the supplier rate identity. Apply it before room/rate matching so
      // a stale or changed room option cannot hide Day 0 in one recommendation
      // group while another group still shows it.
      ...this.earlyArrivalDisplayFields(selection),
      optionKey: row.optionKey || this.optionKey(row),
      isSelected: false,
      // These fields belong to the previous persisted selection, not to the
      // current availability option. Leaving them on the normalized parent
      // makes hotelStayTotal() prefer stale money over a fresh nested rate.
      selectedRateOptionId: undefined,
      selected_rate_option_id: undefined,
      selectedPricePerNight: undefined,
      selected_price_per_night: undefined,
      selectedTotalPrice: undefined,
      selected_total_price: undefined,
      selectedPriceSnapshot: undefined,
      selected_price_snapshot: undefined,
      selectionOrigin: undefined,
      selectionId: undefined,
      itineraryPlanHotelDetailsId: undefined,
      selectionStatus: undefined,
      selection: undefined,
    };
      if (!selection) return normalized;
      if (this.rowMatchesRoomCategorySelection(selection, normalized)) {
        const snapshot = parseHotelSelectionSnapshot(selection) as any;
        const roomCount = Math.max(Number(snapshot?.totalRooms || selection?.total_no_of_rooms || 0), Number(normalized.noOfRooms || 0), 1);
        const persistedTotal = Number(
          selection?.selected_total_price ??
          selection?.total_hotel_cost ??
          snapshot?.totalPrice ??
          0,
        );
        const persistedPerNight = Number(
          selection?.selected_price_per_night ??
          snapshot?.pricePerNight ??
          0,
        );
        const currentOption = this.selectedRateOption(selection, normalized) ||
          this.currentRoomCategoryOption(selection, normalized);
        const currentRateRow = currentOption ? { ...normalized, ...currentOption } : normalized;
        const currentTotal = hotelStayTotal(currentRateRow, 1);
        const currentPerNight = Number(
          currentRateRow?.pricePerNight ??
          currentRateRow?.price_per_night ??
          currentRateRow?.perNightAmount ??
          0,
        );
        const snapshotTotal = Number(snapshot?.totalPrice ?? snapshot?.totalStayPrice ?? snapshot?.totalHotelCost ?? 0);
        const snapshotPerNight = Number(snapshot?.pricePerNight ?? snapshot?.selectedPricePerNight ?? 0);
        const selectedRoomBreakdown = Array.isArray(snapshot?.roomTypeBreakdown)
          ? snapshot.roomTypeBreakdown.filter((item: any) => item && typeof item === 'object')
          : [];
        const breakdownSum = (key: string): number => selectedRoomBreakdown.reduce(
          (total: number, item: any) => total + Number(item?.[key] || 0),
          0,
        );
        const breakdownBaseTotal = selectedRoomBreakdown.length > 0
          ? this.money(
              breakdownSum('roomCost') +
              breakdownSum('extraBedCost') +
              breakdownSum('childWithBedCost') +
              breakdownSum('childWithoutBedCost'),
            )
          : 0;
        const snapshotHasSupplement = [
          snapshot?.extraBedAmount, snapshot?.childWithBedAmount, snapshot?.childWithoutBedAmount,
        ].some((value) => Number(value || 0) > 0);
        // The room editor identifies a room category, not an old supplier
        // quote. A fresh matching rate is authoritative; the persisted amount
        // is only a fallback for legacy snapshots without current pricing.
        const breakdownMarginPercentage = Number(snapshot?.hotelMarginPercentage ?? selection?.hotel_margin_percentage ?? 0);
        const breakdownMarginAmount = selectedRoomBreakdown.length > 0
          ? this.money(breakdownBaseTotal * breakdownMarginPercentage / 100)
          : 0;
        const breakdownPayableTotal = selectedRoomBreakdown.length > 0
          ? this.money(breakdownBaseTotal + breakdownMarginAmount)
          : 0;
        let selectedTotal = breakdownPayableTotal > 0
          ? breakdownPayableTotal
          : snapshotHasSupplement && snapshotTotal > 0
          ? snapshotTotal : currentTotal > 0 ? currentTotal : persistedTotal;
        let selectedPerNight = selectedRoomBreakdown.length > 0 && breakdownPayableTotal > 0
          ? breakdownPayableTotal
          : snapshotHasSupplement && snapshotPerNight > 0
            ? snapshotPerNight
            : currentPerNight > 0 ? currentPerNight : persistedPerNight;
        const persistedBaseTotal = Number(
          snapshot?.baseTotalPrice ?? snapshot?.base_total_price ??
          selection?.total_room_cost ?? 0,
        );
        const rawSelectedBasePerNight = Number(
          currentRateRow?.basePricePerNight ?? currentRateRow?.base_price_per_night ??
          currentRateRow?.baseHotelCost ??
          (persistedBaseTotal > 0 ? persistedBaseTotal / roomCount : 0),
        );
        const selectedProvider = String(
          currentRateRow?.provider || currentRateRow?.hotel_provider || snapshot?.provider || selection?.hotel_provider || '',
        ).trim().toLowerCase();
        const basePerNightIsOccupancyTotal = roomCount > 1 &&
          persistedBaseTotal > 0 &&
          Math.abs(rawSelectedBasePerNight - persistedBaseTotal) < 0.01;
        const selectedBasePerNight = (selectedProvider === 'offline' || basePerNightIsOccupancyTotal) && persistedBaseTotal > 0
          ? this.money(persistedBaseTotal / roomCount)
          : rawSelectedBasePerNight;
        // Fresh inventory can legitimately carry 0 while the persisted
        // selection stores the hotel-specific margin. Zero is not an
        // authoritative override in that merge.
        const explicitMarginPercentage = Number(
          currentRateRow?.hotelMarginPercentage ||
          selection?.hotel_margin_percentage ||
          snapshot?.hotelMarginPercentage ||
          0,
        );
        const inferredMarginAmount = persistedBaseTotal > 0 && selectedTotal > persistedBaseTotal
          ? this.money(selectedTotal - persistedBaseTotal)
          : 0;
        const selectedMarginPercentage = explicitMarginPercentage > 0
          ? explicitMarginPercentage
          : persistedBaseTotal > 0 && inferredMarginAmount > 0
            ? Number(((inferredMarginAmount / persistedBaseTotal) * 100).toFixed(2))
            : 0;
        let selectedMarginAmount = selectedRoomBreakdown.length > 0
          ? breakdownMarginAmount
          : Number(
          snapshot?.hotelMarginTotalAmount ||
          snapshot?.hotelMarginAmount ||
          selection?.hotel_margin_rate ||
          currentRateRow?.hotelMarginAmount ||
          inferredMarginAmount ||
          0,
        );
        const normalizedComponentPricing = this.normalizeSelectedComponentPricing(
          selection,
          currentRateRow,
          snapshot,
          persistedBaseTotal,
          selectedMarginPercentage,
        );
        if (normalizedComponentPricing) {
          selectedTotal = normalizedComponentPricing.totalPrice;
          selectedPerNight = normalizedComponentPricing.totalPrice;
          selectedMarginAmount = normalizedComponentPricing.hotelMarginAmount;
        }
        const selectedRateOptionId = currentRateRow.rateOptionId || currentRateRow.optionKey ||
          currentRateRow.searchReference || currentRateRow.bookingCode ||
          selection?.selected_rate_option_id || snapshot?.rateOptionId || null;
        const selectedOptionKey = this.selectedRateOptionKey(currentRateRow, selectedRateOptionId);
        const selectedSnapshot = {
          ...(snapshot || {}),
          ...hotelDisplaySnapshot({
            ...currentRateRow,
            ...(normalizedComponentPricing || {}),
            optionKey: selectedOptionKey,
            rateOptionId: selectedRateOptionId,
            totalPrice: selectedTotal,
            pricePerNight: selectedPerNight,
          }),
          ...(normalizedComponentPricing || {}),
          ...(selectedBasePerNight > 0 ? {
            basePricePerNight: selectedBasePerNight,
            baseTotalPrice: this.money(selectedBasePerNight * roomCount),
          } : {}),
          hotelMarginPercentage: selectedMarginPercentage,
          hotelMarginAmount: selectedMarginAmount,
        };
        return {
          ...normalized,
          ...(currentOption || {}),
          ...this.earlyArrivalDisplayFields(selection),
          isSelected: true,
          selectionOrigin: 'USER_SELECTED',
          selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
          itineraryPlanHotelDetailsId: Number(selection.itinerary_plan_hotel_details_ID || 0),
          noOfRooms: roomCount,
          total_no_of_rooms: roomCount,
          roomSelections: Array.isArray(selection.roomSelections) ? selection.roomSelections : undefined,
          ...(selectedTotal > 0
            ? {
                selectedTotalPrice: selectedTotal,
                selected_total_price: selectedTotal,
                totalPrice: selectedTotal,
                totalHotelCost: selectedTotal,
                totalStayPrice: selectedTotal,
                totalAmount: selectedTotal,
                price: selectedPerNight,
              }
            : {}),
          ...(normalizedComponentPricing || {}),
          ...(selectedBasePerNight > 0 ? {
            basePricePerNight: selectedBasePerNight,
            baseTotalPrice: this.money(persistedBaseTotal > 0 ? persistedBaseTotal : selectedBasePerNight * roomCount),
            baseHotelCost: this.money(selectedBasePerNight * roomCount),
          } : {}),
          hotelMarginPercentage: selectedMarginPercentage,
          hotelMarginAmount: selectedMarginAmount,
          ...(selectedPerNight > 0
            ? {
                selectedPricePerNight: selectedPerNight,
                selected_price_per_night: selectedPerNight,
                pricePerNight: selectedPerNight,
              }
            : {}),
          selectedRateOptionId,
          roomType: currentRateRow.roomTypeName || currentRateRow.roomType || normalized.roomType,
          mealPlan: currentRateRow.mealPlan || currentRateRow.mealPlanCode || normalized.mealPlan,
          roomId: currentRateRow.roomId || currentRateRow.room_id || normalized.roomId,
          rateId: currentRateRow.rateId || currentRateRow.rate_id || normalized.rateId,
          rateOptionId: selectedRateOptionId,
          optionKey: selectedOptionKey,
          selectedPriceSnapshot: JSON.stringify(selectedSnapshot),
          selectionStatus: 'AVAILABLE',
          selection: {
            ...hotelDisplaySnapshot({
              ...normalized,
              ...currentRateRow,
              ...(normalizedComponentPricing || {}),
              ...this.earlyArrivalDisplayFields(selection),
              optionKey: selectedOptionKey,
              rateOptionId: selectedRateOptionId,
              ...(selectedTotal > 0 ? { totalPrice: selectedTotal } : {}),
              ...(selectedPerNight > 0 ? { pricePerNight: selectedPerNight } : {}),
            }),
            status: 'AVAILABLE',
            selectionOrigin: 'USER_SELECTED',
            selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
            totalRooms: roomCount,
            roomSelections: Array.isArray(selection.roomSelections) ? selection.roomSelections : undefined,
          },
        };
      }
    const nestedOption = Array.isArray(normalized.rateOptions)
      ? normalized.rateOptions.find((option: any) => optionMatchesSelection(selection, { ...normalized, ...option }))
      : null;
    const matched = Boolean(nestedOption) || optionMatchesSelection(selection, normalized);
    if (!matched) return normalized;
    const selectionOrigin = selectionOriginFromRow(selection);
    const persistedTotal = Number(
      selection?.selected_total_price ??
      selection?.total_hotel_cost ??
      parseHotelSelectionSnapshot(selection)?.totalPrice ??
      0,
    );
    const persistedPerNight = Number(
      selection?.selected_price_per_night ??
      parseHotelSelectionSnapshot(selection)?.pricePerNight ??
      0,
    );
    const currentRateRow = nestedOption ? { ...normalized, ...nestedOption } : normalized;
    const currentTotal = hotelStayTotal(currentRateRow, 1);
    const currentPerNight = Number(
      currentRateRow?.pricePerNight ??
      currentRateRow?.price_per_night ??
      currentRateRow?.perNightAmount ??
      currentRateRow?.price ??
      0,
    );
    // The matched option is from the current availability snapshot. Its
    // amount is authoritative after reset/automatic validation; persisted money
    // is only a fallback for legacy rows where the supplier returned no price.
    // Once the persisted rate-option ID matches the current row, the saved
    // selection snapshot is authoritative when there is no matching nested
    // option. The parent row may still be the cheapest/default occupancy rate
    // (for example ₹3,200) while the selected option is ₹5,040.
    // A saved user selection contains the authoritative payable amount. The
    // nested availability option may be the raw supplier/base amount (for
    // example ₹4,200) while the selection stores the same option after the
    // configured margin (₹5,040). Never let that raw parent/nested amount
    // downgrade a persisted selected rate on reload.
    const hasPersistedUserPrice = selectionOriginFromRow(selection) === 'USER_SELECTED' &&
      persistedTotal > 0 && persistedPerNight > 0;
    let selectedTotal = hasPersistedUserPrice
      ? persistedTotal
      : nestedOption
        ? (currentTotal > 0 ? currentTotal : persistedTotal)
        : (persistedTotal > 0 ? persistedTotal : currentTotal);
    let selectedPerNight = hasPersistedUserPrice
      ? persistedPerNight
      : nestedOption
        ? (currentPerNight > 0 ? currentPerNight : persistedPerNight)
        : (persistedPerNight > 0 ? persistedPerNight : currentPerNight);
    const selectedSnapshot = parseHotelSelectionSnapshot(selection);
    const selectedFinancialSnapshot = selectedSnapshot as any;
    const selectedBaseTotal = Number(
      selectedFinancialSnapshot?.baseTotalPrice ??
      selectedFinancialSnapshot?.base_total_price ??
      selection?.total_room_cost ??
      0,
    );
    const selectedRoomCount = Math.max(
      Number(selectedFinancialSnapshot?.totalRooms || selection?.total_no_of_rooms || normalized?.noOfRooms || 0),
      1,
    );
    const rawSelectedBasePerNight = Number(
      selectedFinancialSnapshot?.basePricePerNight ??
      selectedFinancialSnapshot?.base_price_per_night ??
      (selectedBaseTotal > 0 ? selectedBaseTotal / selectedRoomCount : 0),
    );
    const selectedProvider = String(
      currentRateRow?.provider || currentRateRow?.hotel_provider || selection?.hotel_provider || selectedFinancialSnapshot?.provider || '',
    ).trim().toLowerCase();
    const basePerNightIsOccupancyTotal = selectedRoomCount > 1 &&
      selectedBaseTotal > 0 &&
      Math.abs(rawSelectedBasePerNight - selectedBaseTotal) < 0.01;
    const selectedBasePerNight = (selectedProvider === 'offline' || basePerNightIsOccupancyTotal) && selectedBaseTotal > 0
      ? this.money(selectedBaseTotal / selectedRoomCount)
      : rawSelectedBasePerNight;
    const explicitSelectedMarginPercentage = Number(
      selectedFinancialSnapshot?.hotelMarginPercentage || selection?.hotel_margin_percentage || 0,
    );
    const inferredSelectedMarginAmount = selectedBaseTotal > 0 && selectedTotal > selectedBaseTotal
      ? this.money(selectedTotal - selectedBaseTotal)
      : 0;
    const selectedMarginPercentage = explicitSelectedMarginPercentage > 0
      ? explicitSelectedMarginPercentage
      : selectedBaseTotal > 0 && inferredSelectedMarginAmount > 0
        ? Number(((inferredSelectedMarginAmount / selectedBaseTotal) * 100).toFixed(2))
        : 0;
    let selectedMarginAmount = Number(
      selectedFinancialSnapshot?.hotelMarginTotalAmount ||
      selectedFinancialSnapshot?.hotelMarginAmount ||
      selection?.hotel_margin_rate ||
      inferredSelectedMarginAmount ||
      0,
    );
    const normalizedComponentPricing = this.normalizeSelectedComponentPricing(
      selection,
      currentRateRow,
      selectedFinancialSnapshot,
      selectedBaseTotal,
      selectedMarginPercentage,
    );
    if (normalizedComponentPricing) {
      selectedTotal = normalizedComponentPricing.totalPrice;
      selectedPerNight = normalizedComponentPricing.totalPrice;
      selectedMarginAmount = normalizedComponentPricing.hotelMarginAmount;
    }
    const selectedRateOptionId = String(
      selection?.selected_rate_option_id ||
      selectedSnapshot?.rateOptionId ||
      currentRateRow?.rateOptionId ||
      currentRateRow?.optionKey ||
      currentRateRow?.searchReference ||
      currentRateRow?.bookingCode ||
      '',
    ).trim() || null;
    const selectedOptionKey = this.selectedRateOptionKey(currentRateRow, selectedRateOptionId);
    const effectiveSelectionDisplay = hotelDisplaySnapshot({
        ...currentRateRow,
        ...(normalizedComponentPricing || {}),
        requestedCategory: currentRateRow?.requestedCategory ?? selection?.requestedCategory ?? (selectedSnapshot as any)?.requestedCategory,
        selectedCategory: currentRateRow?.selectedCategory ?? selection?.selectedCategory ?? (selectedSnapshot as any)?.selectedCategory,
        categoryFallbackApplied: currentRateRow?.categoryFallbackApplied ?? selection?.categoryFallbackApplied ?? (selectedSnapshot as any)?.categoryFallbackApplied,
        categoryFallbackReason: currentRateRow?.categoryFallbackReason ?? selection?.categoryFallbackReason ?? (selectedSnapshot as any)?.categoryFallbackReason,
        optionKey: selectedOptionKey,
        rateOptionId: selectedRateOptionId,
        totalPrice: selectedTotal,
        pricePerNight: selectedPerNight,
      });
    const freshSelectedSnapshot = {
      ...effectiveSelectionDisplay,
      ...(normalizedComponentPricing || {}),
      selectionOrigin,
      selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
        rateOptionId: selectedRateOptionId,
      ...(selectedBasePerNight > 0 ? { basePricePerNight: selectedBasePerNight } : {}),
      ...(selectedBaseTotal > 0 ? { baseTotalPrice: selectedBaseTotal } : {}),
      ...(selectedMarginPercentage > 0 ? { hotelMarginPercentage: selectedMarginPercentage } : {}),
      ...(selectedMarginAmount > 0 ? {
        hotelMarginAmount: selectedMarginAmount,
        hotelMarginTotalAmount: selectedMarginAmount,
      } : {}),
    };
    return {
      ...normalized,
      ...(nestedOption || {}),
      ...(normalizedComponentPricing || {}),
      ...this.earlyArrivalDisplayFields(selection),
      rateOptions: normalized.rateOptions,
      ...(selectedTotal > 0
        ? {
            totalPrice: selectedTotal,
            totalHotelCost: selectedTotal,
            totalStayPrice: selectedTotal,
          }
        : {}),
      ...(selectedPerNight > 0 ? { pricePerNight: selectedPerNight } : {}),
      ...(selectedPerNight > 0 ? { price: selectedPerNight } : {}),
      ...(selectedTotal > 0 ? { totalAmount: selectedTotal, netAmount: selectedTotal } : {}),
      ...(selectedBasePerNight > 0 ? {
        basePricePerNight: selectedBasePerNight,
        baseTotalPrice: selectedBaseTotal > 0
          ? this.money(selectedBaseTotal)
          : this.money(selectedBasePerNight * selectedRoomCount),
        baseHotelCost: selectedBaseTotal > 0 ? selectedBaseTotal : selectedBasePerNight,
      } : {}),
      ...(selectedMarginPercentage > 0 ? { hotelMarginPercentage: selectedMarginPercentage } : {}),
      ...(selectedMarginAmount > 0 ? { hotelMarginAmount: selectedMarginAmount } : {}),
      isSelected: true,
      selectionOrigin,
      selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
      itineraryPlanHotelDetailsId: Number(selection.itinerary_plan_hotel_details_ID || 0),
      // The persisted selection identity wins over the parent inventory row. The
      // parent may represent another room/meal option in rateOptions.
      selectedRateOptionId,
      optionKey: selectedOptionKey,
      roomType: currentRateRow.roomTypeName || currentRateRow.roomType || normalized.roomType,
      mealPlan: currentRateRow.mealPlan || currentRateRow.mealPlanCode || normalized.mealPlan,
      roomId: currentRateRow.roomId || currentRateRow.room_id || normalized.roomId,
      rateId: currentRateRow.rateId || currentRateRow.rate_id || normalized.rateId,
      rateOptionId: selectedRateOptionId,
      selectedPricePerNight: selectedPerNight || selection.selected_price_per_night,
      selectedTotalPrice: selectedTotal || selection.selected_total_price,
      selectedCurrency: selection.selected_currency,
      requiresPriceReacceptance: Boolean(selection.requires_price_reacceptance),
      selectedPriceSnapshot: JSON.stringify(freshSelectedSnapshot),
      selectionStatus: 'AVAILABLE',
      selection: {
        ...hotelDisplaySnapshot({
          ...selection,
          ...parseHotelSelectionSnapshot(selection),
          ...currentRateRow,
          ...this.earlyArrivalDisplayFields(selection),
          optionKey: selectedOptionKey,
          rateOptionId: selectedRateOptionId,
          totalPrice: selectedTotal,
          pricePerNight: selectedPerNight,
        }),
        status: 'AVAILABLE',
        selectionOrigin,
        selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
      },
    };
  }

  private selectedRateOptionKey(row: any, selectedRateOptionId?: string | null): string {
    return this.optionKey({
      ...row,
      optionKey: undefined,
      rateOptionId: selectedRateOptionId || row?.rateOptionId,
    });
  }

  private rowMatchesSelection(selection: any, row: any): boolean {
    if (this.rowMatchesRoomCategorySelection(selection, row)) return true;
    if (optionMatchesSelection(selection, row)) return true;
    return Array.isArray(row?.rateOptions) && row.rateOptions.some((option: any) =>
      optionMatchesSelection(selection, { ...row, ...option }),
    );
  }

  private decorateUnavailableSelection(row: any, selection: any): any {
    const snapshot = parseHotelSelectionSnapshot(selection);
    const selectionOrigin = selectionOriginFromRow(selection);
    return {
      ...row,
      selectionStatus: 'UNAVAILABLE',
      selectionOrigin,
      selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
      selection: {
        ...hotelDisplaySnapshot({ ...selection, ...snapshot }),
        status: 'UNAVAILABLE',
        selectionOrigin,
        selectionId: Number(selection.itinerary_plan_hotel_details_ID || 0),
      },
      availabilityStatus: row.availabilityStatus || 'REVIEW_REQUIRED',
      availabilityMessage: 'The persisted selection is not present in the latest availability snapshot. Review the selection.',
    };
  }

  private getAvailabilityState(checkedAt: Date, hasUnavailableSelection: boolean): 'FRESH' | 'STALE' | 'PARTIAL' {
    const ttlMinutes = Math.max(Number(process.env.HOTEL_AVAILABILITY_TTL_MINUTES || 35), 1);
    const isFresh = Date.now() - checkedAt.getTime() < ttlMinutes * 60 * 1000;
    if (hasUnavailableSelection) return 'PARTIAL';
    return isFresh ? 'FRESH' : 'STALE';
  }

  private buildTabs(
    rows: any[],
    routes: any[] = [],
    noOfNights = 0,
    persistedRecommendationTabs: any[] = [],
    requestedGroupType?: number,
  ): ItineraryHotelTabDto[] {
    const requestedGroup = Number(requestedGroupType || 0);
    const storedTabs = (Array.isArray(persistedRecommendationTabs) ? persistedRecommendationTabs : [])
      .map((tab: any) => {
        const clientTab = this.toClientHotelTab(tab);
        const stayResults = Array.isArray(clientTab?.stayResults) ? clientTab.stayResults : [];
        // stayResults are the package-level source of truth. A refresh can
        // legitimately produce an incomplete package, and an old persisted
        // selection must not leave a positive tab amount attached to stays
        // that the same payload marks UNAVAILABLE.
        const derivedPartialTotal = stayResults.length > 0
          ? stayResults.reduce((sum: number, stay: any) => {
              if (String(stay?.state || '').trim().toUpperCase() === 'UNAVAILABLE') return sum;
              const amount = Number(stay?.totalPrice || 0);
              return Number.isFinite(amount) && amount > 0 ? sum + amount : sum;
            }, 0)
          : Number(tab?.partialTotal ?? 0);
        const partialTotal = Number.isFinite(derivedPartialTotal)
          ? Number(derivedPartialTotal.toFixed(2))
          : 0;
        const totalAmount = clientTab?.complete === false
          ? partialTotal
          : (tab?.totalAmount == null
              ? (tab?.partialTotal == null ? null : Number(tab.partialTotal))
              : Number(tab.totalAmount));
        return {
          ...clientTab,
          groupType: Number(clientTab?.groupType || 0),
          label: String(clientTab?.label || `Recommended #${Number(clientTab?.groupType || 0)}`),
          partialTotal,
          totalAmount,
        };
      })
      .filter((tab: any) => tab.groupType >= 1 && tab.groupType <= 4)
      .filter((tab: any) => !requestedGroup || tab.groupType === requestedGroup)
      .sort((left: any, right: any) => left.groupType - right.groupType);

    const ensureFourStoredTabs = (tabs: any[]): any[] => {
      // A v2 refresh always writes four recommendation packages, but older
      // snapshots may contain only one or two tabs. Normalize those snapshots
      // on read so the UI contract remains stable without recalculating live
      // availability during a normal page load.
      if (requestedGroup || tabs.length === 0) return tabs;
      const normalized = tabs.slice(0, 4).map((tab: any) => {
        const groupType = Number(tab?.groupType || 0);
        const repeatedFallback = tab?.distinctFromPrevious === false;
        if (repeatedFallback) {
          return {
            groupType,
            label: `Recommended #${groupType}`,
            hotels: [],
            stayResults: [],
            totalAmount: 0,
            partialTotal: 0,
            complete: false,
            distinctFromPrevious: false,
            diversityScore: 0,
            repeatedAcrossGroupsHotelIds: [],
            sameOptionAcrossGroups: [],
            duplicateWithinPackageHotelIds: [],
            repeatedFromGroups: [],
            fallbackReasons: ['No distinct hotel package is available for this recommendation group.'],
          };
        }
        return {
          ...tab,
          groupType,
          label: `Recommended #${groupType}`,
          stayResults: Array.isArray(tab.stayResults) ? [...tab.stayResults] : tab.stayResults,
        };
      });
      const byGroup = new Map(normalized.map((tab: any) => [Number(tab.groupType || 0), tab]));
      return [1, 2, 3, 4].map((groupType) => byGroup.get(groupType) || {
          groupType,
          label: `Recommended #${groupType}`,
          hotels: [],
          stayResults: [],
          totalAmount: 0,
          partialTotal: 0,
          complete: false,
          distinctFromPrevious: false,
          diversityScore: 0,
          repeatedAcrossGroupsHotelIds: [],
          sameOptionAcrossGroups: [],
          duplicateWithinPackageHotelIds: [],
          repeatedFromGroups: [],
          fallbackReasons: ['No distinct hotel package is available for this recommendation group.'],
        });
    };
    const orderTabsForDisplay = (tabs: any[]): any[] => {
      if (requestedGroup) return tabs;
      return [...tabs]
        .sort((left, right) => Number(left?.groupType || 0) - Number(right?.groupType || 0))
        .map((tab) => ({ ...tab, label: `Recommended #${Number(tab.groupType || 0)}` }));
    };

    // Recommendation metadata is generated before a user changes a room,
    // meal plan, or hotel. Keep the package shape and diversity metadata, but
    // overlay any currently persisted selected payable amount onto the
    // matching stay. Otherwise the table can show the selected row while the
    // recommendation tab and page summary continue to show the old catalog
    // amount (for example 4,300 instead of the payable 4,730).
    const normalizeDateOnly = (value: unknown): string => {
      const raw = String(value ?? '').trim();
      return raw.match(/\\d{4}-\\d{2}-\\d{2}/)?.[0] || raw.slice(0, 10);
    };
    const selectedAmount = (row: any): number => {
      const amount = Number(
        row?.selectedTotalPrice ??
          row?.selected_total_price ??
          row?.totalStayPrice ??
          row?.totalPrice ??
          row?.totalHotelCost ??
          0,
      );
      return Number.isFinite(amount) && amount > 0 ? amount : 0;
    };
    const hasSelectionMarker = (row: any): boolean => Boolean(
      row?.isSelected === true ||
      String(row?.selectionOrigin || '').trim() ||
      Number(row?.selectionId || row?.itineraryPlanHotelDetailsId || 0) > 0,
    );
    const isExplicitlyEmptyRecommendationTab = (tab: any): boolean =>
      tab?.complete === false &&
      Array.isArray(tab?.stayResults) &&
      tab.stayResults.length === 0;
    const overlayUserSelectedTabTotal = (tab: any): any => {
      // An empty package is an intentional optimizer result. Inventory and
      // persisted selections are materialized for every group, so overlaying
      // those rows here would manufacture a recommendation that never
      // existed (typically copying group 1 into group 4).
      if (isExplicitlyEmptyRecommendationTab(tab)) return tab;
      const groupRows = (rows || []).filter((row: any) =>
        Number(row?.groupType || 0) === Number(tab?.groupType || 0),
      );
      const selectedRows = groupRows.filter((row: any) =>
        String(row?.selectionOrigin || '').trim().toUpperCase() === 'USER_SELECTED',
      );
      if (selectedRows.length === 0) return tab;

      // A partial snapshot can contain a user-selected unavailable night and
      // a fresh selectable night. Summing only USER_SELECTED rows drops the
      // fresh night; summing every row double-counts a multi-night stay. Use
      // one authoritative amount per route/date/stay identity instead.
      const stayIdentity = (row: any): string => {
        const stayKey = String(row?.stayKey || row?.stay_key || '').trim();
        if (stayKey) return stayKey;
        const routeIds = [
          row?.itineraryRouteId,
          row?.routeId,
          ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
        ].map((value: unknown) => Number(value || 0)).filter((value: number) => value > 0).sort((a, b) => a - b);
        const date = String(row?.date || row?.checkInDate || row?.itineraryRouteDate || '').slice(0, 10);
        return `${routeIds.join(',')}|${date}`;
      };
      const byStay = new Map<string, any[]>();
      groupRows.forEach((row: any) => {
        const key = stayIdentity(row);
        byStay.set(key, [...(byStay.get(key) || []), row]);
      });
      const totalAmount = Array.from(byStay.values()).reduce((sum: number, stayRows: any[]) => {
        const selected = stayRows.find((row: any) =>
          String(row?.selectionOrigin || '').trim().toUpperCase() === 'USER_SELECTED',
        );
        const selectable = stayRows.filter((row: any) =>
          row?.isBookable !== false && row?.isSelectable !== false && row?.isPlaceholder !== true,
        );
        const chosen = selected || [...selectable, ...stayRows]
          .filter((row: any) => selectedAmount(row) > 0)
          .sort((left: any, right: any) => selectedAmount(left) - selectedAmount(right))[0];
        return sum + selectedAmount(chosen);
      }, 0);
      if (!Number.isFinite(totalAmount) || totalAmount <= 0) return tab;
      return {
        ...tab,
        totalAmount: Number(totalAmount.toFixed(2)),
        partialTotal: tab.partialTotal == null ? tab.partialTotal : Number(totalAmount.toFixed(2)),
      };
    };
    const rowMatchesStay = (row: any, stay: any): boolean => {
      const stayKey = String(stay?.stayKey || '').trim();
      const rowStayKey = String(row?.stayKey || row?.stay_key || '').trim();
      if (stayKey && rowStayKey && stayKey === rowStayKey) return true;
      const parentRouteId = Number(stay?.parentRouteId || 0);
      const rowRouteIds = [
        row?.itineraryRouteId,
        row?.routeId,
        ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
      ]
        .map((value: unknown) => Number(value || 0))
        .filter((value: number) => Number.isFinite(value) && value > 0);
      if (!parentRouteId || !rowRouteIds.includes(parentRouteId)) return false;
      const stayDate = normalizeDateOnly(stay?.checkInDate || stay?.date);
      const rowDate = normalizeDateOnly(
        row?.date || row?.checkInDate || row?.hotelCheckInDate || row?.itineraryRouteDate,
      );
      // Route identity is authoritative here. Stored recommendation dates may
      // be UTC timestamps while the supplier rows use the itinerary's local
      // business date; rejecting that same-route row leaves stale tab totals.
      return !stayDate || !rowDate || stayDate === rowDate || Boolean(parentRouteId);
    };
    const overlayStoredTabSelections = (tab: any): any => {
      if (!Array.isArray(tab?.stayResults) || tab.stayResults.length === 0) return tab;
      const tabRows = (rows || []).filter((row: any) =>
        Number(row?.groupType || 0) === Number(tab.groupType || 0) && hasSelectionMarker(row),
      );
      if (tabRows.length === 0) return tab;
      let changed = false;
      const stayResults = tab.stayResults.map((stay: any) => {
        const selected = tabRows
          .filter((row: any) => rowMatchesStay(row, stay))
          .sort((left: any, right: any) => Number(right.selectionId || 0) - Number(left.selectionId || 0))[0];
        const amount = selectedAmount(selected);
        if (!selected || amount <= 0) return stay;
        changed = true;
        return { ...stay, totalPrice: Number(amount.toFixed(2)) };
      });
      if (!changed) return tab;
      const totalAmount = stayResults.reduce((sum: number, stay: any) => {
        const amount = Number(stay?.totalPrice || 0);
        return Number.isFinite(amount) && amount > 0 ? sum + amount : sum;
      }, 0);
      return {
        ...tab,
        stayResults,
        totalAmount: Number(totalAmount.toFixed(2)),
        partialTotal: tab.partialTotal == null ? tab.partialTotal : Number(totalAmount.toFixed(2)),
      };
    };

    const reconcileStoredTabTotalFromCurrentSelections = (tab: any): any => {
      if (isExplicitlyEmptyRecommendationTab(tab)) return tab;
      const selectedRows = (rows || []).filter((row: any) =>
        Number(row?.groupType || 0) === Number(tab?.groupType || 0) &&
        hasSelectionMarker(row) &&
        String(row?.selectionStatus || '').trim().toUpperCase() !== 'UNAVAILABLE' &&
        selectedAmount(row) > 0,
      );
      if (selectedRows.length === 0) return tab;

      // One persisted selection is repeated on every night of a continuous
      // stay. Count the selection once, otherwise a two-night hotel becomes
      // double-priced when the package total is rebuilt from route rows.
      const seen = new Set<string>();
      const totalAmount = selectedRows.reduce((sum: number, row: any) => {
        const selectionId = Number(row?.selectionId || row?.selection_id || row?.itineraryPlanHotelDetailsId || 0);
        const stayKey = String(row?.stayKey || row?.stay_key || row?.authoritativeStayKey || '').trim();
        const commercialKey = String(
          row?.selectionKey || row?.optionKey ||
          `${String(row?.provider || '').trim().toLowerCase()}|${String(row?.hotelCode || row?.hotelId || '').trim()}|${String(row?.roomType || row?.roomTypeName || '').trim()}|${String(row?.mealPlan || row?.mealPlanCode || '').trim()}`,
        ).trim();
        const key = selectionId > 0
          ? `selection:${selectionId}`
          : stayKey
            ? `stay:${stayKey}`
            : `option:${commercialKey}`;
        if (seen.has(key)) return sum;
        seen.add(key);
        return sum + selectedAmount(row);
      }, 0);
      if (!Number.isFinite(totalAmount) || totalAmount <= 0) return tab;
      return {
        ...tab,
        totalAmount: Number(totalAmount.toFixed(2)),
        partialTotal: tab.partialTotal == null ? tab.partialTotal : Number(totalAmount.toFixed(2)),
      };
    };

    // Recommendation metadata is tied to the route IDs that produced the
    // availability snapshot. Editing an itinerary can recreate route rows
    // without changing the visible dates, leaving the old tab metadata in
    // the persisted payload. Reusing those tabs then makes every package
    // display the same stale total. Only trust stored tabs when their stays
    // still refer to the current snapshot's route identities.
    const currentAvailabilityRouteIds = new Set<number>(
      (rows || [])
        .flatMap((row: any) => [
          row?.itineraryRouteId,
          row?.routeId,
          ...(Array.isArray(row?.routeIds) ? row.routeIds : []),
        ])
        .map((value: unknown) => Number(value || 0))
        .filter((value: number) => Number.isFinite(value) && value > 0),
    );
    const storedTabsMatchCurrentRoutes = storedTabs.length > 0 && (
      !routes.length ||
      currentAvailabilityRouteIds.size === 0 ||
      storedTabs.every((tab: any) =>
      isExplicitlyEmptyRecommendationTab(tab) || (
      Array.isArray(tab?.stayResults) &&
      tab.stayResults.length > 0 &&
      tab.stayResults.every((stay: any) => {
        const stayRouteIds = [
          stay?.parentRouteId,
          ...(Array.isArray(stay?.routeIds) ? stay.routeIds : []),
        ]
          .map((value: unknown) => Number(value || 0))
          .filter((value: number) => Number.isFinite(value) && value > 0);
        return stayRouteIds.some((routeId: number) => currentAvailabilityRouteIds.has(routeId));
      })),
      )
    );

    // Fresh searches carry the totals generated by the recommendation engine.
    // Reuse them when reading the persisted snapshot; the snapshot contains
    // every availability option and cannot derive a package total by summing
    // all of those rows.
    if (
      storedTabsMatchCurrentRoutes &&
      storedTabs.length > 0 &&
      storedTabs.every((tab: any) => Number.isFinite(tab.totalAmount) && tab.totalAmount >= 0)
    ) return orderTabsForDisplay(ensureFourStoredTabs(storedTabs
      .map(overlayStoredTabSelections)
      .map(overlayUserSelectedTabTotal)
      .map(reconcileStoredTabTotalFromCurrentSelections)));

    const searchableRoutes = resolveHotelRequiredRoutes(routes || [], noOfNights);
    const stayKeyByRouteId = new Map<number, string>();
    const destinationOf = (route: any): string =>
      String(route?.next_visiting_location || route?.location_name || '').trim().toLowerCase();
    const dateOf = (route: any): number => new Date(route?.itinerary_route_date || '').getTime();
    const dateLabel = (route: any): string => {
      const date = new Date(route?.itinerary_route_date || '');
      return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
    };
    let block: any[] = [];
    const flushBlock = () => {
      if (block.length === 0) return;
      const first = block[0];
      const key = `${Number(first.itinerary_route_ID || 0)}|${dateLabel(first)}|${dateLabel(block[block.length - 1])}`;
      block.forEach((route) => stayKeyByRouteId.set(Number(route.itinerary_route_ID || 0), key));
      block = [];
    };
    searchableRoutes.forEach((route: any) => {
      const previous = block[block.length - 1];
      const continuous = Boolean(
        previous &&
        sameHouseboatPreference(previous, route) &&
        destinationOf(previous) === destinationOf(route) &&
        dateOf(route) - dateOf(previous) === 24 * 60 * 60 * 1000,
      );
      if (!continuous) flushBlock();
      block.push(route);
    });
    flushBlock();

    const amountOf = (row: any): number => hotelStayTotal(row, noOfNights) + Number(row?.totalHotelTaxAmount || 0);
    const isSelectable = (row: any): boolean =>
      row?.isBookable !== false && row?.isSelectable !== false && row?.isPlaceholder !== true;
    const isLive = (row: any): boolean => {
      const provider = String(row?.provider || '').trim().toLowerCase();
      return provider !== 'offline' && provider !== 'external' && provider !== 'system';
    };
    const groups = new Map<number, Map<string, any[]>>();
    for (const row of rows || []) {
      const groupType = Number(row?.groupType || 0);
      if (groupType < 1 || groupType > 4) continue;
      const routeId = Number(row?.itineraryRouteId || row?.routeId || 0);
      const date = String(row?.date || row?.checkInDate || '').slice(0, 10);
      const stayKey = String(row?.stayKey || row?.stay_key || '').trim() ||
        stayKeyByRouteId.get(routeId) || `${routeId}|${date}`;
      const group = groups.get(groupType) || new Map<string, any[]>();
      const stayRows = group.get(stayKey) || [];
      stayRows.push(row);
      group.set(stayKey, stayRows);
      groups.set(groupType, group);
    }

    const derivedTabs = Array.from(groups.entries())
      .sort(([left], [right]) => left - right)
      .map(([groupType, stays]) => {
        let totalAmount = 0;
        for (const stayRows of stays.values()) {
          const usable = stayRows.filter((row) => isSelectable(row) && amountOf(row) > 0);
          const live = usable.filter(isLive);
          // Keep an unavailable persisted selection in the total only when
          // that stay has no current selectable option. This preserves the
          // existing edit-mode summary without allowing stale rows to inflate
          // a stay that has live availability.
          const pricedRows = stayRows.filter((row) => amountOf(row) > 0);
          const candidates = live.length > 0 ? live : usable.length > 0 ? usable : pricedRows;
          const selected = [...candidates].sort((left, right) => amountOf(left) - amountOf(right))[0];
          if (selected) totalAmount += amountOf(selected);
        }
        return {
          groupType,
          label: `Recommended #${groupType}`,
          totalAmount: Number(totalAmount.toFixed(2)),
        };
      })
      .filter((tab) => !requestedGroup || tab.groupType === requestedGroup);

    return orderTabsForDisplay(derivedTabs);
  }

  private buildEffectiveCoveredRouteIds(
    routes: any[],
    rows: any[],
    authoritativeRows: any[] = [],
    noOfNights: number,
  ): Set<number> {
    const covered = new Set<number>();
    const requiredRouteIds = new Set(
      resolveHotelRequiredRoutes(routes || [], noOfNights)
        .map((route: any) => Number(route?.itinerary_route_ID || 0))
        .filter((id: number) => id > 0),
    );
    const isCurrentUsable = (row: any): boolean => {
      const provider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      const amount = Number(
        row?.totalStayPrice ?? row?.totalPrice ?? row?.totalHotelCost ??
        row?.totalAmount ?? row?.pricePerNight ?? row?.price ?? 0,
      );
      return provider !== 'external' && provider !== 'system' &&
        row?.isPlaceholder !== true && row?.isSelectable !== false &&
        row?.isBookable !== false && Number.isFinite(amount) && amount > 0;
    };
    for (const row of [...(rows || []), ...(authoritativeRows || [])]) {
      if (!isCurrentUsable(row)) continue;
      const routeIds: number[] = Array.from(new Set(
        (Array.isArray(row?.authoritativeRouteIds)
          ? row.authoritativeRouteIds
          : Array.isArray(row?.completeStayRouteIds)
            ? row.completeStayRouteIds
            : Array.isArray(row?.routeIds)
              ? row.routeIds
              : [row?.itineraryRouteId ?? row?.routeId]
        ).map(Number).filter((id: number) => requiredRouteIds.has(id)) as number[],
      ));
      const isValidatedCompleteStay = row?.completeStayBookable === true ||
        row?.hotelStayCompleteStayBookable === true ||
        (Array.isArray(row?.authoritativeRouteIds) && row.authoritativeRecommendation === true);
      if (isValidatedCompleteStay) routeIds.forEach((id) => covered.add(id));
      else routeIds.slice(0, 1).forEach((id) => covered.add(id));
    }
    return covered;
  }

  private buildEmptyStayBlocks(
    routes: any[],
    rows: any[],
    noOfNights: number,
    effectiveCoveredRouteIds?: Set<number>,
  ): EmptyHotelStayBlock[] {
    const eligibleRoutes = (routes || []).filter((route: any, index: number) =>
      !(index === routes.length - 1 && index >= noOfNights),
    );
    const blocks: Array<{ routes: any[] }> = [];

    for (const route of eligibleRoutes) {
      const routeDate = new Date(route.itinerary_route_date);
      if (Number.isNaN(routeDate.getTime())) continue;
      const destination = String(route.next_visiting_location || route.location_name || '').trim();
      const previousBlock = blocks[blocks.length - 1];
      const previousRoute = previousBlock?.routes[previousBlock.routes.length - 1];
      const previousDate = previousRoute ? new Date(previousRoute.itinerary_route_date) : null;
      const currentRouteId = Number(route?.itinerary_route_ID || 0);
      const previousRouteId = Number(previousRoute?.itinerary_route_ID || 0);
      const currentParent = Number(route?.parentStayRouteId || route?.parent_stay_route_id || currentRouteId);
      const previousParent = Number(previousRoute?.parentStayRouteId || previousRoute?.parent_stay_route_id || previousRouteId);
      const currentStayGroup = String(route?.stayGroupId || route?.stay_group_id || '').trim();
      const previousStayGroup = String(previousRoute?.stayGroupId || previousRoute?.stay_group_id || '').trim();
      const currentCheckIn = this.toDateOnly(route?.checkInDate || route?.hotelCheckInDate || route?.hotel_check_in_date);
      const currentCheckOut = this.toDateOnly(route?.checkOutDate || route?.hotelCheckOutDate || route?.hotel_check_out_date);
      const previousCheckIn = this.toDateOnly(previousRoute?.checkInDate || previousRoute?.hotelCheckInDate || previousRoute?.hotel_check_in_date);
      const previousCheckOut = this.toDateOnly(previousRoute?.checkOutDate || previousRoute?.hotelCheckOutDate || previousRoute?.hotel_check_out_date);
      const explicitlyLinked = Boolean(
        previousRoute && (
          (currentStayGroup && currentStayGroup === previousStayGroup) ||
          (currentParent > 0 && (currentParent === previousParent || currentParent === previousRouteId)) ||
          (currentCheckIn && currentCheckOut && currentCheckIn === previousCheckIn && currentCheckOut === previousCheckOut)
        ),
      );
      const isContinuous = Boolean(
        previousBlock &&
        sameHouseboatPreference(previousRoute, route) &&
        (explicitlyLinked || String(previousRoute.next_visiting_location || previousRoute.location_name || '').trim() === destination) &&
        previousDate &&
        routeDate.getTime() - previousDate.getTime() === 24 * 60 * 60 * 1000,
      );

      if (isContinuous) previousBlock.routes.push(route);
      else blocks.push({ routes: [route] });
    }

    const reportableBlocks = effectiveCoveredRouteIds
      ? blocks.flatMap((block) => {
          const uncoveredRoutes = block.routes.filter((route: any) =>
            !effectiveCoveredRouteIds.has(Number(route.itinerary_route_ID || 0)),
          );
          return uncoveredRoutes.length > 0 ? [{ routes: uncoveredRoutes }] : [];
        })
      : blocks;

    return reportableBlocks
      .filter((block) => {
        const routeIds = new Set(block.routes.map((route: any) => Number(route.itinerary_route_ID || 0)));
        if (effectiveCoveredRouteIds) {
          return block.routes.length > 0;
        }
        const hasLive = rows.some((row: any) =>
          routeIds.has(Number(row.itineraryRouteId || row.routeId || 0)) &&
          String(row.provider || '').trim().toLowerCase() !== 'offline' &&
          row.isBookable !== false &&
          row.isPlaceholder !== true,
        );
        const hasOffline = rows.some((row: any) =>
          routeIds.has(Number(row.itineraryRouteId || row.routeId || 0)) &&
          String(row.provider || '').trim().toLowerCase() === 'offline',
        );
        return !hasLive && !hasOffline;
      })
      .map((block) => ({
        routeIds: block.routes.map((route: any) => Number(route.itinerary_route_ID || 0)),
        dayNumbers: block.routes.map((route: any, index: number) => Number(route.day_number || route.dayNumber || index + 1)),
        dates: block.routes.map((route: any) => new Date(route.itinerary_route_date).toISOString().slice(0, 10)),
        destination: String(block.routes[0]?.next_visiting_location || block.routes[0]?.location_name || '').trim(),
      }));
  }

  private async reconcileSelections(
    tx: any,
    planId: number,
    rows: any[],
    searchRunId: string,
    createdBy: number,
    allowOfflineAutoSelection = true,
    eligibleRouteIds?: Set<number>,
    preferredMealPlanCode?: string | null,
    preferredMealPlanFlags?: { breakfast: number; lunch: number; dinner: number },
    failedProviders: Set<string> = new Set(),
    routes: any[] = [],
    dryRun = false,
    proposals?: Map<number, HotelAvailabilityProposal>,
    preferenceRefreshRouteIds?: Set<number>,
  ): Promise<HotelAvailabilityChangeSummary> {
    const changes: HotelAvailabilityChange[] = [];
    if (!dryRun) await this.removeStaleSelectionVersions(tx, planId);
    const houseboatCityRouteIds = await getHouseboatCityRouteIds(this.prisma, routes);
    const houseboatPreferences = new Map<number, boolean>(routes
      .filter(route => houseboatCityRouteIds.has(Number(route.itinerary_route_ID)))
      .map(route => [Number(route.itinerary_route_ID), route.prefer_houseboats === true]));
    const explicitlyReselectedIds: number[] = [];
    const selections = await tx.dvi_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1, hotel_required: 1 },
      orderBy: [{ itinerary_plan_hotel_details_ID: 'desc' }],
    });
    const heldSelectionIds = await this.getHeldSelectionIds(tx, planId);
    const isProtected = (selection: any) => isProtectedHotelSelection(selection) ||
      heldSelectionIds.has(Number(selection.itinerary_plan_hotel_details_ID));
    const blockedRoutes = new Set(selections.filter((selection: any) =>
      isProtected(selection) || ['USER_SELECTED', USER_REMOVED_SELECTION_ORIGIN].includes(selectionOriginFromRow(selection)),
    ).map((selection: any) => `${Number(selection.group_type)}|${Number(selection.itinerary_route_id)}`));
    rows = rows.filter((row: any) => !row.tboMultiBatchStay || (
      isFreshTboMultiBatchStay(row.tboMultiBatchStay) &&
      row.tboMultiBatchStay.routeIds.every((routeId: number) => !blockedRoutes.has(`${Number(row.groupType)}|${routeId}`))
    ));
    const grouped = new Map<string, any[]>();
    for (const row of selections) {
      const key = hotelSelectionKeyFromRow(planId, row);
      const bucket = grouped.get(key) || [];
      bucket.push(row);
      grouped.set(key, bucket);
    }

    for (const [selectionKey, bucket] of grouped.entries()) {
      const selection = bucket.find(isProtected) || bucket[0];
      const routeId = Number(selection.itinerary_route_id);
      if (preferenceRefreshRouteIds && !preferenceRefreshRouteIds.has(routeId)) continue;
      const duplicateRows = bucket.filter(row => row !== selection && !isProtected(row) &&
        selectionOriginFromRow(row) !== 'USER_SELECTED');
      for (const duplicate of duplicateRows) {
        if (!dryRun) await tx.dvi_itinerary_plan_hotel_details.update({
          where: { itinerary_plan_hotel_details_ID: duplicate.itinerary_plan_hotel_details_ID },
          data: { status: 0, deleted: 1, updatedon: new Date() },
        });
        if (!dryRun) await tx.dvi_itinerary_plan_hotel_room_details.updateMany({
          where: { itinerary_plan_hotel_details_id: duplicate.itinerary_plan_hotel_details_ID, deleted: 0 },
          data: { status: 0, deleted: 1, updatedon: new Date() },
        });
        // Duplicate cleanup is an internal data-repair operation. It has no
        // hotel/rate transition to show the user, so do not expose an empty
        // Previous/Current card in the availability-refresh dialog.
      }

      if (isProtected(selection)) continue;
      // Explicit offline fetches may add/refresh options, but they must not
      // replace an offline hotel the user already selected for this stay.
      if (allowOfflineAutoSelection && String(selection.hotel_provider || '').trim().toLowerCase() === 'offline') continue;

      const origin = selectionOriginFromRow(selection);
      if (preferenceRefreshRouteIds && origin !== 'AUTO_SELECTED') continue;
      // USER_REMOVED is an explicit Own Stay decision, not an availability
      // candidate. Keep its marker and zero-cost state untouched while the
      // remaining routes are auto-selected from the fresh snapshot.
      if (origin === USER_REMOVED_SELECTION_ORIGIN) continue;
      // Manual choices are user-owned, so reconciliation must never replace
      // them automatically. They still have to be checked in preview mode:
      // the user needs to see a changed price or an unavailable rate and can
      // then choose a replacement explicitly from the hotel pane.
      const selectedProvider = String(selection.hotel_provider || '').trim().toLowerCase();
      if (selectedProvider && failedProviders.has(selectedProvider)) {
        const priorSnapshot = parseHotelSelectionSnapshot(selection) as any;
        const { pendingAvailabilityChange: _pending, ...snapshotWithoutPending } = priorSnapshot;
        if (!dryRun) await tx.dvi_itinerary_plan_hotel_details.update({
          where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
          data: {
            selected_price_snapshot: JSON.stringify({
              ...snapshotWithoutPending,
              selectionOrigin: origin,
              availabilityStatus: 'UNKNOWN',
              availabilityMessage: `${selection.hotel_provider} availability could not be verified. Retry when the provider is available.`,
              searchRunId,
            }),
            requires_price_reacceptance: false,
            updatedon: new Date(),
          },
        });
        continue;
      }
      const houseboatPreference = origin === 'AUTO_SELECTED' ? houseboatPreferences.get(routeId) : undefined;
      const allOptions = this.expandRateOptions(rows.filter((row: any) =>
        hotelSelectionKeyFromRow(planId, row) === selectionKey,
      )).filter(row => matchesHouseboatPreference(row, houseboatPreference));
      // A global meal plan controls automatic/default selections. A user
      // override is intentionally preserved across refreshes even when it
      // uses another meal plan.
      const authoritativeGroup = allOptions.some((row: any) => row.authoritativeRecommendation === true);
      const authoritativeAutoOptions = allOptions.filter((row: any) =>
        row.autoSelectionCandidate === true &&
        this.autoSelectionIdentityMatches(row, row.autoSelectionIdentity),
      );
      let options = origin === 'USER_SELECTED'
        ? allOptions
        : this.getEffectiveAutoSelectionPool(
            allOptions,
            preferredMealPlanCode,
            preferredMealPlanFlags,
            authoritativeAutoOptions,
            authoritativeGroup,
          );
      if (origin !== 'USER_SELECTED' && houseboatPreference === undefined) {
        const liveOptions = allOptions.filter((option: any) =>
          String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline',
        );
        const selectedLiveOptions = options.filter((option: any) =>
          String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline',
        );
        // A meal-plan-filtered pool must not make an offline row look like the
        // only option when a live hotel exists for this route/day. Keep the
        // live option and let its actual meal plan be shown as the fallback.
        if (options.length > 0 && liveOptions.length > 0 && selectedLiveOptions.length === 0) {
          options = liveOptions;
        }
      }
      // Match the exact persisted supplier rate first. A parent hotel row can
      // contain several nested room/meal options and must never win with a
      // different identity or price.
      const matchedCandidate = options.find((row: any) => optionMatchesSelection(selection, row)) ||
        (origin === 'USER_SELECTED' ? this.findSharedSelectedRate(planId, rows, selection) : undefined);
      const liveOptionsForSelection = options.filter((row: any) =>
        String(row?.provider || row?.hotel_provider || '').trim().toLowerCase() !== 'offline',
      );
      // A persisted AUTO_SELECTED offline row may still match the refreshed
      // snapshot. It must not win merely because its identity survived: when
      // a live option exists for this route/day, recompute the selection from
      // the live pool. Explicit USER_SELECTED offline rows are protected.
      const matched = origin !== 'USER_SELECTED' && liveOptionsForSelection.length > 0 &&
        String(matchedCandidate?.provider || matchedCandidate?.hotel_provider || '').trim().toLowerCase() === 'offline'
        ? null
        : matchedCandidate;
      // AUTO_SELECTED is recomputed from the current eligible snapshot. It
      // must never be pulled toward the previous price. USER_SELECTED keeps
      // the existing nearest same-property fallback for legacy review flows,
      // but an auto selection always follows the current lowest-price policy.
      const sameHotel = origin === 'USER_SELECTED'
        ? this.findNearestReplacement(
            selection,
            options.filter((row: any) => hotelPropertyMatchesSelection(selection, row)),
          )
        : null;
      const splitUpgrade = origin === 'AUTO_SELECTED' && selectedProvider === 'offline'
        ? authoritativeAutoOptions.find(row => row.tboMultiBatchStay && row.completeStayBookable !== false)
        : undefined;
      const replacement = splitUpgrade || matched || sameHotel || (
        origin === 'USER_SELECTED'
          ? this.findNearestReplacement(selection, options)
          : this.findComparableReplacement(selection, options)
      );
      const previousSnapshot = { ...selection, ...parseHotelSelectionSnapshot(selection) };
      const previous = hotelDisplaySnapshot(previousSnapshot);

      if (!replacement) {
        if (houseboatPreference !== undefined) continue;
        const previousPersistedSnapshot = parseHotelSelectionSnapshot(selection) as any;
        const wasAlreadyUnavailable = String(previousPersistedSnapshot?.availabilityStatus || '').toUpperCase() === 'UNAVAILABLE';
        const { pendingAvailabilityChange: _pending, ...snapshotWithoutPending } = previousPersistedSnapshot;
        const snapshot = {
          ...snapshotWithoutPending,
          selectionOrigin: origin,
          availabilityStatus: 'UNAVAILABLE',
          availabilityMessage: origin === 'USER_SELECTED'
            ? 'The manually selected hotel or rate is unavailable. Choose another hotel.'
            : 'The auto-selected hotel is sold out and no comparable replacement is currently available.',
          searchRunId,
        };
        if (!dryRun) await tx.dvi_itinerary_plan_hotel_details.update({
          where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
          data: {
            selected_price_snapshot: JSON.stringify(snapshot),
            requires_price_reacceptance: true,
            updatedon: new Date(),
          },
        });
        if (!wasAlreadyUnavailable) {
          changes.push(this.buildChange('SELECTION_UNAVAILABLE', selection, null, {
            previous,
            selectionOrigin: origin,
          }));
        }
        continue;
      }

      // Persisted selections store the payable sell total (room cost plus
      // supplements, margin, and tax), while fresh supplier rows can still
      // carry the pre-margin amount. Price the fresh option before building
      // the comparison snapshot so reconciliation compares sell-to-sell.
      // The same canonical option is then used for the pending change and
      // acknowledgement, preventing the dialog and persisted row from using
      // different price bases.
      const pricedReplacement = await this.pricePendingSelectionOption(
        tx,
        selection,
        replacement,
      );
      if (!pricedReplacement.tboMultiBatchStay && Array.isArray(pricedReplacement.nightlyRates) && pricedReplacement.nightlyRates.length > 1 &&
        pricedReplacement.nightlyRates.every((night: any) => night.pricingIncludesHotelMargin === true && night.marginAmount != null) &&
        (selectedProvider === 'tbo' || selectedProvider === 'vsr')) {
        // A continuous VSR selection can store its anchor-night price on the
        // parent row. The hotel list totals the saved nightly prices, so use
        // those same nights as the comparison baseline for a full-stay offer.
        const savedNightTotals = Array.isArray(previousSnapshot.nightlyRates)
          ? previousSnapshot.nightlyRates.map((night: any) => Number(night.sellAmount))
          : [];
        if (savedNightTotals.length === pricedReplacement.nightlyRates.length &&
          savedNightTotals.every((total: number) => Number.isFinite(total) && total > 0)) {
          previous.totalPrice = this.money(savedNightTotals.reduce((sum: number, total: number) => sum + total, 0));
        }
      } else if (!previousSnapshot.tboMultiBatchStay && (selectedProvider === 'tbo' || selectedProvider === 'vsr') &&
        previousSnapshot.tboMapFallbackApplied === true && Number(previous.baseTotalPrice) > 0 &&
        hotelStayNights(selection) === 1 && (previousSnapshot.nightlyRates?.length ?? 0) <= 1) {
        // A legacy single-night fallback can store its room-only fare as the
        // selected total. Rebuild the same payable shown for the saved quote
        // using its persisted meals and margin, without using today's margin.
        const savedPricingInput: Record<string, unknown> = {
          ...previous,
          tboMapFallbackDinnerTotal: Number(previous.tboMapFallbackDinnerTotal) || Number(previous.tboMapFallbackDinnerPerNight),
          amountIncludesHotelMargin: true,
        };
        const savedPayable = projectHotelPayablePricing(savedPricingInput, Number(previous.hotelMarginPercentage)).totalPrice;
        previous.totalPrice = savedPayable;
        previous.pricePerNight = savedPayable;
      }
      const splitStay = pricedReplacement.tboMultiBatchStay;
      const replacesOneFullStayRow = splitStay && splitStay.routeIds.length > 1 &&
        previousSnapshot.authoritativeRouteIds?.length === splitStay.routeIds.length &&
        !selections.some(row => row !== selection && Number(row.group_type) === Number(selection.group_type) &&
          splitStay.routeIds.includes(Number(row.itinerary_route_id)));
      const next = hotelDisplaySnapshot(pricedReplacement);
      if (replacesOneFullStayRow) {
        next.totalPrice = priceTboMultiBatchStay(splitStay, Number(pricedReplacement.hotelMarginPercentage || 0)).totalPrice;
      }
      if (splitStay && new Set(splitStay.batches.map(batch => batch.roomType)).size > 1) {
        const nightIndex = replacesOneFullStayRow ? undefined : splitStay.routeIds.indexOf(Number(selection.itinerary_route_id));
        next.roomBatchPrices = describeTboBatchRoomPrices(splitStay, Number(pricedReplacement.hotelMarginPercentage || 0), nightIndex);
        next.roomBatchPriceNights = replacesOneFullStayRow ? splitStay.routeIds.length : 1;
      }
      // Any non-exact match means the old persisted rate is unavailable,
      // even when the same property has another fresh room/meal rate. The
      // replacement is therefore a complete fresh auto-selection.
      const replacementWasUnavailable = !matched || Boolean(splitUpgrade);
      const nextSelectionOrigin = replacementWasUnavailable ? 'AUTO_SELECTED' : origin;
      // A mixed-room selection cannot be compared with the supplier's single
      // primary room option. The selected parent may contain Garden + Deluxe
      // (or any other combination), while `replacement` represents only one
      // room type multiplied by the total room count. Treat the persisted
      // physical-room allocation as the comparison baseline until each room
      // can be repriced independently.
      const mixedRoomAllocation = this.hasMixedRoomAllocation(previousSnapshot);
      const displayPriceDelta = mixedRoomAllocation
        ? 0
        : Number(next.totalPrice || 0) - Number(previous.totalPrice || 0);
      // Check Availability compares customer-facing offers. Exact supplier
      // identity is still used for booking and choosing an available candidate.
      const comparison = proposals ? compareHotelAvailabilityOffers(
        selection,
        pricedReplacement,
        Number(previous.totalPrice || 0),
        Number((mixedRoomAllocation ? previous : next).totalPrice || 0),
      ) : undefined;
      const changeType = comparison ? comparison.changeType
        : replacementWasUnavailable ? 'AUTO_SELECTION_CHANGED'
        : Math.abs(displayPriceDelta) > 0.009 ? 'PRICE_CHANGED'
        : null;
      const priceDelta = comparison?.priceDelta ?? displayPriceDelta;
      const bookingTermChanges = comparison?.termChanges.length ? comparison.termChanges : undefined;

      if (origin === 'USER_SELECTED' && replacementWasUnavailable && changeType) {
        const previousPersistedSnapshot = parseHotelSelectionSnapshot(selection) as any;
        const wasAlreadyUnavailable = String(previousPersistedSnapshot?.availabilityStatus || '').toUpperCase() === 'UNAVAILABLE';
        const { pendingAvailabilityChange: _pending, ...snapshotWithoutPending } = previousPersistedSnapshot;
        const snapshot = {
          ...snapshotWithoutPending,
          selectionOrigin: origin,
          availabilityStatus: 'UNAVAILABLE',
          availabilityMessage: 'The manually selected rate is unavailable. Review the suggested option or choose another hotel.',
          searchRunId,
        };
        if (!dryRun) await tx.dvi_itinerary_plan_hotel_details.update({
          where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
          data: {
            selected_price_snapshot: JSON.stringify(snapshot),
            requires_price_reacceptance: true,
            updatedon: new Date(),
          },
        });
        if (!wasAlreadyUnavailable) {
          changes.push(this.buildChange('SELECTION_UNAVAILABLE', selection, pricedReplacement, {
            previous,
            current: next,
            priceDelta,
            bookingTermChanges,
            selectionOrigin: origin,
          }));
        }
        continue;
      }

      if (changeType) {
        if (proposals) {
          this.recordAvailabilityProposal(proposals, selection, pricedReplacement, nextSelectionOrigin, searchRunId);
        } else if (!dryRun) {
          await this.stagePendingSelectionChange(tx, selection, pricedReplacement, nextSelectionOrigin, searchRunId, changeType);
          if (preferenceRefreshRouteIds && replacementWasUnavailable &&
            (!splitStay || splitStay.routeIds.length === 1)) {
            explicitlyReselectedIds.push(Number(selection.itinerary_plan_hotel_details_ID));
          }
        }
        changes.push(this.buildChange(changeType, selection, pricedReplacement, {
          previous,
          current: next,
          priceDelta,
          selectionOrigin: origin,
          requiresAcceptance: true,
          bookingTermChanges,
        }));
      } else {
        const previousPersistedSnapshot = parseHotelSelectionSnapshot(selection) as any;
        if (
          String(previousPersistedSnapshot?.availabilityStatus || '').toUpperCase() === 'UNAVAILABLE' ||
          previousPersistedSnapshot?.pendingAvailabilityChange
        ) {
          const { pendingAvailabilityChange: _pending, ...availableSnapshot } = previousPersistedSnapshot;
          if (!dryRun) await tx.dvi_itinerary_plan_hotel_details.update({
            where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
            data: {
              selected_price_snapshot: JSON.stringify({
                ...availableSnapshot,
                availabilityStatus: 'AVAILABLE',
                availabilityMessage: null,
                searchRunId,
              }),
              requires_price_reacceptance: false,
              updatedon: new Date(),
            },
          });
        }
      }
    }

    // Existing rows are reconciled first. This invalidates stale automatic
    // selections after a category change before any new candidate is created.
    if (!dryRun) {
      if (explicitlyReselectedIds.length) {
        await this.applyPendingSelectionChanges(tx, planId, explicitlyReselectedIds, createdBy);
      }
      await this.ensureAutoSelections(
        tx,
        planId,
        rows,
        searchRunId,
        createdBy,
        allowOfflineAutoSelection,
        preferenceRefreshRouteIds ?? eligibleRouteIds,
        preferredMealPlanCode,
        preferredMealPlanFlags,
        routes,
        houseboatPreferences,
      );
    }

    return { hasChanges: changes.length > 0, totalChanges: changes.length, changes };
  }

  private async getHeldSelectionIds(tx: any, planId: number): Promise<Set<number>> {
    const holds = await tx.dvi_hotel_block_request?.findMany?.({
      where: {
        itinerary_plan_id: planId,
        status: { in: ['REQUESTED', 'CONFIRMATION_AWAITED', 'BLOCKED', 'CONFIRMED'] },
      },
      select: { selection_ids: true },
    }) || [];
    return new Set(holds.flatMap(({ selection_ids }: { selection_ids: string }) => {
      try {
        const ids = JSON.parse(selection_ids);
        return Array.isArray(ids) ? ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0) : [];
      } catch {
        return [];
      }
    }));
  }

  /**
   * Make supplier rows safe to persist after a route/date edit.
   *
   * A supplier row is identified by its current route id, not by whatever
   * date the provider happened to return.
   * Keeping both values creates a particularly bad failure mode: the stale
   * row can be auto-selected and its old price is then shown as the current
   * itinerary's price. Normalize all date aliases before selection reconciliation.
   */
  private normalizeRowsToCurrentRouteDates(rows: any[], routes: any[]): any[] {
    const routeById = new Map<number, any>(
      (routes || [])
        .map((route: any) => [Number(route?.itinerary_route_ID || 0), route] as const)
        .filter(([routeId]) => routeId > 0),
    );

    const dateOnly = (value: unknown): string => this.toDateOnly(value);
    const routeIdsForRow = (row: any): number[] => {
      const rawRouteIds = Array.isArray(row?.routeIds)
        ? row.routeIds
        : Array.isArray(row?.route_ids)
          ? row.route_ids
          : [];
      const routeId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || 0);
      const routeIds: number[] = rawRouteIds
        .map((value: unknown): number => Number(value))
        .filter((value: number): boolean => value > 0);
      if (routeId > 0 && !routeIds.includes(routeId)) routeIds.unshift(routeId);
      return [...new Set(routeIds)];
    };

    return (rows || []).flatMap((row: any) => {
      const routeIds = routeIdsForRow(row);
      const parentRouteId = Number(row?.itineraryRouteId || row?.routeId || row?.route_id || routeIds[0] || 0);
      const parentRoute = routeById.get(parentRouteId);
      if (!parentRoute) return row;

      const currentCheckIn = dateOnly(parentRoute.itinerary_route_date);
      if (!currentCheckIn) return row;

      const stayRoutes = (routeIds.length > 0 ? routeIds : [parentRouteId])
        .map((routeId) => routeById.get(routeId))
        .filter(Boolean);
      const lastStayRoute = stayRoutes[stayRoutes.length - 1] || parentRoute;
      let checkInDate = currentCheckIn;
      let currentCheckOut = this.addDays(
        this.toDate(lastStayRoute.itinerary_route_date),
        1,
      ).toISOString().slice(0, 10);
      const earlyCheckIn = dateOnly(stayRoutes[0]?.hotelCheckInDate || parentRoute.hotelCheckInDate);
      if (earlyCheckIn && dateOnly(row.checkInDate) === earlyCheckIn && dateOnly(row.checkOutDate) === currentCheckOut) {
        checkInDate = earlyCheckIn;
      }
      const splitOffer = !row.tboMultiBatchStay && getTboBatchSearchTotal(row) !== null;
      if (splitOffer) {
        // A raw batch rate is valid for the supplier's full date range.
        // Keep the nightly route bucket but validate the original stay dates
        // against all linked itinerary nights before exposing the rate.
        const coveredRouteIds = Array.isArray(row.completeStayRouteIds) ? row.completeStayRouteIds.map(Number) : routeIds;
        const coveredDates = [...new Set<string>(coveredRouteIds
          .map((id: number) => dateOnly(routeById.get(id)?.itinerary_route_date))
          .filter(Boolean))].sort();
        const supplierCheckIn = dateOnly(row.checkInDate);
        const supplierCheckOut = dateOnly(row.checkOutDate);
        const expectedNightCount = (Date.parse(supplierCheckOut) - Date.parse(supplierCheckIn)) / 86400000;
        if (earlyCheckIn && supplierCheckIn === earlyCheckIn) coveredDates.unshift(earlyCheckIn);
        if (!coveredRouteIds.includes(parentRouteId) || coveredDates.length !== coveredRouteIds.length + (earlyCheckIn && supplierCheckIn === earlyCheckIn ? 1 : 0) ||
            coveredDates.length !== expectedNightCount || coveredDates[0] !== supplierCheckIn ||
            this.addDays(this.toDate(coveredDates[coveredDates.length - 1]), 1).toISOString().slice(0, 10) !== supplierCheckOut) {
          return [];
        }
        checkInDate = supplierCheckIn;
        currentCheckOut = supplierCheckOut;
      }
      const priorDate = dateOnly(row?.date || row?.checkInDate || row?.check_in_date);

      if (!splitOffer && priorDate && priorDate !== currentCheckIn) {
        this.logger.warn('[HOTEL_AVAILABILITY_ROUTE_DATE_NORMALIZED]', {
          routeId: parentRouteId,
          provider: row?.provider || row?.hotel_provider || 'unknown',
          hotelCode: row?.hotelCode || row?.hotel_code || row?.hotelId || null,
          supplierDate: priorDate,
          currentRouteDate: currentCheckIn,
        });
      }

      return {
        ...row,
        itineraryRouteId: parentRouteId,
        routeId: parentRouteId,
        itinerary_route_id: parentRouteId,
        routeIds: routeIds.length > 0 ? routeIds : [parentRouteId],
        itineraryRouteDate: currentCheckIn,
        itinerary_route_date: currentCheckIn,
        date: currentCheckIn,
        checkInDate,
        check_in_date: checkInDate,
        hotelCheckInDate: checkInDate,
        hotel_check_in_date: checkInDate,
        checkOutDate: currentCheckOut,
        check_out_date: currentCheckOut,
        hotelCheckOutDate: currentCheckOut,
        hotel_check_out_date: currentCheckOut,
      };
    });
  }

  /**
   * AxisRooms rows are database-backed. Reconcile every live row with the
   * newest covering occupancy row before it can enter the response or selection
   * tables. This is deliberately a last-mile guard because older persisted
   * supplier snapshots can still contain baseHotelCost/price values.
   */
  private async applyAuthoritativeAxisRoomsRates(rows: any[], plan: any): Promise<any[]> {
    const axisRows = (rows || []).filter((row: any) =>
      String(row?.provider || row?.hotel_provider || '').trim().toLowerCase() === 'axisrooms',
    );
    if (axisRows.length === 0) return rows;

    const identities = axisRows.map((row: any) => {
      const reference = String(row?.rateOptionId || row?.rate_option_id || row?.bookingCode || row?.booking_code || '').trim();
      const match = reference.match(/(?:axisrooms:|AX-)([^:|-]+)[:|-]([^:|-]+)[:|-]([^:|-]+)(?::([^:|-]+))?/i);
      return {
        row,
        hotelId: Number(row?.canonicalHotelId || row?.hotelId || row?.hotel_id || match?.[1] || 0),
        roomId: Number(row?.roomId || row?.room_id || match?.[2] || 0),
        rateplanId: String(row?.rateplanId || row?.ratePlanId || row?.rateplan_id || match?.[3] || '').trim(),
        date: String(row?.date || row?.checkInDate || row?.check_in_date || '').slice(0, 10),
      };
    }).filter((item: any) => item.hotelId > 0 && item.roomId > 0 && item.rateplanId && /^\d{4}-\d{2}-\d{2}$/.test(item.date));
    if (identities.length === 0) return rows;

    const hotelIds = [...new Set(identities.map((item: any) => item.hotelId))];
    const roomIds = [...new Set(identities.map((item: any) => item.roomId))];
    const requestedMealPlanCode = this.getPlanMealPlanCode(plan);
    const requestedRateplanId = requestedMealPlanCode ? `${requestedMealPlanCode}_PLAN` : '';
    const rateplanIds = [...new Set([
      ...identities.map((item: any) => item.rateplanId),
      ...(requestedRateplanId ? [requestedRateplanId] : []),
    ])];
    const dates = identities.map((item: any) => item.date).sort();
    const occupancyRows = await (this.prisma as any).dvi_hotel_occupancy_rate.findMany({
      where: {
        hotel_id: { in: hotelIds },
        room_id: { in: roomIds },
        rateplan_id: { in: rateplanIds },
        start_date: { lte: toDatabaseBusinessDate(dates[dates.length - 1]) },
        end_date: { gte: toDatabaseBusinessDate(dates[0]) },
      },
      select: { hotel_id: true, room_id: true, rateplan_id: true, start_date: true, end_date: true, received_at: true, occupancy_rates: true },
    });

    const adults = Math.max(Math.trunc(Number(plan?.total_adult || 0)), 0);
    const roomCount = Math.max(Math.trunc(Number(plan?.preferred_room_count || 1)), 1);
    const adultsPerRoom = Math.max(Math.ceil(adults / roomCount), 1);
    const occupancyKey = adultsPerRoom <= 1 ? 'SINGLE' : 'DOUBLE';
    const extraBedCount = Math.max(Math.trunc(Number(plan?.total_extra_bed || 0)), 0);
    const childWithBedCount = Math.max(Math.trunc(Number(plan?.total_child_with_bed || 0)), 0);
    const childWithoutBedCount = Math.max(Math.trunc(Number(plan?.total_child_without_bed || 0)), 0);
    const rowKey = (hotelId: number, roomId: number, rateplanId: string) => `${hotelId}|${roomId}|${rateplanId}`;
    const matchingRows = new Map<string, any[]>();
    for (const occupancy of occupancyRows || []) {
      const key = rowKey(Number(occupancy.hotel_id), Number(occupancy.room_id), String(occupancy.rateplan_id || ''));
      const list = matchingRows.get(key) || [];
      list.push(occupancy);
      matchingRows.set(key, list);
    }

    const corrected = new Map<any, any>();
    for (const identity of identities) {
      // The supplier row may carry the first plan returned (for example AP)
      // while the itinerary requests CP.  The occupancy table is authoritative
      // for the requested plan, so use that plan's row when it exists instead
      // of treating a rateConditions label as a priced CP offer.
      const coversDate = (candidate: any): boolean =>
        new Date(candidate.start_date).getTime() <= toDatabaseBusinessDate(identity.date).getTime() &&
        new Date(candidate.end_date).getTime() >= toDatabaseBusinessDate(identity.date).getTime();
      const requestedCandidates = requestedRateplanId
        ? (matchingRows.get(rowKey(identity.hotelId, identity.roomId, requestedRateplanId)) || []).filter(coversDate)
        : [];
      const originalCandidates = (matchingRows.get(rowKey(identity.hotelId, identity.roomId, identity.rateplanId)) || []).filter(coversDate);
      const sourceCandidates = requestedCandidates.length > 0 ? requestedCandidates : originalCandidates;
      const effectiveRateplanId = requestedCandidates.length > 0
        ? requestedRateplanId
        : identity.rateplanId;
      const candidates = sourceCandidates
        .sort((a: any, b: any) => new Date(b.received_at || 0).getTime() - new Date(a.received_at || 0).getTime());
      let rates: any = null;
      for (const candidate of candidates) {
        const parsed = typeof candidate.occupancy_rates === 'string' ? this.parsePayload(candidate.occupancy_rates) : candidate.occupancy_rates;
        if (parsed && Number(parsed[occupancyKey]) > 0) { rates = parsed; break; }
      }
      const row = identity.row;
      if (!rates) {
        const clearMargin = (value: any) => {
          const {
            hotelMarginPercentage: _hotelMarginPercentage,
            hotelMarginAmount: _hotelMarginAmount,
            hotelMarginStayAmount: _hotelMarginStayAmount,
            hotelMarginTotalAmount: _hotelMarginTotalAmount,
            hotelMarginBaseAmount: _hotelMarginBaseAmount,
            amountIncludesHotelMargin: _amountIncludesHotelMargin,
            pricingIncludesHotelMargin: _pricingIncludesHotelMargin,
            ...withoutMargin
          } = value || {};
          return withoutMargin;
        };
        corrected.set(row, {
          ...clearMargin(row),
          rateOptions: Array.isArray(row.rateOptions)
            ? row.rateOptions.map((option: any) => ({
                ...clearMargin(option),
                price: 0,
                pricePerNight: 0,
                totalPrice: 0,
                totalStayPrice: 0,
                totalHotelCost: 0,
              }))
            : row.rateOptions,
          price: 0,
          pricePerNight: 0,
          totalPrice: 0,
          totalStayPrice: 0,
          totalHotelCost: 0,
          isSelectable: false,
          isBookable: false,
          availabilityStatus: 'UNAVAILABLE',
          availabilityMessage: 'Hotel rate not available',
        });
        continue;
      }
      const roomRate = Number(rates[occupancyKey]);
      const extraBedRate = Number(rates.EXTRABED || rates.EXTRAADULT || 0);
      const childWithBedRate = Number(rates.CHILD_WITH_BED || 0);
      const childWithoutBedRate = Number(rates.CHILD_WITHOUT_BED || 0);
      const extraBedAmount = extraBedRate * extraBedCount;
      const childWithBedAmount = childWithBedRate * childWithBedCount;
      const childWithoutBedAmount = childWithoutBedRate * childWithoutBedCount;
      const rawTotal = roomRate * roomCount + extraBedAmount + childWithBedAmount + childWithoutBedAmount;
      const planLabel = requestedCandidates.length > 0 ? requestedMealPlanCode : null;
      const replaceRateplan = (value: unknown): string => String(value || '').replace(
        /(?:AP|MAP|CP|EP)_PLAN/i,
        effectiveRateplanId,
      );
      const correctedRateOptions = Array.isArray(row.rateOptions)
        ? row.rateOptions.map((option: any) => {
            const {
              hotelMarginPercentage: _hotelMarginPercentage,
              hotelMarginAmount: _hotelMarginAmount,
              hotelMarginStayAmount: _hotelMarginStayAmount,
              hotelMarginTotalAmount: _hotelMarginTotalAmount,
              hotelMarginBaseAmount: _hotelMarginBaseAmount,
              amountIncludesHotelMargin: _amountIncludesHotelMargin,
              pricingIncludesHotelMargin: _pricingIncludesHotelMargin,
              ...optionWithoutMargin
            } = option || {};
            const optionReference = String(option?.rateOptionId || option?.rate_option_id || option?.bookingCode || '').trim();
            const optionMatch = optionReference.match(/(?:axisrooms:|AX-)([^:|-]+)[:|-]([^:|-]+)[:|-]([^:|-]+)/i);
            const optionRateplan = String(option?.rateplanId || option?.ratePlanId || option?.rateplan_id || optionMatch?.[3] || '').trim();
            if (optionRateplan !== identity.rateplanId) return optionWithoutMargin;
            return {
              ...optionWithoutMargin,
              ...(planLabel ? {
                mealPlan: planLabel,
                mealPlanCode: planLabel,
                rateplanId: effectiveRateplanId,
                rateOptionId: replaceRateplan(option.rateOptionId || option.rate_option_id),
                bookingCode: replaceRateplan(option.bookingCode || option.booking_code),
                searchReference: replaceRateplan(option.searchReference || option.search_reference),
              } : {}),
              basePricePerNight: roomRate,
              baseHotelCost: roomRate * roomCount,
              baseTotalPrice: roomRate * roomCount,
              roomRate,
              totalRoomCost: roomRate * roomCount,
              extraBedCount,
              price: rawTotal,
              pricePerNight: rawTotal,
              totalPrice: rawTotal,
              totalStayPrice: rawTotal,
              totalHotelCost: rawTotal,
              extraBedRate,
              extraBedAmount,
              childWithBedCount,
              childWithBedRate,
              childWithBedAmount,
              childWithoutBedCount,
              childWithoutBedRate,
              childWithoutBedAmount,
              priceSource: 'DATABASE',
            };
          })
        : row.rateOptions;
      corrected.set(row, {
        ...(() => {
          const {
            hotelMarginPercentage: _hotelMarginPercentage,
            hotelMarginAmount: _hotelMarginAmount,
            hotelMarginStayAmount: _hotelMarginStayAmount,
            hotelMarginTotalAmount: _hotelMarginTotalAmount,
            hotelMarginBaseAmount: _hotelMarginBaseAmount,
            amountIncludesHotelMargin: _amountIncludesHotelMargin,
            pricingIncludesHotelMargin: _pricingIncludesHotelMargin,
            ...rowWithoutMargin
          } = row;
          return rowWithoutMargin;
        })(),
        ...(planLabel ? {
          mealPlan: planLabel,
          mealPlanCode: planLabel,
          rateplanId: effectiveRateplanId,
          rateOptionId: replaceRateplan(row.rateOptionId || row.rate_option_id),
          bookingCode: replaceRateplan(row.bookingCode || row.booking_code),
          searchReference: replaceRateplan(row.searchReference || row.search_reference),
        } : {}),
        basePricePerNight: roomRate,
        baseHotelCost: roomRate * roomCount,
        baseTotalPrice: roomRate * roomCount,
        roomRate,
        totalRoomCost: roomRate * roomCount,
        extraBedCount,
        price: rawTotal,
        pricePerNight: rawTotal,
        totalPrice: rawTotal,
        totalStayPrice: rawTotal,
        totalHotelCost: rawTotal,
        extraBedRate,
        extraBedAmount,
        childWithBedCount,
        childWithBedRate,
        childWithBedAmount,
        childWithoutBedCount,
        childWithoutBedRate,
        childWithoutBedAmount,
        rateOptions: correctedRateOptions,
        priceSource: 'DATABASE',
        isSelectable: true,
        isBookable: true,
        availabilityStatus: 'AVAILABLE',
        availabilityMessage: null,
      });
    }
    return (rows || []).map((row: any) => corrected.get(row) || row);
  }

  /**
   * Keep the group-scoped automatic recommendation separate from the
   * group-neutral shared inventory used by the manual hotel picker.
   */
  private extractAuthoritativeRecommendationRows(response: any): any[] {
    const nestedRows = Array.isArray(response?.hotelAvailability?.authoritativeRecommendationRows)
      ? response.hotelAvailability.authoritativeRecommendationRows
      : [];
    const legacyRows = Array.isArray(response?.hotels) ? response.hotels : [];
    const isAuthoritativeRow = (row: any): boolean => {
      const groupType = Number(row?.groupType || row?.group_type || 0);
      return groupType >= 1 && groupType <= 4 && (
        row?.authoritativeRecommendation === true ||
        row?.autoSelectionCandidate === true
      );
    };
    // `hotelAvailability.authoritativeRecommendationRows` is the grouped
    // logical-stay output.  `response.hotels` is a legacy/shared-pane
    // projection and can contain raw route-night rows with the same
    // authoritative flags.  Merging both sources makes the reconciliation
    // stage process unrelated candidates and can drop a valid group (most
    // visibly, Group 2 on the second night of a continuous stay).
    // Prefer the explicit logical rows as one source of truth; only use the
    // legacy array when the response predates that field entirely.
    const rows = nestedRows.some(isAuthoritativeRow) ? nestedRows : legacyRows;
    const seen = new Set<string>();
    return rows.filter((row: any) => {
      const groupType = Number(row?.groupType || row?.group_type || 0);
      const identity = `${groupType}|${row?.itineraryRouteId || row?.routeId || ''}|${row?.rateOptionId || row?.bookingCode || row?.searchReference || ''}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return isAuthoritativeRow(row);
    });
  }

  /**
   * Route edits may retain a route ID while changing its calendar date. An
   * active selection from the previous route version must not remain eligible
   * for totals or block auto-selection of the current option.
   */
  private async removeStaleSelectionVersions(tx: any, planId: number): Promise<void> {
    const routeModel = tx?.dvi_itinerary_route_details;
    const selectionModel = tx?.dvi_itinerary_plan_hotel_details;
    if (!routeModel?.findMany || !selectionModel?.findMany || !selectionModel?.update || !planId) return;

    const routes = await routeModel.findMany({
      where: { itinerary_plan_ID: planId, deleted: 0 },
      select: { itinerary_route_ID: true, itinerary_route_date: true },
    });
    const routeDateById = new Map<number, string>();
    for (const route of routes || []) {
      const routeId = Number(route?.itinerary_route_ID || 0);
      const date = this.toDateOnly(route?.itinerary_route_date);
      if (routeId > 0 && date) routeDateById.set(routeId, date);
    }
    if (routeDateById.size === 0) return;

    const selections = await selectionModel.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1, hotel_required: 1 },
      select: {
        itinerary_plan_hotel_details_ID: true,
        itinerary_route_id: true,
        itinerary_route_date: true,
        hotel_check_in_date: true,
        hotel_check_out_date: true,
        early_checkin: true,
        selected_price_snapshot: true,
      },
    });
    for (const selection of selections || []) {
      const routeId = Number(selection?.itinerary_route_id || 0);
      const expectedDate = routeDateById.get(routeId);
      if (!expectedDate) continue;

      const actualRouteDate = this.toDateOnly(selection?.itinerary_route_date);
      const earlyCheckIn = Number(selection?.early_checkin || 0) === 1;
      const actualHotelCheckIn = this.toDateOnly(selection?.hotel_check_in_date);
      const snapshot: any = parseHotelSelectionSnapshot(selection);
      const snapshotDate = this.toDateOnly(
        snapshot?.itineraryRouteDate ||
        snapshot?.itinerary_route_date ||
        snapshot?.checkInDate ||
        snapshot?.check_in_date ||
        snapshot?.date,
      );
      const hasRouteDateMismatch = Boolean(actualRouteDate && actualRouteDate !== expectedDate);
      const hasHotelDateMismatch = Boolean(
        !earlyCheckIn && actualHotelCheckIn && actualHotelCheckIn !== expectedDate,
      );
      const hasSnapshotDateMismatch = Boolean(
        !earlyCheckIn && snapshotDate && snapshotDate !== expectedDate,
      );
      if (!hasRouteDateMismatch && !hasHotelDateMismatch && !hasSnapshotDateMismatch) continue;

      await selectionModel.update({
        where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
        data: { status: 0, deleted: 1, updatedon: new Date() },
      });
      await tx?.dvi_itinerary_plan_hotel_room_details?.updateMany?.({
        where: { itinerary_plan_hotel_details_id: selection.itinerary_plan_hotel_details_ID, deleted: 0 },
        data: { status: 0, deleted: 1, updatedon: new Date() },
      });
    }
  }

  private getPlanMealPlanCode(plan: any): string | null {
    const explicit = inferCanonicalHotelRatePlanCode(String(plan?.meal_plan_code || ''));
    if (explicit) return explicit;
    const hasMealPlanFlags = Boolean(
      Number(plan?.meal_plan_breakfast || 0) ||
        Number(plan?.meal_plan_lunch || 0) ||
        Number(plan?.meal_plan_dinner || 0),
    );
    if (!hasMealPlanFlags) return null;
    return inferCanonicalHotelRatePlanCodeFromMealFlags(
      Number(plan?.meal_plan_breakfast || 0),
      Number(plan?.meal_plan_lunch || 0),
      Number(plan?.meal_plan_dinner || 0),
    );
  }

  private async getMapDinnerFallbackConfig(): Promise<TboMapFallbackConfig> {
    const row = await (this.prisma as any).dvi_global_settings?.findFirst?.({
      where: { deleted: 0, status: 1 },
      orderBy: { global_settings_ID: 'asc' },
      select: {
        show_ep_hotels: true,
        tbo_map_breakfast_rate: true,
        tbo_map_fallback_enabled: true,
        tbo_map_dinner_rate_3_star: true,
        tbo_map_dinner_rate_4_star: true,
        tbo_map_dinner_rate_5_star: true,
        tbo_map_lunch_rate_3_star: true,
        tbo_map_lunch_rate_4_star: true,
        tbo_map_lunch_rate_5_star: true,
      },
    });
    return {
      showEpHotels: Number(row?.show_ep_hotels ?? 0) === 1,
      enabled: Number(row?.tbo_map_fallback_enabled ?? 1) === 1,
      breakfastRate: Math.max(Number(row?.tbo_map_breakfast_rate ?? 400), 0),
      dinnerRate3Star: Math.max(Number(row?.tbo_map_dinner_rate_3_star ?? 900), 0),
      dinnerRate4Star: Math.max(Number(row?.tbo_map_dinner_rate_4_star ?? 1500), 0),
      dinnerRate5Star: Math.max(Number(row?.tbo_map_dinner_rate_5_star ?? 2500), 0),
       lunchRate3Star: Math.max(Number(row?.tbo_map_lunch_rate_3_star ?? 900), 0),
      lunchRate4Star: Math.max(Number(row?.tbo_map_lunch_rate_4_star ?? 1500), 0),
      lunchRate5Star: Math.max(Number(row?.tbo_map_lunch_rate_5_star ?? 2500), 0),
    };
  }

  private async normalizePersistedMealPlanInventory(plan: any, rows: any[], houseboatRouteIds: ReadonlySet<number> = new Set()): Promise<any[]> {
    const config = await this.getMapDinnerFallbackConfig();
    const preferredMealPlanCode = this.getPlanMealPlanCode(plan);
    const isHouseboatStay = (row: any) => houseboatRouteIds.has(Number(row.itineraryRouteId || row.routeId));
    const standardRows = rows.filter(row => row.houseboatOnly !== true);
    const houseboatRows = rows.filter(row => isHouseboatStay(row) && row.houseboatOnly === true);
    const normalized = ['CP', 'MAP'].includes(preferredMealPlanCode || '')
      ? applyMapDinnerFallbackToRows(standardRows, {
          preferredMealPlanCode,
          adultCount: Math.max(Number(plan?.total_adult || 0), 0),
          childCount: Math.max(Number(plan?.total_children || 0), 0),
          roomCount: Math.max(Number(plan?.preferred_room_count || 1), 1),
          numberOfNights: Math.max(Number(plan?.no_of_nights || 1), 1),
        }, config)
      : standardRows;
    return [...filterEpRows(normalized, Boolean(config.showEpHotels)), ...houseboatRows];
  }

  private getPlanMealPlanFlags(plan: any): { breakfast: number; lunch: number; dinner: number } {
    return {
      breakfast: Number(plan?.meal_plan_breakfast || 0) === 1 ? 1 : 0,
      lunch: Number(plan?.meal_plan_lunch || 0) === 1 ? 1 : 0,
      dinner: Number(plan?.meal_plan_dinner || 0) === 1 ? 1 : 0,
    };
  }

  private getRowMealPlanCode(row: any): string | null {
    const values = [row?.mealPlan, row?.meal_plan, row?.mealPlanCode, row?.ratePlanName];
    for (const value of values) {
      const direct = inferCanonicalHotelRatePlanCode(String(value || ''));
      if (direct) return direct;
      const fromText = inferCanonicalHotelRatePlanCodeFromMealText(String(value || ''));
      if (fromText) return fromText;
    }
    return null;
  }

  private filterRowsByMealPlan(rows: any[], preferredMealPlanCode?: string | null): any[] {
    const normalized = String(preferredMealPlanCode || '').trim().toUpperCase();
    if (!normalized) return rows;
    return rows.filter((row: any) => this.getRowMealPlanCode(row) === normalized);
  }

  /**
   * Prefer the exact requested meal plan. When MAP has no priced option, CP is
   * preferred as the automatic fallback, followed by EP. The supplier identity
   * and meal plan are persisted unchanged; a fallback is never relabelled as MAP.
   */
  private getAutoSelectionPool(
    rows: any[],
    preferredMealPlanCode?: string | null,
    _preferredMealPlanFlags?: { breakfast: number; lunch: number; dinner: number },
  ): any[] {
    const preferred = String(preferredMealPlanCode || '').trim().toUpperCase();
    if (!preferred) return rows;
    const exactMatches = this.filterRowsByMealPlan(rows, preferred);
    if (exactMatches.length > 0) return exactMatches;
    if (preferred !== 'MAP') return [];
    const cpMatches = this.filterRowsByMealPlan(rows, 'CP');
    return cpMatches.length > 0 ? cpMatches : this.filterRowsByMealPlan(rows, 'EP');
  }

  /**
   * Apply the authoritative recommendation scope without allowing a missing
   * requested MAP rate to suppress a valid CP/EP fallback. The authoritative
   * scope remains preferred whenever it contains a compatible rate; only when
   * it does not do we fall back to the complete eligible pool.
   */
  private getEffectiveAutoSelectionPool(
    allOptions: any[],
    preferredMealPlanCode?: string | null,
    preferredMealPlanFlags?: { breakfast: number; lunch: number; dinner: number },
    authoritativeOptions: any[] = [],
    authoritativeGroup = false,
  ): any[] {
    const scopedOptions = Array.isArray(authoritativeOptions) && authoritativeOptions.length > 0
      ? authoritativeOptions
      : [];
    if (scopedOptions.length === 0) {
      if (authoritativeGroup && String(preferredMealPlanCode || '').trim().toUpperCase() !== 'MAP') return [];
      if (authoritativeGroup && String(preferredMealPlanCode || '').trim().toUpperCase() === 'MAP') {
        const completeMapFallback = this.getAutoSelectionPool(
          allOptions,
          preferredMealPlanCode,
          preferredMealPlanFlags,
        );
        if (completeMapFallback.length > 0) return completeMapFallback;
        return [];
      }
      return this.getAutoSelectionPool(allOptions, preferredMealPlanCode, preferredMealPlanFlags);
    }

    const preferred = String(preferredMealPlanCode || '').trim().toUpperCase();
    if (!preferred) return scopedOptions;

    if (preferred === 'MAP') {
      const scopedMap = this.filterRowsByMealPlan(scopedOptions, 'MAP');
      if (scopedMap.length > 0) return scopedMap;

      // Prefer CP over EP even when the authoritative subset contains only
      // EP. A MAP request with no MAP rate is explicitly allowed to use the
      // available CP rate without relabelling it.
      const scopedCp = this.filterRowsByMealPlan(scopedOptions, 'CP');
      if (scopedCp.length > 0) return scopedCp;
      const completeCp = this.filterRowsByMealPlan(allOptions, 'CP');
      if (completeCp.length > 0) return completeCp;
      const scopedEp = this.filterRowsByMealPlan(scopedOptions, 'EP');
      if (scopedEp.length > 0) return scopedEp;
      const completeEp = this.filterRowsByMealPlan(allOptions, 'EP');
      if (completeEp.length > 0) return completeEp;
      return scopedOptions;
    }

    const scopedCompatible = this.getAutoSelectionPool(
      scopedOptions,
      preferredMealPlanCode,
      preferredMealPlanFlags,
    );
    if (scopedCompatible.length > 0) return scopedCompatible;

    return scopedOptions;
  }

  private decorateMealPlanAutoSelectionBlockers(
    rows: any[],
    preferredMealPlanCode?: string | null,
    selectedByRouteGroup: Map<string, any> = new Map(),
    planId = 0,
  ): any[] {
    const preferred = String(preferredMealPlanCode || '').trim().toUpperCase();
    if (!preferred || rows.length === 0) return rows;

    const rowsByStay = new Map<string, any[]>();
    for (const row of rows) {
      const key = hotelSelectionKeyFromRow(planId, row);
      rowsByStay.set(key, [...(rowsByStay.get(key) || []), row]);
    }

    const blockedStayDetails = new Map<string, { codes: string[]; message: string }>();
    for (const [key, bucket] of rowsByStay.entries()) {
      const persisted = selectedByRouteGroup.get(key);
      if (persisted && selectionOriginFromRow(persisted) === 'USER_SELECTED') continue;

      const selectableOptions = this.expandRateOptions(bucket).filter((option: any) =>
        option?.isSelectable !== false &&
        option?.isBookable !== false &&
        option?.isPlaceholder !== true,
      );
      if (selectableOptions.length === 0) continue;
      if (selectableOptions.some((option: any) => this.getRowMealPlanCode(option) === preferred)) continue;

      const codes = Array.from(new Set(
        selectableOptions
          .map((option: any) => this.getRowMealPlanCode(option))
          .filter((code): code is string => Boolean(code)),
      )).sort();
      if (codes.length === 0) continue;
      const mealPlanFallbackApplied = preferred === 'MAP' && (codes.includes('CP') || codes.includes('EP'));
      blockedStayDetails.set(key, {
        codes,
        message: mealPlanFallbackApplied
          ? `${preferred} requested — price unavailable.`
          : `${preferred} requested — price unavailable. Select ${codes.join(' or ')} if acceptable.`,
      });
    }

    return rows.map((row: any) => {
      const details = blockedStayDetails.get(hotelSelectionKeyFromRow(planId, row));
      if (!details) return row;
      return {
        ...row,
        requestedMealPlanCode: preferred,
        availableMealPlanCodes: details.codes,
        autoSelectionBlocked: true,
        autoSelectionBlockCode: 'REQUESTED_MEAL_PLAN_PRICE_UNAVAILABLE',
        autoSelectionBlockMessage: details.message,
      };
    });
  }

  /**
   * Turn each hotel container into complete, concrete rate options for
   * reconciliation. The parent row is retained only when it has no nested
   * options; otherwise matching and persistence operate on one nested option
   * at a time so room/meal/identity/price fields cannot be mixed.
   */
  private findSharedSelectedRate(planId: number, rows: any[], selection: any): any {
    const snapshot = parseHotelSelectionSnapshot(selection);
    const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase();
    const rate = normalize(selection.selected_rate_option_id || snapshot.rateOptionId);
    if (!rate) return undefined;
    const key = hotelSelectionKey(planId, selection.itinerary_route_id, 0, selection.itinerary_route_date);
    const stayOptions = this.expandRateOptions(rows.filter((row) => hotelSelectionKeyFromRow(planId, row) === key));
    return stayOptions.find((option) => {
      const room = normalize(option.roomType || option.roomTypeName);
      const meal = inferCanonicalHotelRatePlanCode(option.mealPlan || option.mealPlanCode);
      return [option.rateOptionId, option.rate_option_id, option.searchReference, option.bookingCode].some((id) => normalize(id) === rate) &&
        option.isSelectable !== false && option.completeStayBookable !== false && hotelCardPayableAmount(option) > 0 &&
        room === normalize(snapshot.roomType || selection.room_type) &&
        meal !== null && meal === inferCanonicalHotelRatePlanCode(String(snapshot.mealPlan || selection.meal_plan || '')) &&
        hotelPropertyMatchesSelection(selection, option);
    });
  }

  private expandRateOptions(rows: any[]): any[] {
    return (Array.isArray(rows) ? rows : []).flatMap((row: any) => {
      const nested = Array.isArray(row?.rateOptions) ? row.rateOptions : [];
      if (nested.length === 0) return [row];
      return nested.map((option: any) => {
        const expanded = {
          ...row,
          ...option,
        provider: option?.provider || row?.provider,
        canonicalHotelId: option?.canonicalHotelId ?? row?.canonicalHotelId,
        hotelId: option?.hotelId ?? row?.hotelId,
        hotelCode: option?.hotelCode || row?.hotelCode || row?.providerHotelCode,
        hotelName: option?.hotelName || row?.hotelName,
        roomType: option?.roomType || option?.roomTypeName || row?.roomType,
        roomTypeName: option?.roomTypeName || option?.roomType || row?.roomTypeName,
        roomTypeId: option?.roomTypeId ?? option?.room_type_id ?? row?.roomTypeId,
        mealPlan: option?.mealPlan || option?.mealPlanCode || row?.mealPlan,
        rateOptionId: option?.rateOptionId || option?.rate_option_id || row?.rateOptionId || row?.rate_option_id || row?.rateId,
        optionKey: option?.optionKey || option?.option_key || row?.optionKey || row?.option_key,
        roomId: option?.roomId || option?.room_id,
        rateId: option?.rateId || option?.rate_id || row?.rateId || row?.rate_id,
        bookingCode: option?.bookingCode || row?.bookingCode,
        searchReference: option?.searchReference || row?.searchReference,
        };
        // Recommendation markers belong to the concrete selected rate, not
        // to every nested offer in a hotel card. Preserve the authoritative
        // marker only when this nested option is the generated winner; this
        // prevents expandRateOptions() from turning a valid winner into a
        // generic option (or marking every sibling as the winner).
        if (row?.autoSelectionCandidate === true &&
          this.autoSelectionIdentityMatches(expanded, row.autoSelectionIdentity)) {
          expanded.autoSelectionCandidate = true;
          expanded.autoSelectionIdentity = row.autoSelectionIdentity;
        } else if (option?.autoSelectionCandidate !== undefined) {
          expanded.autoSelectionCandidate = option.autoSelectionCandidate;
          expanded.autoSelectionIdentity = option.autoSelectionIdentity ?? null;
        } else {
          expanded.autoSelectionCandidate = false;
          expanded.autoSelectionIdentity = null;
        }
        expanded.authoritativeRecommendation = option?.authoritativeRecommendation ?? row?.authoritativeRecommendation;
        return expanded;
      });
    });
  }

  private async ensureAutoSelections(
    tx: any,
    planId: number,
    rows: any[],
    searchRunId: string,
    createdBy: number,
    allowOfflineAutoSelection = true,
    eligibleRouteIds?: Set<number>,
    preferredMealPlanCode?: string | null,
    preferredMealPlanFlags?: { breakfast: number; lunch: number; dinner: number },
    routes: any[] = [],
    houseboatPreferences: ReadonlyMap<number, boolean> = new Map(),
  ): Promise<void> {
    if (!tx?.dvi_itinerary_plan_hotel_details?.findMany || !tx?.dvi_itinerary_plan_hotel_details?.create) return;

    const globalSettings = tx?.dvi_global_settings?.findFirst
      ? await tx.dvi_global_settings.findFirst({
          where: { deleted: 0, status: 1 },
          orderBy: { global_settings_ID: 'asc' },
          select: { hotel_margin: true },
        })
      : null;
    const defaultHotelMarginPercentage = Math.max(
      Number(globalSettings?.hotel_margin ?? process.env.HOTEL_MARGIN ?? 0),
      0,
    );
    const planModel = tx?.dvi_itinerary_plan_details?.findUnique
      ? tx.dvi_itinerary_plan_details
      : this.prisma?.dvi_itinerary_plan_details;
    const plan = planModel?.findUnique
      ? await planModel.findUnique({
          where: { itinerary_plan_ID: Number(planId) },
          select: {
            total_adult: true,
            preferred_room_count: true,
            total_child_with_bed: true,
            total_child_without_bed: true,
            total_extra_bed: true,
          } as any,
        })
      : null;

    // A hotel is not a valid automatic choice when the itinerary requests a
    // paid supplement but the selected rate does not provide that price. In
    // that case the hotel may have rooms, but it cannot fulfil this booking
    // request. Keep this rule in the backend so reset/rebuild cannot persist
    // a restricted hotel merely because its base room price is lowest.
    const isAuthoritativeAutoSelectionCandidate = (row: any): boolean => {
      const snapshot = parseHotelSelectionSnapshot(row) as any;
      const identity = row?.autoSelectionIdentity || snapshot?.autoSelectionIdentity;
      const candidateRow = {
        ...snapshot,
        ...row,
        rateOptionId: row?.rateOptionId || row?.selected_rate_option_id || snapshot?.rateOptionId,
      };
      const authoritative = row?.authoritativeRecommendation === true ||
        snapshot?.authoritativeRecommendation === true;
      const candidate = row?.autoSelectionCandidate === true ||
        snapshot?.autoSelectionCandidate === true;
      return authoritative && candidate && this.autoSelectionIdentityMatches(candidateRow, identity);
    };

    const missingRequiredSupplementReasons = (row: any): string[] => {
      // TBO is surfaced as VSR in the UI and returns one complete payable
      // occupancy fare. Offline is manually confirmed over the phone, and
      // AxisRooms returns occupancy pricing from its ARI rows. These
      // providers must not be rejected by this generic separate-supplement
      // check; their base/date/ARI rate validation remains authoritative.
      const provider = String(row?.provider || row?.hotel_provider || '')
        .trim()
        .toLowerCase();
      if (['tbo', 'vsr', 'offline', 'axisrooms', 'ax'].includes(provider)) return [];

      const snapshot: any = parseHotelSelectionSnapshot(row);
      const hasRate = (...values: unknown[]): boolean =>
        values.some((value) => Number.isFinite(Number(value)) && Number(value) > 0);
      // The recommendation package can deliberately return a free supplement
      // as part of a complete, bookable authoritative offer. Preserve that
      // offer instead of treating its explicit zero as missing. Ordinary
      // inventory keeps the existing positive-rate requirement.
      const hasExplicitValue = (...values: unknown[]): boolean =>
        values.some((value) => value !== null && value !== undefined && value !== '' &&
          Number.isFinite(Number(value)));
      const authoritativeFreeSupplement = isAuthoritativeAutoSelectionCandidate(row);
      const reasons: string[] = [];
      const extraBedValues = [
        row?.extraBedRate,
        row?.extra_bed_rate,
        row?.extraBedAmount,
        row?.total_extra_bed_cost,
        snapshot?.extraBedRate,
        snapshot?.extra_bed_rate,
        snapshot?.extraBedAmount,
      ];
      if (Number(plan?.total_extra_bed || 0) > 0 &&
        !hasRate(...extraBedValues) &&
        !(authoritativeFreeSupplement && hasExplicitValue(...extraBedValues))) {
        reasons.push('Extra bed not available');
      }
      const childWithBedValues = [
        row?.childWithBedRate,
        row?.child_with_bed_rate,
        row?.childWithBedAmount,
        row?.total_childwith_bed_cost,
        snapshot?.childWithBedRate,
        snapshot?.child_with_bed_rate,
        snapshot?.childWithBedAmount,
      ];
      if (Number(plan?.total_child_with_bed || 0) > 0 &&
        !hasRate(...childWithBedValues) &&
        !(authoritativeFreeSupplement && hasExplicitValue(...childWithBedValues))) {
        reasons.push('Child with bed not available');
      }
      const childWithoutBedValues = [
        row?.childWithoutBedRate,
        row?.child_without_bed_rate,
        row?.childWithoutBedAmount,
        snapshot?.childWithoutBedRate,
        snapshot?.child_without_bed_rate,
        snapshot?.childWithoutBedAmount,
      ];
      if (Number(plan?.total_child_without_bed || 0) > 0 &&
        !hasRate(...childWithoutBedValues) &&
        !(authoritativeFreeSupplement && hasExplicitValue(...childWithoutBedValues))) {
        reasons.push('Child without bed not available');
      }
      return reasons;
    };

    const existing = await tx.dvi_itinerary_plan_hotel_details.findMany({
      where: { itinerary_plan_id: planId, deleted: 0, status: 1, hotel_required: 1 },
      select: {
        // Existing auto selections are updated or retired below. Keep the
        // primary key in this projection; without it Prisma receives
        // `where: { itinerary_plan_hotel_details_ID: undefined }` when a
        // duplicate recommendation is reconciled.
        itinerary_plan_hotel_details_ID: true,
        itinerary_route_id: true,
        itinerary_route_date: true,
        group_type: true,
        hotel_id: true,
        hotel_code: true,
        hotel_provider: true,
        hotel_booking_mode: true,
        hotel_approval_status: true,
        manual_confirmation_status: true,
        price_source: true,
        selection_origin: true,
        selected_rate_option_id: true,
        selected_total_price: true,
        total_hotel_cost: true,
        selected_price_snapshot: true,
      },
    });
    const removedRows = await tx.dvi_itinerary_plan_hotel_details.findMany({
      where: {
        itinerary_plan_id: planId,
        deleted: 0,
        status: 1,
        selection_origin: USER_REMOVED_SELECTION_ORIGIN,
      },
      select: {
        itinerary_route_id: true,
        group_type: true,
        selected_price_snapshot: true,
      },
    });
    const removedRouteGroups = new Set<string>();
    removedRows.forEach((row: any) => {
      const groupType = Number(row?.group_type || 0);
      const snapshot = parseHotelSelectionSnapshot(row) as Record<string, any>;
      const routeIds = Array.from(new Set([
        Number(row?.itinerary_route_id || 0),
        ...(Array.isArray(snapshot.removedRouteIds) ? snapshot.removedRouteIds : []),
      ].map(Number).filter((routeId) => routeId > 0)));
      routeIds.forEach((routeId) => {
        removedRouteGroups.add(`${groupType}|${routeId}`);
      });
    });
    const heldSelectionIds = await this.getHeldSelectionIds(tx, planId);
    const isProtected = (row: any) => isProtectedHotelSelection(row) ||
      heldSelectionIds.has(Number(row.itinerary_plan_hotel_details_ID)) ||
      selectionOriginFromRow(row) === 'USER_SELECTED';
    const splitWaitingForExistingSelection = new Set<string>();
    for (const row of rows) {
      const stay = row.tboMultiBatchStay;
      if (!stay || !isFreshTboMultiBatchStay(stay)) continue;
      if (existing.some((selection: any) => Number(selection.group_type) === Number(row.groupType) &&
        stay.routeIds.includes(Number(selection.itinerary_route_id)))) {
        stay.routeIds.forEach((id: number) => splitWaitingForExistingSelection.add(`${Number(row.groupType)}|${id}`));
      }
    }
    const optionsByKey = new Map<string, any[]>();
    const traceEnabled = String(process.env.HOTEL_RECOMMENDATION_TRACE || '').trim() === 'true';
    const traceCandidateRejections: any[] = [];
    // Supplier hotel containers may expose the visible/default meal plan on
    // the parent row while the requested MAP/CP/AP variants live in
    // `rateOptions`. Automatic persistence must select a concrete nested rate,
    // not reject the whole hotel because only the parent's label was checked.
    for (const rawRow of this.expandRateOptions(rows)) {
      const authoritativeParentRouteId = Number(rawRow?.authoritativeParentRouteId || 0);
      const authoritativeRouteIds = Array.isArray(rawRow?.authoritativeRouteIds)
        ? rawRow.authoritativeRouteIds.map(Number).filter((value: number) => value > 0)
        : [];
      // An authoritative recommendation represents one validated logical
      // stay. Persist it once at its parent route with all covered routes
      // retained in the snapshot; treating each projected route-night as an
      // independent recommendation loses the continuous-stay selection.
      const row = !rawRow.tboMultiBatchStay && authoritativeParentRouteId > 0 && authoritativeRouteIds.length > 0
        ? {
            ...rawRow,
            itineraryRouteId: authoritativeParentRouteId,
            routeId: authoritativeParentRouteId,
            date: rawRow.date || rawRow.authoritativeCheckInDate || rawRow.checkInDate,
            checkInDate: rawRow.authoritativeCheckInDate || rawRow.checkInDate || rawRow.date,
            checkOutDate: rawRow.authoritativeCheckOutDate || rawRow.checkOutDate,
            routeIds: authoritativeRouteIds.length > 0 ? authoritativeRouteIds : rawRow.routeIds,
          }
        : rawRow;
      const rowProvider = String(row?.provider || row?.hotel_provider || '').trim().toLowerCase();
      const rowDate = String(row?.date || row?.checkInDate || row?.itineraryRouteDate || '').slice(0, 10);
      const isEarlyArrivalStay = row.authoritativeCheckInDate && row.authoritativeCheckInDate < rowDate;
      const routeNight = rowProvider === 'offline' && !isEarlyArrivalStay && Array.isArray(row?.nightlyRates)
        ? row.nightlyRates.find((night: any) => String(night?.date || '').slice(0, 10) === rowDate)
        : null;
      const routeRoomCount = Math.max(Number(row?.roomCount || row?.noOfRooms || row?.total_no_of_rooms || 1), 1);
      const routePricedRow = routeNight
        ? {
            ...row,
            // Automatic selections are persisted per route/night. The offer's
            // totalStayPrice remains the continuous-stay amount, while these
            // fields must come from the matching nightlyRates entry.
            basePricePerNight: Number((Number(routeNight.baseAmount || 0) / routeRoomCount).toFixed(2)),
            baseTotalPrice: Number(routeNight.baseAmount || 0),
            baseHotelCost: Number(routeNight.baseAmount || 0),
            pricePerNight: Number(routeNight.sellAmount || 0),
            price: Number(routeNight.sellAmount || 0),
            hotelMarginAmount: Number(routeNight.marginAmount || 0),
          }
        : row;
      const canonicalHotelId = this.persistedHotelId(routePricedRow);
      const routeId = Number(routePricedRow.itineraryRouteId || routePricedRow.routeId || 0);
      const groupType = Number(routePricedRow.groupType || 0);
      if (!matchesHouseboatPreference(routePricedRow, houseboatPreferences.get(routeId))) continue;
      if (routePricedRow.tboMultiBatchStay && (
        !isFreshTboMultiBatchStay(routePricedRow.tboMultiBatchStay) ||
        routePricedRow.tboMultiBatchStay.routeIds.some((id: number) =>
          removedRouteGroups.has(`${groupType}|${id}`) || removedRouteGroups.has(`0|${id}`) ||
          (eligibleRouteIds && !eligibleRouteIds.has(id)))
      )) continue;
      if (eligibleRouteIds && !eligibleRouteIds.has(routeId)) continue;
      if (removedRouteGroups.has(`${groupType}|${routeId}`) || removedRouteGroups.has(`0|${routeId}`)) continue;
      const approvalRequired = routePricedRow.requiresHotelApproval === true ||
        String(routePricedRow.requiresHotelApproval || '').trim().toLowerCase() === 'true' ||
        String(routePricedRow.availabilityStatus || '').trim().toUpperCase() === 'OFFLINE_APPROVAL_REQUIRED' ||
        String(routePricedRow.bookingMode || '').trim().toUpperCase() === 'MANUAL_APPROVAL';
      const approvalCandidate = routePricedRow.isBookable === false && approvalRequired && routePricedRow.isSelectable !== false;
      const candidate = routePricedRow?.autoSelectionCandidate === true || routePricedRow?.autoSelectionIdentity;
      const authoritativeUnavailable = routePricedRow.authoritativeRecommendation === true &&
        String(routePricedRow.autoSelectionStatus || routePricedRow.selectionStatus || '').trim().toUpperCase() === 'UNAVAILABLE';
      const rejectionReasons = [
        !canonicalHotelId && !this.hasSupplierIdentity(routePricedRow) ? 'missing-identity' : '',
        !routeId ? 'missing-route' : '',
        !groupType ? 'missing-group' : '',
        authoritativeUnavailable ? 'authoritative-selection-unavailable' : '',
        routePricedRow.isBookable === false && !approvalCandidate ? 'not-bookable' : '',
        routePricedRow.isSelectable === false ? 'not-selectable' : '',
        ...missingRequiredSupplementReasons(routePricedRow),
      ].filter(Boolean);
      if (rejectionReasons.length > 0) {
        if (traceEnabled && candidate && [11275, 11276].includes(routeId)) {
          traceCandidateRejections.push({
            provider: routePricedRow?.provider,
            hotelName: routePricedRow?.hotelName,
            routeId,
            groupType,
            rejectionReasons,
            isBookable: routePricedRow?.isBookable,
            isSelectable: routePricedRow?.isSelectable,
            autoSelectionIdentity: routePricedRow?.autoSelectionIdentity,
          });
        }
        continue;
      }
      const key = hotelSelectionKeyFromRow(planId, routePricedRow);
      const bucket = optionsByKey.get(key) || [];
      bucket.push({ ...routePricedRow, canonicalHotelId });
      optionsByKey.set(key, bucket);
    }

    const isValidAuthoritativeOption = (option: any): boolean => {
      const payableAmount = Number(
        option?.totalStayPrice ??
        option?.totalPrice ??
        option?.totalHotelCost ??
        option?.totalAmountAfterTax ??
        option?.totalAmount ??
        option?.price ??
        option?.pricePerNight ??
        0,
      );
      return option?.authoritativeRecommendation === true &&
      option?.autoSelectionCandidate === true &&
      option?.isSelectable !== false &&
      option?.isBookable !== false &&
      Number.isFinite(payableAmount) &&
      payableAmount > 0 &&
      this.autoSelectionIdentityMatches(option, option.autoSelectionIdentity);
    };
    const fallbackGroupsFor = (groupType: number): number[] => groupType === 1
      ? [2]
      : groupType === 2
        ? [1]
        : groupType === 3
          ? [2, 1]
          : [3, 2, 1];
    const optionsForRouteAndGroup = (routeId: number, groupType: number): any[] =>
      Array.from(optionsByKey.values()).flat().filter((option: any) =>
        Number(option?.groupType || option?.group_type || 0) === groupType &&
        Number(option?.itineraryRouteId || option?.routeId || 0) === routeId,
      );
    const attemptedAuthoritativeRouteIdsByGroup = new Map<number, Set<number>>();
    for (const rawRow of rows || []) {
      const groupType = Number(rawRow?.groupType || rawRow?.group_type || 0);
      const isAuthoritativeAttempt = rawRow?.authoritativeRecommendation === true ||
        rawRow?.autoSelectionCandidate === true ||
        Boolean(rawRow?.autoSelectionIdentity);
      const routeId = Number(
        rawRow?.authoritativeParentRouteId ||
        rawRow?.itineraryRouteId ||
        rawRow?.routeId ||
        0,
      );
      if (!isAuthoritativeAttempt || groupType <= 0 || routeId <= 0) continue;
      const routeIds = attemptedAuthoritativeRouteIdsByGroup.get(groupType) || new Set<number>();
      routeIds.add(routeId);
      attemptedAuthoritativeRouteIdsByGroup.set(groupType, routeIds);
    }

    // Recommendation generation normally emits every group. When a provider
    // candidate is rejected after pricing, however, it can leave no usable
    // row for a later group at all. Materialize only the documented prior
    // group fallback from another authoritative option for the same route;
    // never copy generic shared inventory here.
    for (const targetGroup of [1, 2, 3, 4]) {
      const attemptedRouteIds = attemptedAuthoritativeRouteIdsByGroup.get(targetGroup);
      if (!attemptedRouteIds || attemptedRouteIds.size === 0) continue;
      const fallbackGroups = fallbackGroupsFor(targetGroup);
      const sourceOptions = fallbackGroups.flatMap((sourceGroup) =>
        Array.from(optionsByKey.values()).flat().filter((option: any) =>
          Number(option?.groupType || option?.group_type || 0) === sourceGroup &&
          isValidAuthoritativeOption(option),
        ),
      );
      const sourceRouteIds = Array.from(new Set(sourceOptions.map((option: any) =>
        Number(option?.itineraryRouteId || option?.routeId || 0),
      ).filter((routeId: number) => routeId > 0)));

      for (const routeId of sourceRouteIds) {
        if (!attemptedRouteIds.has(routeId)) continue;
        if (removedRouteGroups.has(`${targetGroup}|${routeId}`) || removedRouteGroups.has(`0|${routeId}`)) continue;
        if (optionsForRouteAndGroup(routeId, targetGroup).some(isValidAuthoritativeOption)) continue;
        const fallback = fallbackGroups
          .map((sourceGroup) => sourceOptions.find((option: any) =>
            Number(option?.groupType || option?.group_type || 0) === sourceGroup &&
            Number(option?.itineraryRouteId || option?.routeId || 0) === routeId,
          ))
          .find(Boolean);
        if (!fallback) continue;

        const fallbackGroup = Number(fallback.groupType || fallback.group_type || 0);
        const repaired = {
          ...fallback,
          groupType: targetGroup,
          group_type: targetGroup,
          itineraryRouteId: routeId,
          routeId,
          autoSelectionFallbackFromGroup: fallbackGroup,
          recommendationFallbackReason:
            `Reused from recommendation group ${fallbackGroup} because no usable authoritative hotel remained for this stay.`,
        };
        const key = hotelSelectionKeyFromRow(planId, repaired);
        const bucket = optionsByKey.get(key) || [];
        bucket.push(repaired);
        optionsByKey.set(key, bucket);
      }
    }

    if (traceEnabled) {
      const targetRows = rows.filter((row: any) =>
        [11275, 11276].includes(Number(row?.routeId || row?.itineraryRouteId || 0)),
      );
      this.logger.log('[HOTEL_RECOMMENDATION_TRACE] ensureAutoSelections-input', {
        rows: rows.length,
        targetRows: targetRows.length,
        targetByGroup: targetRows.reduce((counts: Record<string, number>, row: any) => {
          const group = String(Number(row?.groupType || row?.group_type || 0));
          counts[group] = (counts[group] || 0) + 1;
          return counts;
        }, {}),
        targetSelectable: targetRows.filter((row: any) => row?.isSelectable !== false && row?.isBookable !== false).length,
        optionBuckets: optionsByKey.size,
        targetOptionBuckets: Array.from(optionsByKey.entries()).filter(([key]) => /11275|11276/.test(key)).map(([key, values]) => ({ key, count: values.length })),
        targetOptionSamples: Array.from(optionsByKey.entries()).filter(([key]) => /11275|11276/.test(key)).slice(0, 2).map(([key, values]) => ({
          key,
          samples: values.slice(0, 3).map((value: any) => ({
            provider: value.provider,
            hotelName: value.hotelName,
            groupType: value.groupType,
            authoritativeRecommendation: value.authoritativeRecommendation,
            autoSelectionCandidate: value.autoSelectionCandidate,
            autoSelectionIdentity: value.autoSelectionIdentity,
            autoSelectionIdentityKeys: value.autoSelectionIdentity ? Object.keys(value.autoSelectionIdentity) : [],
          })),
        })),
        candidateRejections: traceCandidateRejections.slice(0, 32),
      });
    }

    // Once the recommendation service has produced authoritative grouped
    // candidates, this method is only a persistence guard. The explicit
    // prior-group repair above is the sole permitted cross-group fallback;
    // generic shared inventory is never promoted automatically.
    const hasAuthoritativeRecommendations = Array.from(optionsByKey.values()).some((bucket) =>
      bucket.some((option: any) =>
        option.authoritativeRecommendation === true &&
        option.autoSelectionCandidate === true &&
        this.autoSelectionIdentityMatches(option, option.autoSelectionIdentity),
      ),
    );

    // The inventory is shared by all recommendation groups, but automatic
    // selections must be distinct within a route. Existing manual/protected
    // selections are reserved first. Duplicate AUTO_SELECTED rows from an
    // older snapshot are retired so the next pass can fill that group with
    // the next unused hotel (or leave it unavailable when none remains).
    const reservedHotelIdsByRoute = new Map<number, Set<string>>();
    // A continuous stay must keep the same property within a recommendation
    // group when that property is available on every night. Route-level keys
    // are still used for persistence, but this map prevents night 2 from
    // switching to another property merely because its nightly price is lower.
    const selectedPropertyByStayGroup = new Map<string, string>();
    // Supplier rows can lose logical-stay metadata when flattened into
    // route/night rows. Derive consecutive same-destination stays from the
    // itinerary routes so a selected property is reused on every available
    // night, while the group type continues to preserve recommendation
    // diversity.
    const stayRouteIdsByRoute = new Map<number, number[]>();
    const stayCityByRouteId = await this.resolveStayCityByRouteId(routes, tx);
    const orderedStayRoutes = (routes || [])
      .map((route: any) => ({
        id: Number(route?.itinerary_route_ID || route?.itineraryRouteId || 0),
        date: this.toDateOnly(route?.itinerary_route_date || route?.date),
        destination: stayCityByRouteId.get(Number(route?.itinerary_route_ID || route?.itineraryRouteId || 0)) || '',
        prefer_houseboats: route?.prefer_houseboats === true,
      }))
      .filter((route: any) => route.id > 0 && route.date && route.destination);
    let currentStayRoutes: any[] = [];
    for (const route of orderedStayRoutes) {
      const previousRoute = currentStayRoutes[currentStayRoutes.length - 1];
      const previousTime = previousRoute ? Date.parse(`${previousRoute.date}T00:00:00Z`) : NaN;
      const routeTime = Date.parse(`${route.date}T00:00:00Z`);
      const isConsecutiveSameDestination = Boolean(
        previousRoute &&
        sameHouseboatPreference(previousRoute, route) &&
        previousRoute.destination === route.destination &&
        Number.isFinite(previousTime) &&
        Number.isFinite(routeTime) &&
        routeTime - previousTime === 24 * 60 * 60 * 1000,
      );
      if (!isConsecutiveSameDestination) currentStayRoutes = [];
      currentStayRoutes.push(route);
      const stayRouteIds = currentStayRoutes.map((stayRoute: any) => stayRoute.id);
      for (const stayRoute of currentStayRoutes) {
        stayRouteIdsByRoute.set(stayRoute.id, stayRouteIds);
      }
    }
    const hotelIdentity = (option: any): string => {
      const canonicalId = Number(option?.canonicalHotelId || option?.hotelId || 0);
      if (canonicalId > 0) return `id:${canonicalId}`;
      const name = String(option?.hotelName || '').trim().toLowerCase();
      const normalizedName = name.replace(/[^a-z0-9]+/g, '');
      if (normalizedName) return `name:${normalizedName}`;
      const provider = String(option?.provider || '').trim().toLowerCase();
      const code = String(option?.hotelCode || option?.providerHotelCode || option?.hotel_code || '').trim().toLowerCase();
      return `property:${provider}:${code}`;
    };
    const continuousStayGroupKey = (option: any): string => {
      const routeIds = [
        ...(Array.isArray(option?.authoritativeRouteIds) ? option.authoritativeRouteIds : []),
        ...(Array.isArray(option?.completeStayRouteIds) ? option.completeStayRouteIds : []),
        ...(Array.isArray(option?.hotelStayCompleteStayRouteIds) ? option.hotelStayCompleteStayRouteIds : []),
      ].map(Number).filter((id: number) => id > 0);
      const primaryRouteId = Number(option?.itineraryRouteId || option?.routeId || 0);
      if (routeIds.length === 0 && primaryRouteId > 0) routeIds.push(primaryRouteId);
      if (primaryRouteId > 0) routeIds.push(...(stayRouteIdsByRoute.get(primaryRouteId) || []));
      const groupType = Number(option?.groupType || option?.group_type || 0);
      return `${groupType}|${[...new Set(routeIds)].sort((a, b) => a - b).join(',')}`;
    };
    const existingKeys = new Set<string>();
    const isLegacyHotelEnginePlaceholder = (row: any): boolean => {
      const snapshot = parseHotelSelectionSnapshot(row);
      const provider = String(row?.hotel_provider || snapshot.provider || '').trim();
      const providerCode = String(
        row?.hotel_code || snapshot.providerHotelCode || snapshot.hotelCode || '',
      ).trim();
      const hasRateIdentity = Boolean(
        row?.selected_rate_option_id ||
        row?.rate_option_id ||
        snapshot.rateOptionId ||
        snapshot.rateId ||
        snapshot.bookingCode ||
        snapshot.searchReference,
      );

      // hotel-engine creates legacy local rows as scaffolding while it
      // rebuilds the supplier snapshot. They have only a local hotel_id and
      // no supplier/rate identity, so they must not reserve a recommendation
      // key or prevent the fresh availability result from being persisted.
      return Number(row?.hotel_id || 0) > 0 &&
        !provider &&
        !providerCode &&
        !hasRateIdentity &&
        !row?.selected_price_snapshot;
    };
    const reserveExisting = (row: any): void => {
      const routeId = Number(row?.itinerary_route_id || 0);
      if (!routeId) return;
      if (!hasCommercialHotelIdentity(row)) return;
      const bucket = reservedHotelIdsByRoute.get(routeId) || new Set<string>();
      const identity = hotelIdentity(row);
      if (identity !== 'property::') bucket.add(identity);
      reservedHotelIdsByRoute.set(routeId, bucket);
      existingKeys.add(hotelSelectionKeyFromRow(planId, row));
    };
    const retireExisting = async (row: any): Promise<void> => {
      if (tx.dvi_itinerary_plan_hotel_details?.update) {
        await tx.dvi_itinerary_plan_hotel_details.update({
          where: { itinerary_plan_hotel_details_ID: row.itinerary_plan_hotel_details_ID },
          data: { status: 0, deleted: 1, updatedon: new Date() },
        });
      }
      if (tx.dvi_itinerary_plan_hotel_room_details?.updateMany) {
        await tx.dvi_itinerary_plan_hotel_room_details.updateMany({
          where: { itinerary_plan_hotel_details_id: row.itinerary_plan_hotel_details_ID, deleted: 0 },
          data: { status: 0, deleted: 1, updatedon: new Date() },
        });
      }
    };
    const isUnusableAutomaticRow = (row: any): boolean => {
      const snapshot = parseHotelSelectionSnapshot(row) as Record<string, any>;
      const amount = [
        row?.selected_total_price,
        row?.total_hotel_cost,
        snapshot.totalPrice,
        snapshot.totalStayPrice,
        snapshot.totalHotelCost,
      ].map(Number).find((value) => Number.isFinite(value) && value > 0) || 0;
      const availability = String(snapshot.availabilityStatus || row?.availability_status || '').trim().toUpperCase();
      return amount <= 0 || snapshot.isSelectable === false ||
        ['UNAVAILABLE', 'NO_AVAILABILITY', 'NO_SUPPLIER_AVAILABILITY', 'STALE', 'RESTRICTED', 'NOT_BOOKABLE']
          .includes(availability);
    };

    const protectedExisting = existing.filter(isProtected);
    protectedExisting.forEach(reserveExisting);

    const autoExisting = existing
      .filter((row: any) => !protectedExisting.includes(row))
      .sort((left: any, right: any) => Number(left.group_type || 0) - Number(right.group_type || 0));
    for (const row of autoExisting) {
      const routeId = Number(row?.itinerary_route_id || 0);
      const identity = hotelIdentity(row);
      const bucket = reservedHotelIdsByRoute.get(routeId) || new Set<string>();
      if (isLegacyHotelEnginePlaceholder(row)) {
        await retireExisting(row);
        continue;
      }
      if (selectionOriginFromRow(row) === 'AUTO_SELECTED' && isUnusableAutomaticRow(row)) {
        await retireExisting(row);
        continue;
      }
      if (missingRequiredSupplementReasons(row).length > 0) {
        await retireExisting(row);
        continue;
      }
      const fallbackFromGroup = Number((parseHotelSelectionSnapshot(row) as any)?.autoSelectionFallbackFromGroup || 0);
      const allowsFallbackDuplicate = Number(row?.group_type || 0) === 4 && fallbackFromGroup === 3;
      const isOnline = Boolean(row.hotel_provider) && String(row.hotel_provider).toLowerCase() !== 'offline';
      if (!isOnline && identity !== 'property::' && bucket.has(identity) && !allowsFallbackDuplicate) {
        await retireExisting(row);
        continue;
      }
      reserveExisting(row);
    }

    const orderedOptions = [...optionsByKey.entries()].sort(([leftKey], [rightKey]) => {
      const leftParts = leftKey.split('|');
      const rightParts = rightKey.split('|');
      return Number(leftParts[1] || 0) - Number(rightParts[1] || 0) ||
        Number(leftParts[2] || 0) - Number(rightParts[2] || 0) ||
        leftKey.localeCompare(rightKey);
    });
    const targetPersistenceTrace: any[] = [];
    const optionsByRoute = new Map<number, any[]>();
    for (const routeOptions of optionsByKey.values()) {
      for (const option of routeOptions) {
        const routeId = Number(option?.itineraryRouteId || option?.routeId || 0);
        const bucket = optionsByRoute.get(routeId) || [];
        bucket.push(option);
        optionsByRoute.set(routeId, bucket);
      }
    }

    for (const [key, options] of orderedOptions) {
      const isTargetPersistenceKey = /\|11275\||\|11276\|/.test(key);
      if (existingKeys.has(key)) {
        if (isTargetPersistenceKey) targetPersistenceTrace.push({ key, options: options.length, skipped: 'existing-key' });
        continue;
      }
      const optionRouteId = Number(options[0]?.itineraryRouteId || options[0]?.routeId || 0);
      const optionGroupType = Number(options[0]?.groupType || options[0]?.group_type || 0);
      if (splitWaitingForExistingSelection.has(`${optionGroupType}|${optionRouteId}`)) continue;
      if (removedRouteGroups.has(`${optionGroupType}|${optionRouteId}`) || removedRouteGroups.has(`0|${optionRouteId}`)) {
        if (isTargetPersistenceKey) targetPersistenceTrace.push({ key, options: options.length, skipped: 'user-removed' });
        continue;
      }
      const authoritativeGroup = options.some((option: any) => option.authoritativeRecommendation === true);
      const authoritativeOptions = options.filter((option: any) =>
        option.autoSelectionCandidate === true &&
        this.autoSelectionIdentityMatches(option, option.autoSelectionIdentity),
      );
      if (traceEnabled && isTargetPersistenceKey) {
        const candidates = options.filter((option: any) => option.autoSelectionCandidate === true);
        targetPersistenceTrace.push({
          key,
          candidateCount: candidates.length,
          candidateChecks: candidates.slice(0, 3).map((option: any) => ({
            hotelName: option.hotelName,
            provider: option.provider,
            rateOptionId: option.rateOptionId,
            roomType: option.roomType,
            mealPlan: option.mealPlan,
            actualIdentity: buildAutoSelectionIdentity(option),
            identity: option.autoSelectionIdentity,
            matches: this.autoSelectionIdentityMatches(option, option.autoSelectionIdentity),
          })),
        });
      }
      const selectionPool = this.getEffectiveAutoSelectionPool(
        options,
        preferredMealPlanCode,
        preferredMealPlanFlags,
        authoritativeOptions,
        authoritativeGroup,
      );
      // The recommendation engine has already applied category, meal-plan,
      // price and diversity rules. When its exact authoritative option is
      // present, persist that option unchanged; provider class must not replace
      // an exact-category offline recommendation with an unrelated live hotel.
      // Never replace an authoritative result with a provider-based fallback.
      // In particular, do not reuse a live option from another group or
      // rebind a group-neutral row inside this persistence method. If the
      // authoritative set is active, only its exact key may be persisted.
      const hasValidOfflineFallback = options.some((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() === 'offline' &&
        option?.isSelectable !== false &&
        option?.isBookable !== false &&
        option?.isPlaceholder !== true &&
        missingRequiredSupplementReasons(option).length === 0,
      );
      // Once the recommendation engine has emitted authoritative group rows,
      // a generic offline row is not a valid substitute for a missing group.
      // It belongs in shared inventory for manual selection, but persisting it
      // here would fabricate an automatic recommendation (and can make a
      // cheaper offline hotel appear selected beside a real group package).
      if (hasAuthoritativeRecommendations && authoritativeOptions.length === 0 &&
        (!hasValidOfflineFallback || options.every((option: any) =>
          String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() === 'offline' &&
          option?.authoritativeRecommendation !== true &&
          option?.autoSelectionCandidate !== true,
        ))) {
        if (isTargetPersistenceKey) targetPersistenceTrace.push({
          key,
          options: options.length,
          authoritativeOptions: authoritativeOptions.length,
          hasValidOfflineFallback,
          authoritativeGroup,
          selectionPool: selectionPool.length,
          skipped: 'missing-authoritative-recommendation',
        });
        continue;
      }
      // For non-authoritative legacy input, retain the existing provider
      // precedence, but scope it to this exact route/date/group bucket. The
      // recommendation package handles cross-group diversity; this branch
      // must not invent an offline group from generic inventory.
      const liveOptions = selectionPool.filter((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline',
      );
      // A live offer can be present in this exact route/date/group bucket
      // under another meal plan while the offline copy is the only option
      // matching the requested plan. Live inventory still has precedence,
      // but the search must remain scoped to this bucket; never borrow from
      // another recommendation group or another logical stay.
      const scopedLiveOptions = options.filter((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline' &&
        option?.isSelectable !== false &&
        option?.isBookable !== false &&
        option?.isPlaceholder !== true,
      );
      // Provider priority is stronger than price: whenever this exact
      // route/date/group bucket contains a selectable online offer, never
      // auto-select a cheaper offline catalogue row. Offline is a fallback
      // only when no online offer in the bucket can be selected.
      const isSelectableForAutoSelection = (option: any): boolean =>
        option?.isSelectable !== false &&
        option?.isBookable !== false &&
        option?.isPlaceholder !== true &&
        option?.completeStayBookable !== false &&
        missingRequiredSupplementReasons(option).length === 0;
      const selectableOnlineOptions = selectionPool.filter((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline' &&
        isSelectableForAutoSelection(option),
      );
      // Provider precedence is evaluated before meal-plan fallback. A live
      // offer in the current bucket must remain the automatic choice even
      // when the exact requested meal plan exists only in the offline
      // catalogue. The selected live offer keeps its real meal-plan fields;
      // this is a provider fallback, never a relabelling of the rate.
      const allBucketSelectableOnlineOptions = options.filter((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline' &&
        isSelectableForAutoSelection(option),
      );
      const providerPreferredOnlineOptions = selectableOnlineOptions.length > 0
        ? selectableOnlineOptions
        : allBucketSelectableOnlineOptions;
      const selectableOfflineOptions = selectionPool.filter((option: any) =>
        String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() === 'offline' &&
        isSelectableForAutoSelection(option),
      );
      const routeScopedOnlineOptions = (optionsByRoute.get(optionRouteId) || [])
        .filter((option: any) =>
          String(option?.provider || option?.hotel_provider || '').trim().toLowerCase() !== 'offline' &&
          !option.tboMultiBatchStay &&
          isSelectableForAutoSelection(option),
        )
        .map((option: any) => ({ ...option, groupType: options[0]?.groupType }));
      // An authoritative recommendation is already the result of the
      // category/meal-plan rules and must remain untouched. Otherwise prefer
      // a selectable online option in this exact bucket, then an online
      // fallback from the same continuous stay. Offline is considered only
      // after those online pools are exhausted.
      const hasMultiRouteStay = (stayRouteIdsByRoute.get(optionRouteId) || []).length > 1;
      const eligibleOptions = authoritativeOptions.length > 0
        ? selectionPool
        : providerPreferredOnlineOptions.length > 0
          ? providerPreferredOnlineOptions
          : hasMultiRouteStay && routeScopedOnlineOptions.length > 0
            ? routeScopedOnlineOptions
            : selectableOfflineOptions.length > 0
              ? selectableOfflineOptions
              : liveOptions.length > 0
                ? liveOptions
                : scopedLiveOptions.length > 0
                  ? scopedLiveOptions
                  : selectionPool;
      if (eligibleOptions.length === 0) {
        if (isTargetPersistenceKey) targetPersistenceTrace.push({
          key,
          options: options.length,
          authoritativeOptions: authoritativeOptions.length,
          authoritativeGroup,
          selectionPool: selectionPool.length,
          liveOptions: liveOptions.length,
          skipped: 'empty-eligible-pool',
        });
        continue;
      }
      const sortedOptions = [...eligibleOptions].sort((a, b) => {
        const priceDelta = this.authoritativeAutoTotal(a) - this.authoritativeAutoTotal(b);
        if (priceDelta !== 0) return priceDelta;
        // When the payable amounts tie, prefer a live AxisRooms rate over
        // the offline catalogue.  The provider must be deterministic here;
        // optionKey ordering is not a business rule and could select the
        // offline copy merely because it sorts first.
        const providerRank = (provider: unknown): number => {
          const normalized = String(provider || '').trim().toLowerCase();
          if (normalized === 'axisrooms') return 0;
          if (normalized === 'tbo') return 1;
          if (normalized === 'staah') return 2;
          if (normalized === 'offline') return 3;
          return 4;
        };
        const providerDelta = providerRank(a?.provider || a?.hotel_provider) -
          providerRank(b?.provider || b?.hotel_provider);
        if (providerDelta !== 0) return providerDelta;
        return this.optionKey(a).localeCompare(this.optionKey(b));
      });
      const routeId = Number(sortedOptions[0]?.itineraryRouteId || sortedOptions[0]?.routeId || 0);
      const reserved = reservedHotelIdsByRoute.get(routeId) || new Set<string>();
      const stayGroupKey = continuousStayGroupKey(sortedOptions[0]);
      const preferredStayProperty = selectedPropertyByStayGroup.get(stayGroupKey);
      const sameStayPropertyOptions = preferredStayProperty
        ? sortedOptions.filter((candidate: any) => hotelIdentity(candidate) === preferredStayProperty)
        : [];
      const stayPropertyOption = sameStayPropertyOptions.find((candidate: any) => !reserved.has(hotelIdentity(candidate))) ||
        sameStayPropertyOptions[0];
      const distinctOption = sortedOptions.find((candidate: any) => {
        if (!reserved.has(hotelIdentity(candidate))) return true;
        return Number(candidate.groupType || 0) === 4 &&
          Number(candidate.autoSelectionFallbackFromGroup || 0) === 3;
      });
      // Distinct properties are preferred, but diversity is not an
      // availability requirement. Sparse routes (for example one valid
      // offline hotel for a requested category fallback) must still receive
      // an authoritative selection in every recommendation group.
      let option = stayPropertyOption || distinctOption || sortedOptions[0];
      if (!option) continue;
      if (isTargetPersistenceKey) targetPersistenceTrace.push({
        key,
        options: options.length,
        authoritativeOptions: authoritativeOptions.length,
        authoritativeGroup,
        selectionPool: selectionPool.length,
        liveOptions: liveOptions.length,
        eligibleOptions: eligibleOptions.length,
        chosen: {
          provider: option.provider,
          hotelName: option.hotelName,
          routeId: option.itineraryRouteId || option.routeId,
          groupType: option.groupType,
          rateOptionId: option.rateOptionId || option.optionKey,
        },
      });
      reserved.add(hotelIdentity(option));
      reservedHotelIdsByRoute.set(routeId, reserved);
      const selectedStayGroupKey = continuousStayGroupKey(option);
      const selectedStayRouteIds = selectedStayGroupKey.split('|')[1] || '';
      if (selectedStayRouteIds.includes(',')) {
        selectedPropertyByStayGroup.set(selectedStayGroupKey, hotelIdentity(option));
      }
      if (option.tboMultiBatchStay) {
        const nights = option.tboMultiBatchStay.routeIds.map((id: number) => projectTboBatchRecommendationNight(option, id));
        const nightKeys = nights.map((night: any) => hotelSelectionKeyFromRow(planId, night));
        if (nightKeys.some((nightKey: string) => existingKeys.has(nightKey) ||
          !optionsByKey.get(nightKey)?.some(row => row.tboMultiBatchStay === option.tboMultiBatchStay))) continue;
        for (const [index, night] of nights.entries()) {
          await this.createSplitRecommendationNight(tx, planId, night, searchRunId, createdBy);
          existingKeys.add(nightKeys[index]);
        }
        continue;
      }

      const provider = String(option.provider || 'external').trim().toLowerCase();
      option = normalizeAxisRoomsChildSupplement(option, provider);
      const roomCount = Math.max(Number(option.roomCount || option.totalNoOfRooms || plan?.preferred_room_count || 1), 1);
      const tboAmountIncludesRooms = provider === 'tbo' && option.amountIncludesRoomCount === true;
      const persistedOptionHotelId = this.persistedHotelId(option);
      const hotelMaster = provider === 'axisrooms' && persistedOptionHotelId > 0 && tx?.dvi_hotel?.findUnique
        ? await tx.dvi_hotel.findUnique({
            where: { hotel_id: persistedOptionHotelId },
            select: { hotel_margin: true },
          })
        : null;
      const hotelMasterMargin = Number(hotelMaster?.hotel_margin || 0);
      const authoritativeRouteIds = Array.isArray(option?.authoritativeRouteIds)
        ? option.authoritativeRouteIds.map(Number).filter((id: number) => id > 0)
        : [];
      const authoritativeNightlyRates = authoritativeRouteIds.length > 1 && Array.isArray(option?.nightlyRates)
        ? option.nightlyRates
        : [];
      const authoritativeNightlyPayables = authoritativeNightlyRates
        .map((night: any) => Number(night?.sellAmount ?? night?.totalAmount ?? night?.pricePerNight ?? night?.price ?? 0))
        .filter((amount: number) => Number.isFinite(amount) && amount > 0);
      const hasAuthoritativeLogicalStayTotal = authoritativeRouteIds.length > 1 &&
        authoritativeNightlyPayables.length >= authoritativeRouteIds.length;
      const rawTotalPrice = hasAuthoritativeLogicalStayTotal
        ? Number(authoritativeNightlyPayables.reduce((sum: number, amount: number) => sum + amount, 0).toFixed(2))
        : hotelStayTotal(option, 1);
      const rawPricePerNight = Number(
        authoritativeNightlyPayables[0] || option.pricePerNight || option.price_per_night || option.price || rawTotalPrice,
      );
      let baseTotalPrice = provider === 'staah'
        ? Math.max(Number(
            option.baseTotalPrice ??
            option.base_total_price ??
            option.baseHotelCost ??
            option.base_hotel_cost ??
            option.totalRoomCost ??
            option.total_room_cost ??
          rawPricePerNight * roomCount,
          ), 0)
        : provider === 'offline'
          ? Math.max(Number(
              option.baseTotalPrice ??
              option.base_total_price ??
              option.baseHotelCost ??
              option.base_hotel_cost ??
              option.totalRoomCost ??
              option.total_room_cost ??
              0,
            ), 0)
          : Math.max(Number(
              option.baseTotalPrice ??
              option.base_total_price ??
          option.baseHotelCost ??
          option.base_hotel_cost ??
          option.netAmount ??
          option.net_amount ??
          option.totalStayPrice ??
          option.total_stay_price ??
          option.totalPrice ??
          option.total_price ??
          option.totalAmountAfterTax ??
          option.totalAmount ??
          option.pricePerNight ??
              option.price_per_night ??
              option.price ??
              0,
           ), 0) * (provider === 'tbo' || provider === 'vsr' ? 1 : roomCount);
      const stayCheckIn = this.toDateOnly(option.authoritativeCheckInDate);
      const includesPreviousNight = Boolean(stayCheckIn && stayCheckIn < this.toDateOnly(option.date));
      const suppliedMarginPercentage = Number(
        option.hotelMarginPercentage ?? option.hotel_margin_percentage ?? 0,
      );
      // All provider rates use the same global fallback when a hotel-specific
      // margin is absent. A zero/undefined value must not suppress the global
      // setting (this was the reason VSR/TBO rows were saved without margin).
      let marginPercentage = provider === 'axisrooms' && hotelMasterMargin > 0
        ? hotelMasterMargin
        : Math.max(
            suppliedMarginPercentage > 0
              ? suppliedMarginPercentage
              : defaultHotelMarginPercentage,
            0,
          );
      const supplementCount = (value: unknown, planValue: unknown): number => {
        const selectedCount = Number(value ?? 0);
        if (Number.isFinite(selectedCount) && selectedCount > 0) return selectedCount;
        const itineraryCount = Number(planValue ?? 0);
        return Number.isFinite(itineraryCount) && itineraryCount > 0 ? itineraryCount : 0;
      };
      let extraBed = resolveHotelSupplementPricing({
        count: supplementCount(option.extraBedCount ?? option.extra_bed_count, plan?.total_extra_bed),
        rate: option.extraBedRate ?? option.extra_bed_rate,
        amount: option.extraBedAmount ?? option.extra_bed_amount,
        cost: option.extraBedCost ?? option.totalExtraBedCost ?? option.total_extra_bed_cost,
      });
      let childWithBed = resolveHotelSupplementPricing({
        count: supplementCount(option.childWithBedCount ?? option.child_with_bed_count, plan?.total_child_with_bed),
        rate: option.childWithBedRate ?? option.child_with_bed_rate,
        amount: option.childWithBedAmount ?? option.child_with_bed_amount,
        cost: option.childWithBedCost ?? option.totalChildWithBedCost ?? option.total_childwith_bed_cost,
      });
      let childWithoutBed = resolveHotelSupplementPricing({
        count: supplementCount(option.childWithoutBedCount ?? option.child_without_bed_count, plan?.total_child_without_bed),
        rate: option.childWithoutBedRate ?? option.child_without_bed_rate,
        amount: option.childWithoutBedAmount ?? option.child_without_bed_amount,
        cost: option.childWithoutBedCost ?? option.totalChildWithoutBedCost ?? option.total_childwithout_bed_cost ?? option.extraChildAmount ?? option.extra_child_amount,
      });
      let extraBedAmount = extraBed.amount;
      let childWithBedAmount = childWithBed.amount;
      let childWithoutBedAmount = childWithoutBed.amount;
      let supplementTotal = Number((extraBedAmount + childWithBedAmount + childWithoutBedAmount).toFixed(2));
      const tboMapFallbackApplied = option.tboMapFallbackApplied === true;
      const tboMapFallbackDinnerRate = tboMapFallbackApplied
        ? Math.max(Number(option.tboMapFallbackDinnerRate || option.tboMapFallbackDinnerPerPerson || 0), 0)
        : 0;
      const tboMapFallbackDinnerPerNight = tboMapFallbackApplied
        ? Math.max(Number(option.tboMapFallbackDinnerPerNight || 0), 0)
        : 0;
      const tboMapFallbackDinnerTotal = tboMapFallbackApplied
        ? Math.max(Number(option.tboMapFallbackDinnerTotal || option.totalHotelMealPlanCost || option.hotelMealPlanCost || tboMapFallbackDinnerPerNight || 0), 0)
        : 0;
      if (tboMapFallbackApplied && tboMapFallbackDinnerTotal > 0) {
        supplementTotal = Number((supplementTotal + tboMapFallbackDinnerTotal).toFixed(2));
      }
      const offlineMealPlanCost = provider === 'offline'
        ? Math.max(Number(
            option.mealPlanBreakdown?.totalMealPlanCost ??
            option.totalHotelMealPlanCost ??
            option.hotelMealPlanCost ??
            0,
          ), 0)
        : 0;
      const offlinePricing = provider === 'offline'
        ? resolveOfflineHotelPayablePricing({
            baseTotalPrice,
            extraBedAmount,
            childWithBedAmount,
            childWithoutBedAmount,
            mealPlanCost: offlineMealPlanCost,
            marginPercentage,
          })
        : null;
      let marginBaseTotal = offlinePricing?.marginableBaseAmount ??
        Number((baseTotalPrice + supplementTotal).toFixed(2));
      let roomTaxAmount = provider === 'staah'
        ? Math.max(Number(option.totalHotelTaxAmount ?? option.taxAmount ?? 0), 0)
        : 0;
      let calculatedMargin = offlinePricing?.marginAmount ?? (baseTotalPrice > 0
        ? Number((marginBaseTotal * marginPercentage / 100).toFixed(2))
        : 0);
      // The persisted day price is calculated from the normalized cost
      // components. A supplier/API total may be a stay total, a per-room
      // amount, or an already-marked-up value, so it must not override the
      // itinerary's room/supplement/margin calculation.
      let totalPrice = offlinePricing
        ? offlinePricing.totalPrice
        : baseTotalPrice > 0
          ? Number((marginBaseTotal + roomTaxAmount + calculatedMargin).toFixed(2))
          : rawTotalPrice;
      // `selected_price_per_night` is the complete payable amount for one
      // itinerary day. The room-only per-room rate is kept in
      // basePricePerNight/roomRate and must never be written here.
      let pricePerNight = totalPrice > 0 ? totalPrice : rawPricePerNight;
      if (hasAuthoritativeLogicalStayTotal && authoritativeNightlyPayables.length > 0) {
        pricePerNight = authoritativeNightlyPayables[0];
      }

      // A VSR fallback can span several nights while its legacy scalar base
      // describes just the anchor. Save the same nightly pricing used by
      // Choose and availability previews.
      const hasNativeVsrNightBreakdown =
  (provider === 'tbo' || provider === 'vsr') &&
  authoritativeRouteIds.length > 1 &&
  !option.tboMultiBatchStay &&
  !option.tboRoomBatches?.length &&
  !option.roomTypeBreakdown?.length &&
  !tboMapFallbackApplied &&
  !includesPreviousNight &&
  supplementTotal === 0 &&
  Number(option.totalHotelMealPlanCost || 0) === 0 &&
  Number(option.hotelMealPlanCost || 0) === 0 &&
  Array.isArray(option.tboRoomNightBreakdown) &&
  option.tboRoomNightBreakdown.length > 0;

const vsrPricing =
  (provider === 'tbo' || provider === 'vsr') &&
  (tboMapFallbackApplied ||
    includesPreviousNight ||
    hasNativeVsrNightBreakdown)
        ? await this.priceVsrAvailabilityOption(
            { itinerary_route_date: option.date || option.checkInDate, selected_price_snapshot: option },
            option,
            roomCount,
            marginPercentage,
          )
        : undefined;
      if (includesPreviousNight && provider === 'tbo' && !vsrPricing) continue;
      if (vsrPricing) {
        option = vsrPricing;

        if (includesPreviousNight || hasNativeVsrNightBreakdown) {
          baseTotalPrice = option.baseTotalPrice;
        }

        if (hasNativeVsrNightBreakdown) {
          option = {
            ...option,
            roomRate: option.basePricePerNight,
            nightlyRates: option.nightlyRates.map((night: any) => ({
              ...night,
              roomRate: night.basePricePerNight,
            })),
          };
        }

        marginBaseTotal = option.hotelMarginBaseAmount;
        calculatedMargin = option.hotelMarginAmount;
        totalPrice = option.totalPrice;
        pricePerNight = option.pricePerNight;
      } else if (provider !== 'staah' && provider !== 'axisrooms' && provider !== 'offline' && baseTotalPrice > 0) {
        totalPrice = Number((marginBaseTotal + roomTaxAmount + calculatedMargin).toFixed(2));
        pricePerNight = totalPrice;
        option = {
          ...option,
          roomCount,
          totalNoOfRooms: roomCount,
          roomRate: Number((baseTotalPrice / roomCount).toFixed(2)),
          totalRoomCost: baseTotalPrice,
          basePricePerNight: Number((baseTotalPrice / roomCount).toFixed(2)),
          baseTotalPrice,
          baseHotelCost: baseTotalPrice,
          hotelMarginPercentage: marginPercentage,
          hotelMarginAmount: calculatedMargin,
          hotelMarginBaseAmount: marginBaseTotal,
          hotelMarginTotalAmount: calculatedMargin,
          tboMapFallbackApplied,
          tboMapFallbackDinnerRate,
          tboMapFallbackDinnerPerNight,
          tboMapFallbackDinnerTotal,
          hotelMealPlanCost: tboMapFallbackDinnerTotal,
          totalHotelMealPlanCost: tboMapFallbackDinnerTotal,
          pricePerNight,
          totalPrice,
          totalStayPrice: totalPrice,
          totalHotelCost: totalPrice,
        };
      }

      if (provider === 'offline' && baseTotalPrice > 0) {
        const pricing = offlinePricing || resolveOfflineHotelPayablePricing({
          baseTotalPrice,
          extraBedAmount,
          childWithBedAmount,
          childWithoutBedAmount,
          mealPlanCost: offlineMealPlanCost,
          marginPercentage,
        });
        marginBaseTotal = pricing.marginableBaseAmount;
        calculatedMargin = pricing.marginAmount;
        totalPrice = pricing.totalPrice;
        pricePerNight = totalPrice;
        option = {
          ...option,
          basePricePerNight: Number((baseTotalPrice / roomCount).toFixed(2)),
          baseTotalPrice,
          baseHotelCost: baseTotalPrice,
          extraBedCount: supplementCount(option.extraBedCount, plan?.total_extra_bed),
          extraBedRate: Number(option.extraBedRate ?? option.extra_bed_rate ?? 0),
          extraBedAmount,
          childWithBedCount: supplementCount(option.childWithBedCount, plan?.total_child_with_bed),
          childWithBedRate: Number(option.childWithBedRate ?? option.child_with_bed_rate ?? 0),
          childWithBedAmount,
          childWithoutBedCount: supplementCount(option.childWithoutBedCount, plan?.total_child_without_bed),
          childWithoutBedRate: Number(option.childWithoutBedRate ?? option.child_without_bed_rate ?? 0),
          childWithoutBedAmount,
          hotelMarginPercentage: marginPercentage,
          hotelMarginAmount: calculatedMargin,
          hotelMarginBaseAmount: pricing.subtotal,
          hotelMarginTotalAmount: calculatedMargin,
          hotelMealPlanCost: pricing.mealPlanCost,
          totalHotelMealPlanCost: pricing.mealPlanCost,
          pricePerNight,
          totalPrice,
          totalStayPrice: totalPrice,
          totalHotelCost: totalPrice,
        };
      }

      // AxisRooms occupancy rates are the authoritative room price for a
      // selected rate. The normalized supplier option can still carry an old
      // base/total pair from a previous search, so resolve the matching ARI
      // row before writing the durable hotel-detail row.
      if (provider === 'axisrooms') {
        // Occupancy rates are the only authoritative AxisRooms source.
        // Do not revive the legacy cached/base price when no rate exists.
        const axisBase = await this.resolveAxisRoomsBasePrice(tx, option, plan, roomCount);
        if (axisBase > 0) {
          // A persisted/normalized option can retain a stale flattened
          // supplement (for example 5,000) while the matching occupancy row
          // in the authoritative nightly rates contains the current DB value
          // (for example 1,500). Resolve each route's supplement from its
          // matching nightly rate before writing the selection snapshot.
          const routeDate = String(option.date || option.checkInDate || '').slice(0, 10);
          const matchingNightlyRate = normalizeAxisRoomsChildSupplement(
            authoritativeNightlyRates.find((night: any) =>
              String(night?.date || night?.itineraryRouteDate || '').slice(0, 10) === routeDate,
            ) || {},
            provider,
          );
          const readNightlyAmount = (rate: any, ...keys: string[]): number | null => {
            if (!rate || !keys.some((key) => Object.prototype.hasOwnProperty.call(rate, key))) return null;
            const value = keys.map((key) => Number(rate[key])).find((amount) => Number.isFinite(amount));
            return value === undefined ? null : Math.max(value, 0);
          };
          const nightlyExtraBedAmount = readNightlyAmount(
            matchingNightlyRate,
            'extraBedAmount', 'extra_bed_amount', 'extraBedCost', 'total_extra_bed_cost',
          );
          const nightlyChildWithBedAmount = readNightlyAmount(
            matchingNightlyRate,
            'childWithBedAmount', 'child_with_bed_amount', 'childWithBedCost', 'total_childwith_bed_cost',
          );
          const nightlyChildWithoutBedAmount = readNightlyAmount(
            matchingNightlyRate,
            'childWithoutBedAmount', 'child_without_bed_amount', 'childWithoutBedCost', 'total_childwithout_bed_cost',
          );
          if (nightlyExtraBedAmount !== null) extraBedAmount = nightlyExtraBedAmount;
          if (nightlyChildWithBedAmount !== null) childWithBedAmount = nightlyChildWithBedAmount;
          if (nightlyChildWithoutBedAmount !== null) {
            childWithoutBedAmount = nightlyChildWithoutBedAmount ||
              Number(matchingNightlyRate.extraChildAmount || 0);
          }
          extraBed = resolveHotelSupplementPricing({
            count: extraBed.count,
            rate: extraBed.rate,
            amount: extraBedAmount,
          });
          childWithBed = resolveHotelSupplementPricing({
            count: childWithBed.count,
            rate: childWithBed.rate,
            amount: childWithBedAmount,
          });
          childWithoutBed = resolveHotelSupplementPricing({
            count: childWithoutBed.count,
            rate: childWithoutBed.rate,
            amount: childWithoutBedAmount,
          });
          extraBedAmount = extraBed.amount;
          childWithBedAmount = childWithBed.amount;
          childWithoutBedAmount = childWithoutBed.amount;
          supplementTotal = Number((extraBedAmount + childWithBedAmount + childWithoutBedAmount).toFixed(2));
          baseTotalPrice = axisBase;
          marginBaseTotal = Number((baseTotalPrice + supplementTotal).toFixed(2));
          marginPercentage = Math.max(
            hotelMasterMargin > 0
              ? hotelMasterMargin
              : Number(option.hotelMarginPercentage ?? defaultHotelMarginPercentage),
            0,
          );
          roomTaxAmount = Math.max(Number(option.totalHotelTaxAmount ?? option.taxAmount ?? 0), 0);
          calculatedMargin = Number((marginBaseTotal * marginPercentage / 100).toFixed(2));
          totalPrice = Number((marginBaseTotal + roomTaxAmount + calculatedMargin).toFixed(2));
          pricePerNight = totalPrice;
          option = {
            ...option,
            roomRate: Number((baseTotalPrice / roomCount).toFixed(2)),
            totalRoomCost: baseTotalPrice,
            basePricePerNight: Number((baseTotalPrice / roomCount).toFixed(2)),
            baseTotalPrice,
            baseHotelCost: baseTotalPrice,
            hotelMarginPercentage: marginPercentage,
            hotelMarginAmount: calculatedMargin,
            hotelMarginBaseAmount: marginBaseTotal,
            extraBedAmount,
            childWithBedAmount,
            childWithoutBedAmount,
            hotelMarginTotalAmount: calculatedMargin,
            pricePerNight,
            totalPrice,
            totalStayPrice: totalPrice,
            totalHotelCost: totalPrice,
          };
        }
      }
      option = {
        ...option,
        extraBedCount: extraBed.count,
        extraBedRate: extraBed.rate,
        extraBedAmount,
        childWithBedCount: childWithBed.count,
        childWithBedRate: childWithBed.rate,
        childWithBedAmount,
        childWithoutBedCount: childWithoutBed.count,
        childWithoutBedRate: childWithoutBed.rate,
        childWithoutBedAmount,
      };
      const optionKey = this.optionKey(option);
      const offlineMealPlanPersistence = this.getOfflineMealPlanPersistence(option, provider);
      // Supplier recommendation rows (especially TBO) may not carry a
      // numeric `category`; the recommendation service already resolved the
      // logical category into selectedCategory/requestedCategory. Prisma
      // rejects NaN here instead of applying the schema default, so always
      // persist a finite category value.
      const persistedCategory = [
        option.category,
        option.hotelCategory,
        option.selectedCategory,
        option.requestedCategory,
      ].map((value: any) => Number(value)).find((value: number) => Number.isFinite(value)) ?? 0;
      const created = await tx.dvi_itinerary_plan_hotel_details.create({
        data: {
          itinerary_plan_id: planId,
          itinerary_route_id: Number(option.itineraryRouteId || option.routeId),
          itinerary_route_date: this.toDate(option.date || option.checkInDate),
          itinerary_route_location: String(option.destination || '').trim() || null,
          group_type: Number(option.groupType || 0),
          hotel_required: 1,
          hotel_category_id: persistedCategory,
          hotel_id: this.persistedHotelId(option),
          hotel_code: String(option.hotelCode || option.providerHotelCode || option.hotel_code || option.hotelId || '').trim() || null,
          hotel_provider: provider,
          hotel_booking_mode: option.bookingMode || (provider === 'offline' ? 'OFFLINE_MANUAL' : 'LIVE_API'),
          price_source: option.priceSource || (provider === 'offline' ? 'OFFLINE_DB' : 'LIVE_API'),
          is_live_rate: provider === 'offline' ? false : true,
          selected_rate_option_id: this.persistedRateOptionId(option),
          selected_price_per_night: pricePerNight,
          selected_total_price: totalPrice,
          selected_currency: option.currency || 'INR',
          selection_origin: 'AUTO_SELECTED',
          selected_price_snapshot: JSON.stringify({
            ...hotelDisplaySnapshot(option),
            bookingTerms: hotelBookingTerms(option),
            ...offlineMealPlanPersistence.snapshot,
            optionKey,
            ...(option.authoritativeStayKey ? {
              authoritativeStayKey: option.authoritativeStayKey,
              authoritativeParentRouteId: Number(option.authoritativeParentRouteId || option.itineraryRouteId || option.routeId || 0) || null,
              authoritativeRouteIds: Array.isArray(option.authoritativeRouteIds) ? option.authoritativeRouteIds.map(Number) : undefined,
              authoritativeCheckInDate: option.authoritativeCheckInDate || option.checkInDate || option.date || null,
              authoritativeCheckOutDate: option.authoritativeCheckOutDate || option.checkOutDate || null,
              nightlyRates: Array.isArray(option.nightlyRates) ? option.nightlyRates : undefined,
            } : {}),
            ...(option.itineraryMealPlanOverride === true ? {
              itineraryMealPlanOverride: true,
              sourceRateMealPlan: option.sourceRateMealPlan || null,
              mealPlan: option.mealPlan,
              mealPlanCode: option.mealPlanCode || option.mealPlan,
            } : {}),
            ...((provider === 'staah' || provider === 'axisrooms') && baseTotalPrice > 0 ? {
              basePricePerNight: Number((baseTotalPrice / roomCount).toFixed(2)),
              baseTotalPrice,
              roomCostTaxAmount: roomTaxAmount,
              hotelMarginPercentage: marginPercentage,
              hotelMarginAmount: calculatedMargin,
              hotelMarginBaseAmount: marginBaseTotal,
              extraBedAmount,
              childWithBedAmount,
              childWithoutBedAmount,
              pricePerNight,
              totalPrice,
            } : {}),
            selectionOrigin: 'AUTO_SELECTED',
            ...(Number(option.autoSelectionFallbackFromGroup || 0) > 0
              ? { autoSelectionFallbackFromGroup: Number(option.autoSelectionFallbackFromGroup) }
              : {}),
            availabilityStatus: provider === 'offline' ? 'OFFLINE_APPROVAL_REQUIRED' : 'AVAILABLE',
            searchRunId,
          }),
          hotel_approval_status: provider === 'offline' ? 'PENDING_APPROVAL' : 'NOT_REQUIRED',
          manual_confirmation_status: 'NOT_STARTED',
          total_no_of_rooms: roomCount,
          total_room_cost: ((includesPreviousNight && provider === 'tbo') ||
            (hasNativeVsrNightBreakdown && Boolean(vsrPricing))) ? baseTotalPrice : hotelStayTotal({
            ...option,
            totalStayPrice: provider === 'staah' && baseTotalPrice > 0
              ? baseTotalPrice
              : provider === 'axisrooms' && baseTotalPrice > 0
                ? baseTotalPrice
              : option.baseHotelCost ?? option.totalHotelCost ?? totalPrice,
            pricePerNight,
          }, 1),
          total_extra_bed_cost: Number(option.extraBedAmount || 0),
          total_childwith_bed_cost: Number(option.childWithBedAmount || 0),
          total_childwithout_bed_cost: Number(option.childWithoutBedAmount || 0),
          hotel_margin_percentage: marginPercentage,
          hotel_margin_rate: calculatedMargin,
          total_room_gst_amount: roomTaxAmount,
          total_hotel_cost: totalPrice,
          ...offlineMealPlanPersistence.columns,
          hotel_dinner_cost: offlineMealPlanPersistence.columns.hotel_dinner_cost ??
            (tboMapFallbackApplied ? Number(option.tboMapFallbackDinnerTotal || 0) : 0),
          total_hotel_meal_plan_cost: offlineMealPlanPersistence.columns.total_hotel_meal_plan_cost ??
            (tboMapFallbackApplied ? Number(option.tboMapFallbackDinnerTotal || 0) : 0),
          total_hotel_tax_amount: roomTaxAmount,
          hotel_check_in_date: this.toDate(option.checkInDate || option.date),
          hotel_check_out_date: this.toDate(option.checkOutDate || this.addDays(this.toDate(option.checkInDate || option.date), 1)),
          createdby: createdBy || 0,
          createdon: new Date(),
          status: 1,
          deleted: 0,
        },
      });
      await this.syncSelectedRoom(tx, created, option, createdBy);
      existingKeys.add(key);
    }
    if (traceEnabled) {
      this.logger.log('[HOTEL_RECOMMENDATION_TRACE] ensureAutoSelections-persistence', {
        targetPersistenceTrace,
        createdKeys: targetPersistenceTrace.filter((item) => item.chosen).length,
      });
    }
  }

  private findNearestReplacement(selection: any, options: any[], allowOfflineFallback = false): any | null {
    const selectable = options.filter((row: any) =>
      row?.isBookable !== false && row?.isSelectable !== false,
    );
    if (selectable.length === 0) return null;

    // Keep automatic replacement on live supplier inventory when any live
    // option exists. Offline options are a fallback only when the stay has no
    // live candidate; explicit user selections remain protected above.
    const liveOptions = selectable.filter((row: any) => String(row?.provider || '').toLowerCase() !== 'offline');
    const candidates = liveOptions.length > 0
      ? liveOptions
      : allowOfflineFallback
        ? selectable
        : [];
    const previousPrice = Number(
      selection?.selected_total_price ||
        selection?.total_hotel_cost ||
        parseHotelSelectionSnapshot(selection).totalPrice ||
        0,
    );
    const providerRank = (provider: unknown): number => {
      const normalized = String(provider || '').trim().toLowerCase();
      if (normalized === 'axisrooms') return 0;
      if (normalized === 'tbo') return 1;
      if (normalized === 'staah') return 2;
      if (normalized === 'offline') return 3;
      return 4;
    };
    const amount = (row: any): number => Number(
      row?.pricePerNight ?? row?.price_per_night ?? row?.totalHotelCost ?? row?.totalPrice ?? row?.totalStayPrice ?? row?.totalAmount ?? row?.price ?? 0,
    );

    return [...candidates].sort((left: any, right: any) => {
      const leftAmount = amount(left);
      const rightAmount = amount(right);
      const leftDistance = previousPrice > 0 && leftAmount > 0 ? Math.abs(leftAmount - previousPrice) : Number.MAX_SAFE_INTEGER;
      const rightDistance = previousPrice > 0 && rightAmount > 0 ? Math.abs(rightAmount - previousPrice) : Number.MAX_SAFE_INTEGER;
      if (leftDistance !== rightDistance) return leftDistance - rightDistance;
      if (leftAmount !== rightAmount) return leftAmount - rightAmount;
      const providerDelta = providerRank(left?.provider) - providerRank(right?.provider);
      if (providerDelta !== 0) return providerDelta;
      return this.optionKey(left).localeCompare(this.optionKey(right));
    })[0] || null;
  }

  /**
   * AUTO_SELECTED policy: current eligible price first, deterministic
   * identity second. Historical selected price and supplier rank are not
   * inputs to this decision.
   */
  private authoritativeAutoTotal(row: any): number {
    const amount = Number(
      row?.totalStayPrice ??
      row?.totalPrice ??
      row?.totalHotelCost ??
      row?.totalAmountAfterTax ??
      row?.totalAmount ??
      row?.price ??
      row?.pricePerNight ??
      0,
    );
    return Number.isFinite(amount) && amount > 0 ? amount : Number.MAX_SAFE_INTEGER;
  }

  private autoSelectionIdentityMatches(option: any, identity: any): boolean {
    return strictAutoSelectionIdentityMatches(option, identity);
  }

  private async createSplitRecommendationNight(tx: any, planId: number, option: any, searchRunId: string, createdBy: number) {
    const data = this.buildSelectionUpdate({}, option, 'AUTO_SELECTED', searchRunId);
    const saved = await tx.dvi_itinerary_plan_hotel_details.create({
      data: {
        ...data, itinerary_plan_id: planId, group_type: Number(option.groupType), hotel_required: 1,
        requires_price_reacceptance: false, createdby: createdBy || 0, createdon: new Date(), status: 1, deleted: 0,
      },
    });
    await this.syncSelectedRoom(tx, saved, option, createdBy);
  }

  private findLowestReplacement(options: any[], allowOfflineFallback = true): any | null {
    const selectable = (options || []).filter((row: any) =>
      row?.isBookable !== false && row?.isSelectable !== false,
    );
    if (selectable.length === 0) return null;
    // Automatic selection is route/day scoped: a live supplier option always
    // wins when one exists for this route/day, regardless of price. Offline
    // catalog pricing is only an automatic fallback when this pool has no
    // live option. Explicit USER_SELECTED rows are handled separately and are
    // never replaced by this method.
    const liveOptions = selectable.filter((row: any) =>
      String(row?.provider || row?.hotel_provider || '').trim().toLowerCase() !== 'offline',
    );
    const candidates = liveOptions.length > 0
      ? liveOptions
      : allowOfflineFallback
        ? selectable
        : [];
    const providerRank = (provider: unknown): number => {
      const normalized = String(provider || '').trim().toLowerCase();
      if (normalized === 'axisrooms') return 0;
      if (normalized === 'tbo') return 1;
      if (normalized === 'staah') return 2;
      if (normalized === 'offline') return 3;
      return 4;
    };
    return [...candidates].sort((left, right) => {
      const priceDelta = this.authoritativeAutoTotal(left) - this.authoritativeAutoTotal(right);
      if (priceDelta !== 0) return priceDelta;
      const providerDelta = providerRank(left?.provider || left?.hotel_provider) -
        providerRank(right?.provider || right?.hotel_provider);
      return providerDelta || this.optionKey(left).localeCompare(this.optionKey(right));
    })[0] || null;
  }

  private buildSelectionUpdate(selection: any, option: any, origin: string, searchRunId: string): Record<string, unknown> {
    const priorSnapshot = parseHotelSelectionSnapshot(selection);
    const {
      autoSelectionFallbackFromGroup: _oldFallback,
      pendingAvailabilityChange: _pendingAvailabilityChange,
      tboMultiBatchStay: _previousSplitStay,
      ...priorSnapshotWithoutFallback
    } = priorSnapshot as any;
    const optionKey = String(option.optionKey || hotelOptionKey(option));
    const provider = String(option.provider || selection.hotel_provider || '').trim().toLowerCase();
    const offlineMealPlanPersistence = this.getOfflineMealPlanPersistence(option, provider);
    const tboMapFallbackApplied = option.tboMapFallbackApplied === true;
    const tboMapFallbackDinnerRate = tboMapFallbackApplied
      ? Math.max(Number(option.tboMapFallbackDinnerRate || option.tboMapFallbackDinnerPerPerson || 0), 0)
      : 0;
    const tboMapFallbackDinnerPerNight = tboMapFallbackApplied
      ? Math.max(Number(option.tboMapFallbackDinnerPerNight || 0), 0)
      : 0;
    const tboMapFallbackDinnerTotal = tboMapFallbackApplied
      ? Math.max(Number(option.tboMapFallbackDinnerTotal || option.totalHotelMealPlanCost || option.hotelMealPlanCost || tboMapFallbackDinnerPerNight || 0), 0)
      : 0;
    const pricePerNight = Number(
      option.pricePerNight ||
        option.price_per_night ||
        option.price ||
        option.totalHotelCost ||
        option.totalStayPrice ||
        0,
    );
    let totalPrice = hotelStayTotal(option, 1);
    if (provider === 'offline') {
      const offlinePricing = resolveOfflineHotelPayablePricing({
        baseTotalPrice: option.baseTotalPrice ?? option.baseHotelCost ?? option.totalRoomCost ?? option.total_hotel_cost,
        extraBedAmount: option.extraBedAmount ?? option.totalExtraBedCost ?? option.total_extra_bed_cost,
        childWithBedAmount: option.childWithBedAmount ?? option.totalChildWithBedCost ?? option.total_childwith_bed_cost,
        childWithoutBedAmount: option.childWithoutBedAmount ?? option.totalChildWithoutBedCost ?? option.total_childwithout_bed_cost,
        mealPlanCost: option.mealPlanBreakdown?.totalMealPlanCost ?? option.totalHotelMealPlanCost ?? option.hotelMealPlanCost,
        marginPercentage: option.hotelMarginPercentage ?? selection.hotel_margin_percentage ?? 0,
        taxAmount: option.totalHotelTaxAmount ?? option.total_hotel_tax_amount ?? 0,
      });
      totalPrice = offlinePricing.totalPrice;
      option = {
        ...option,
        hotelMarginBaseAmount: offlinePricing.subtotal,
        hotelMarginAmount: offlinePricing.marginAmount,
        hotelMarginTotalAmount: offlinePricing.marginAmount,
        hotelMealPlanCost: offlinePricing.mealPlanCost,
        totalHotelMealPlanCost: offlinePricing.mealPlanCost,
        pricePerNight: totalPrice,
        totalPrice,
        totalStayPrice: totalPrice,
        totalHotelCost: totalPrice,
      };
    }

    const rawHotelCategoryId =
      option.category ??
      option.hotelCategory ??
      option.hotel_category_id ??
      option.selectedCategory ??
      option.requestedCategory ??
      selection.hotel_category_id ??
      0;

    const parsedHotelCategoryId = Number(rawHotelCategoryId);

    const hotelCategoryId =
      Number.isFinite(parsedHotelCategoryId) && parsedHotelCategoryId > 0
        ? Math.trunc(parsedHotelCategoryId)
        : 0;

    return {
      hotel_id: this.persistedHotelId(option, option.tboMultiBatchStay ? undefined : selection.hotel_id),
      hotel_code: String(option.hotelCode || option.providerHotelCode || option.hotel_code || option.hotelId || selection.hotel_code || '').trim() || null,
      hotel_category_id: hotelCategoryId,
      hotel_provider: option.provider || selection.hotel_provider || null,
      hotel_booking_mode: option.bookingMode || selection.hotel_booking_mode || 'LIVE_API',
      price_source: option.priceSource || selection.price_source || 'LIVE_API',
      itinerary_route_id: Number(option.itineraryRouteId || option.routeId || selection.itinerary_route_id || 0),
      itinerary_route_date: this.toDate(option.date || option.checkInDate || selection.itinerary_route_date),
      itinerary_route_location: option.destination || selection.itinerary_route_location || null,
      hotel_check_in_date: option.checkInDate || option.date
        ? this.toDate(option.checkInDate || option.date)
        : selection.hotel_check_in_date || null,
      hotel_check_out_date: option.checkOutDate
        ? this.toDate(option.checkOutDate)
        : selection.hotel_check_out_date || null,
      is_live_rate: option.provider === 'offline' ? false : true,
      selected_rate_option_id: this.persistedRateOptionId(option, selection.selected_rate_option_id),
      selected_price_per_night: pricePerNight > 0 ? pricePerNight : totalPrice,
      selected_total_price: totalPrice,
      selected_currency: option.currency || selection.selected_currency || null,
      selection_origin: origin,
      total_no_of_rooms: Math.max(Number(option.tboMultiBatchStay?.roomCount || option.noOfRooms || option.total_no_of_rooms || selection.total_no_of_rooms || 1), 1),
      total_room_cost: Number(option.baseTotalPrice || option.baseHotelCost || option.totalHotelCost || totalPrice),
      total_extra_bed_cost: Number(option.extraBedAmount || 0),
      total_childwith_bed_cost: Number(option.childWithBedAmount || 0),
      total_childwithout_bed_cost: Number(option.childWithoutBedAmount || 0),
      hotel_margin_percentage: Number(option.hotelMarginPercentage ?? selection.hotel_margin_percentage ?? 0),
      hotel_margin_rate: Number(option.hotelMarginAmount ?? option.hotelMarginTotalAmount ?? selection.hotel_margin_rate ?? 0),
      ...offlineMealPlanPersistence.columns,
      hotel_dinner_cost: offlineMealPlanPersistence.columns.hotel_dinner_cost ??
        (option.tboMultiBatchStay ? Number(option.tboMapFallbackDinnerComponentTotal || 0) : tboMapFallbackDinnerTotal),
      ...(option.tboMultiBatchStay ? {
        hotel_booking_mode: 'LIVE_API', price_source: 'LIVE_API', hotel_approval_status: 'NOT_REQUIRED',
        manual_confirmation_status: 'NOT_STARTED',
        total_room_gst_amount: 0, hotel_breakfast_cost: Number(option.tboMapFallbackBreakfastTotal || 0), hotel_lunch_cost: 0,
      } : {}),
      total_hotel_meal_plan_cost: offlineMealPlanPersistence.columns.total_hotel_meal_plan_cost ?? tboMapFallbackDinnerTotal,
      total_hotel_cost: totalPrice,
      total_hotel_tax_amount: option.tboMultiBatchStay ? 0 :
        Number(option.totalHotelTaxAmount || selection.total_hotel_tax_amount || 0),
      selected_price_snapshot: JSON.stringify({
        ...(option.tboMultiBatchStay ? {} : priorSnapshotWithoutFallback),
        ...hotelDisplaySnapshot(option),
        ...(option.tboMultiBatchStay ? {
          tboMultiBatchStay: option.tboMultiBatchStay, supplierMealPlan: option.tboMultiBatchStay.mealPlan,
          amountIncludesHotelMargin: true, pricingIncludesHotelMargin: true,
        } : {}),
        bookingTerms: option.tboMultiBatchStay ? hotelBookingTerms(option) :
          { ...hotelBookingTerms(priorSnapshot), ...hotelBookingTerms(option) },
        ...offlineMealPlanPersistence.snapshot,
        optionKey,
        ...(option.authoritativeStayKey && !option.tboMultiBatchStay ? {
          authoritativeStayKey: option.authoritativeStayKey,
          authoritativeParentRouteId: Number(option.authoritativeParentRouteId || option.itineraryRouteId || option.routeId || 0) || null,
          authoritativeRouteIds: Array.isArray(option.authoritativeRouteIds) ? option.authoritativeRouteIds.map(Number) : undefined,
          authoritativeCheckInDate: option.authoritativeCheckInDate || option.checkInDate || option.date || null,
          authoritativeCheckOutDate: option.authoritativeCheckOutDate || option.checkOutDate || null,
          nightlyRates: Array.isArray(option.nightlyRates) ? option.nightlyRates : undefined,
        } : {}),
        rateOptionId: option.rateOptionId || option.optionKey || option.searchReference || option.bookingCode || null,
        extraBedCount: Number(option.extraBedCount || 0),
        extraBedRate: Number(option.extraBedRate || 0),
        extraBedAmount: Number(option.extraBedAmount || 0),
        childWithBedCount: Number(option.childWithBedCount || 0),
        childWithBedRate: Number(option.childWithBedRate || 0),
        childWithBedAmount: Number(option.childWithBedAmount || 0),
        selectionOrigin: origin,
        ...(Number(option.autoSelectionFallbackFromGroup || 0) > 0
          ? { autoSelectionFallbackFromGroup: Number(option.autoSelectionFallbackFromGroup) }
          : {}),
        availabilityStatus: option.tboMultiBatchStay ? 'SEARCH_MATCH_SELECTED' : 'AVAILABLE',
        searchRunId,
      }),
      requires_price_reacceptance: origin === 'USER_SELECTED' &&
        Number(selection.selected_total_price || selection.total_hotel_cost || 0) > 0 &&
        Math.abs(Number(selection.selected_total_price || selection.total_hotel_cost || 0) - totalPrice) > 0.009,
      updatedon: new Date(),
    };
  }

  private getOfflineMealPlanPersistence(option: any, provider: string): {
    snapshot: Record<string, unknown>;
    columns: Record<string, number>;
  } {
    if (provider !== 'offline' || !option?.mealPlanBreakdown || typeof option.mealPlanBreakdown !== 'object') {
      return { snapshot: {}, columns: {} };
    }

    const amount = (value: unknown): number => {
      const numeric = Number(value ?? 0);
      return Number.isFinite(numeric) ? Number(numeric.toFixed(2)) : 0;
    };
    const breakdown = option.mealPlanBreakdown as Record<string, unknown>;

    return {
      snapshot: {
        mealPlanBreakdown: breakdown,
        ...(Array.isArray(option.nightlyMealPlanBreakdown)
          ? { nightlyMealPlanBreakdown: option.nightlyMealPlanBreakdown }
          : {}),
      },
      columns: {
        hotel_breakfast_cost: amount(breakdown.totalBreakfastCost),
        hotel_lunch_cost: amount(breakdown.totalLunchCost),
        hotel_dinner_cost: amount(breakdown.totalDinnerCost),
        total_hotel_meal_plan_cost: amount(breakdown.totalMealPlanCost),
      },
    };
  }

  private findComparableReplacement(selection: any, options: any[], allowOfflineFallback = true): any | null {
    const previousSnapshot = parseHotelSelectionSnapshot(selection) as any;
    const previous = { ...selection, ...previousSnapshot };
    const normalize = (value: unknown): string => String(value || '').trim().toLowerCase();
    const category = (row: any): number => Number(row?.category ?? row?.hotelCategory ?? row?.hotel_category_id ?? 0);
    const mealPlan = (row: any): string => inferCanonicalHotelRatePlanCode(
      row?.mealPlanCode || row?.mealPlan || row?.meal_plan || '',
    ) || inferCanonicalHotelRatePlanCodeFromMealText(
      row?.mealPlanCode || row?.mealPlan || row?.meal_plan || '',
    ) || normalize(row?.mealPlanCode || row?.mealPlan || row?.meal_plan);
    const roomClass = (row: any): string => this.normalizeRoomIdentity(
      row?.roomTypeId || row?.roomId || row?.roomType || row?.room_type,
    );
    const occupancyKeys = [
      'roomCount', 'adultCount', 'childWithBedCount', 'childWithoutBedCount', 'extraBedCount',
    ];
    const occupancyValue = (row: any, key: string): number | null => {
      const aliases: Record<string, string[]> = {
        roomCount: ['roomCount', 'noOfRooms', 'total_no_of_rooms'],
        adultCount: ['adultCount', 'adults', 'totalAdult'],
        childWithBedCount: ['childWithBedCount', 'child_with_bed_count'],
        childWithoutBedCount: ['childWithoutBedCount', 'child_without_bed_count'],
        extraBedCount: ['extraBedCount', 'extra_bed_count'],
      };
      for (const alias of aliases[key] || [key]) {
        if (row?.[alias] !== undefined && row?.[alias] !== null && row?.[alias] !== '') {
          const value = Number(row[alias]);
          if (Number.isFinite(value)) return value;
        }
      }
      return null;
    };
    const supportsOccupancy = (candidate: any): boolean => occupancyKeys.every((key) => {
      const expected = occupancyValue(previous, key);
      const actual = occupancyValue(candidate, key);
      return expected === null || actual === null || expected === actual;
    });
    const previousDestination = normalize(previous.destination || previous.itinerary_route_location);
    const previousGroup = Number(previous.groupType ?? previous.group_type ?? 0);
    const selectable = (options || []).filter((candidate: any) => {
      if (candidate?.isBookable === false || candidate?.isSelectable === false) return false;
      if (candidate?.completeStayBookable === false) return false;
      if (Array.isArray(candidate?.unavailableDates) && candidate.unavailableDates.length > 0) return false;
      const candidateDestination = normalize(candidate?.destination || candidate?.itineraryRouteLocation);
      if (previousDestination && candidateDestination && previousDestination !== candidateDestination) return false;
      const candidateGroup = Number(candidate?.groupType ?? candidate?.group_type ?? 0);
      if (previousGroup > 0 && candidateGroup > 0 && previousGroup !== candidateGroup) return false;
      return supportsOccupancy(candidate);
    });
    if (selectable.length === 0) return null;

    const live = selectable.filter((candidate: any) =>
      normalize(candidate?.provider || candidate?.hotel_provider) !== 'offline',
    );
    const candidates = live.length > 0 ? live : allowOfflineFallback ? selectable : [];
    if (candidates.length === 0) return null;
    const previousCategory = category(previous);
    const previousMealPlan = mealPlan(previous);
    const previousRoomClass = roomClass(previous);
    const previousPrice = Number(previous?.selected_total_price || previous?.total_hotel_cost || previous?.totalPrice || 0);
    const providerRank = (provider: unknown): number => {
      const normalized = normalize(provider);
      if (normalized === 'axisrooms') return 0;
      if (normalized === 'tbo') return 1;
      if (normalized === 'staah') return 2;
      if (normalized === 'offline') return 3;
      return 4;
    };

    return [...candidates].sort((left: any, right: any) => {
      const categoryDelta = Number(previousCategory > 0 && category(left) !== previousCategory) -
        Number(previousCategory > 0 && category(right) !== previousCategory);
      if (categoryDelta !== 0) return categoryDelta;
      const mealDelta = Number(Boolean(previousMealPlan) && mealPlan(left) !== previousMealPlan) -
        Number(Boolean(previousMealPlan) && mealPlan(right) !== previousMealPlan);
      if (mealDelta !== 0) return mealDelta;
      const roomDelta = Number(Boolean(previousRoomClass) && roomClass(left) !== previousRoomClass) -
        Number(Boolean(previousRoomClass) && roomClass(right) !== previousRoomClass);
      if (roomDelta !== 0) return roomDelta;
      const leftAmount = this.authoritativeAutoTotal(left);
      const rightAmount = this.authoritativeAutoTotal(right);
      const leftDistance = previousPrice > 0 ? Math.abs(leftAmount - previousPrice) : Number.MAX_SAFE_INTEGER;
      const rightDistance = previousPrice > 0 ? Math.abs(rightAmount - previousPrice) : Number.MAX_SAFE_INTEGER;
      if (leftDistance !== rightDistance) return leftDistance - rightDistance;
      if (leftAmount !== rightAmount) return leftAmount - rightAmount;
      const providerDelta = providerRank(left?.provider || left?.hotel_provider) -
        providerRank(right?.provider || right?.hotel_provider);
      if (providerDelta !== 0) return providerDelta;
      const leftStableId = `${normalize(left?.providerHotelCode || left?.hotelCode)}|${this.optionKey(left)}`;
      const rightStableId = `${normalize(right?.providerHotelCode || right?.hotelCode)}|${this.optionKey(right)}`;
      return leftStableId.localeCompare(rightStableId);
    })[0] || null;
  }

  private recordAvailabilityProposal(
    proposals: Map<number, HotelAvailabilityProposal>,
    selection: any,
    option: any,
    origin: string,
    searchRunId: string,
  ): void {
    const selectionId = Number(selection.itinerary_plan_hotel_details_ID);
    proposals.set(selectionId, {
      selectionId,
      revision: this.selectionRevision(selection),
      origin,
      searchRunId,
      option: this.toPendingSelectionOption(option),
    });
  }

  private async stagePendingSelectionChange(
    tx: any,
    selection: any,
    option: any,
    origin: string,
    searchRunId: string,
    changeType: HotelAvailabilityChangeType,
  ): Promise<void> {
    const priorSnapshot = parseHotelSelectionSnapshot(selection) as any;
    const pricedOption = await this.pricePendingSelectionOption(tx, selection, option);
    await tx.dvi_itinerary_plan_hotel_details.update({
      where: { itinerary_plan_hotel_details_ID: selection.itinerary_plan_hotel_details_ID },
      data: {
        selected_price_snapshot: JSON.stringify({
          ...priorSnapshot,
          selectionOrigin: selectionOriginFromRow(selection),
          pendingAvailabilityChange: {
            changeType,
            origin,
            searchRunId,
            stagedAt: new Date().toISOString(),
            requiresAcceptance: true,
            option: this.toPendingSelectionOption(pricedOption),
          },
        }),
        requires_price_reacceptance: true,
        updatedon: new Date(),
      },
    });
  }

  /**
   * Pending availability changes are rendered by the UI before acknowledgement.
   * They therefore need the same payable pricing contract as a persisted row;
   * returning a raw AxisRooms room amount here makes one continuous stay show
   * a payable total on one night and a pre-margin subtotal on the next.
   */
  private async pricePendingSelectionOption(tx: any, selection: any, option: any): Promise<any> {
    if (option?.tboMultiBatchStay) {
      return projectTboBatchRecommendationNight(option, Number(selection.itinerary_route_id));
    }
    const mixedPricing = this.getMixedRoomPricing(selection, option);
    if (mixedPricing) return mixedPricing;
    const provider = String(option?.provider || option?.hotel_provider || '').trim().toLowerCase();
    option = normalizeAxisRoomsChildSupplement(option, provider);
    const roomCount = Math.max(Number(option?.roomCount || option?.totalNoOfRooms || selection?.total_no_of_rooms || 1), 1);
    if (provider === 'tbo' || provider === 'vsr') {
      const vsrPricing = await this.priceVsrAvailabilityOption(selection, option, roomCount);
      if (vsrPricing) return vsrPricing;
    }
    const plan = tx?.dvi_itinerary_plan_details?.findUnique
      ? await tx.dvi_itinerary_plan_details.findUnique({
          where: { itinerary_plan_ID: Number(selection?.itinerary_plan_id || 0) },
        }).catch(() => null)
      : null;
    const baseFromOption = Number(
      option?.baseTotalPrice ?? option?.base_total_price ?? option?.baseHotelCost ??
      option?.base_hotel_cost ?? option?.totalRoomCost ?? option?.total_room_cost ?? 0,
    );
    const axisBase = provider === 'axisrooms'
      ? await this.resolveAxisRoomsBasePrice(tx, option, plan, roomCount)
      : 0;
    const baseTotalPrice = axisBase > 0 ? axisBase : Math.max(baseFromOption, 0);
    if (baseTotalPrice <= 0) return option;

    const positive = (...values: unknown[]): number => values
      .map((value) => Number(value))
      .find((value) => Number.isFinite(value) && value > 0) || 0;
    const extraBedAmount = positive(option?.extraBedAmount, option?.extra_bed_amount,
      option?.totalExtraBedCost, option?.total_extra_bed_cost) ||
      positive(option?.extraBedRate, option?.extra_bed_rate) * Math.max(Number(option?.extraBedCount || selection?.room_extra_bed_count || 0), 0);
    const childWithBedAmount = positive(option?.childWithBedAmount, option?.child_with_bed_amount,
      option?.totalChildWithBedCost, option?.total_childwith_bed_cost) ||
      positive(option?.childWithBedRate, option?.child_with_bed_rate) * Math.max(Number(option?.childWithBedCount || selection?.room_cwb_count || 0), 0);
    const childWithoutBedAmount = positive(option?.childWithoutBedAmount, option?.child_without_bed_amount,
      option?.totalChildWithoutBedCost, option?.total_childwithout_bed_cost) ||
      positive(option?.childWithoutBedRate, option?.child_without_bed_rate) * Math.max(Number(option?.childWithoutBedCount || selection?.room_cnb_count || 0), 0) ||
      positive(option?.extraChildAmount, option?.extra_child_amount);
    const marginPercentage = Math.max(Number(
      option?.hotelMarginPercentage ?? option?.hotel_margin_percentage ??
      selection?.hotel_margin_percentage ?? process.env.HOTEL_MARGIN ?? 0,
    ), 0);
    const tax = Math.max(Number(option?.totalHotelTaxAmount ?? option?.total_hotel_tax_amount ?? option?.taxAmount ?? 0), 0);
    const marginBase = Number((baseTotalPrice + extraBedAmount + childWithBedAmount + childWithoutBedAmount).toFixed(2));
    const marginAmount = Number((marginBase * marginPercentage / 100).toFixed(2));
    const totalPrice = Number((marginBase + marginAmount + tax).toFixed(2));
    return {
      ...option,
      roomCount,
      basePricePerNight: Number((baseTotalPrice / roomCount).toFixed(2)),
      baseTotalPrice,
      baseHotelCost: baseTotalPrice,
      totalRoomCost: baseTotalPrice,
      extraBedAmount,
      childWithBedAmount,
      childWithoutBedAmount,
      hotelMarginPercentage: marginPercentage,
      hotelMarginBaseAmount: marginBase,
      hotelMarginAmount: marginAmount,
      hotelMarginTotalAmount: marginAmount,
      pricePerNight: totalPrice,
      totalPrice,
      totalStayPrice: totalPrice,
      totalHotelCost: totalPrice,
      totalHotelTaxAmount: tax,
    };
  }

  private async priceVsrAvailabilityOption(
    selection: any,
    option: any,
    roomCount: number,
    configuredMargin?: number,
  ): Promise<any | undefined> {
    const breakdown = option.tboRoomNightBreakdown;
    if (!Array.isArray(breakdown) || breakdown.length === 0) return undefined;

    const roomsByDate = new Map<string, Set<number>>();
    for (const room of breakdown) {
      const date = this.toDateOnly(room?.date);
      const roomNumber = Number(room?.roomNumber);
      if (!date || !Number.isInteger(roomNumber) || roomNumber <= 0) return undefined;
      const rooms = roomsByDate.get(date) ?? new Set<number>();
      if (rooms.has(roomNumber)) return undefined;
      rooms.add(roomNumber);
      roomsByDate.set(date, rooms);
    }
    if ([...roomsByDate.values()].some((rooms) => rooms.size !== roomCount)) return undefined;

    const dates = [...roomsByDate.keys()].sort();
    const prior = parseHotelSelectionSnapshot(selection) as any;
    const stayRouteIds = Array.isArray(prior.authoritativeRouteIds) ? prior.authoritativeRouteIds : [];
    const routeDate = this.toDateOnly(selection.itinerary_route_date || option.date || option.checkInDate);
    const checkIn = this.toDateOnly(prior.authoritativeCheckInDate);
    const checkOut = this.toDateOnly(prior.authoritativeCheckOutDate);
    const includesPreviousNight = stayRouteIds.length > 0 && checkIn &&
      hotelDatesBetween(checkIn, routeDate) === 1;
    const coversStay = stayRouteIds.length > 1 || Boolean(includesPreviousNight);
    const coveredDates = includesPreviousNight
      ? Array.from({ length: stayRouteIds.length + 1 }, (_, index) =>
          index === 0 ? checkIn : this.toDateOnly(this.addDays(this.toDate(checkIn), index)))
      : coversStay && Array.isArray(prior.nightlyRates)
        ? prior.nightlyRates.map((night: any) => this.toDateOnly(night.date)).sort()
        : [routeDate];
    if (includesPreviousNight && hotelDatesBetween(checkIn, checkOut) !== coveredDates.length) return undefined;
    const expectedDates = stayRouteIds.length + (includesPreviousNight ? 1 : 0);
    if (coversStay && (coveredDates.length !== expectedDates ||
      coveredDates.length !== dates.length || coveredDates.some((date, index) => date !== dates[index]))) {
      return undefined;
    }
    if (!dates.includes(routeDate)) return undefined;

    const hasMealFallback = option.tboMapFallbackApplied === true;
    // The legacy per-night field includes all local fallback meals for the
    // entire party. The supplier room-night fare excludes these meals.
    const mealPlanAmount = hasMealFallback ? Number(option.tboMapFallbackDinnerPerNight) : 0;
    if (!Number.isFinite(mealPlanAmount) || (hasMealFallback && mealPlanAmount <= 0)) return undefined;

    const suppliedMargin = Number(option.hotelMarginPercentage ?? option.hotel_margin_percentage ?? 0);
    const marginPercentage = configuredMargin ?? (suppliedMargin > 0
      ? suppliedMargin
      : await this.hotelPricingService.resolveEffectiveHotelMarginPercentage(option));
    // VSR allInAmount is the supplier fare before DVI markup, even when the
    // option's scalar total has already been projected. Always price from
    // those room-night lines and apportion the rounded margin across nights.
    const dateRates = await this.hotelPricingService.resolveHotelMarginRatesByDate(option, dates);
    const rateFor = (date: string) => {
      const resolved = dateRates.get(date);
      return resolved?.configured ? resolved.rate : undefined;
    };
    const prices = allocateTboRouteNightPricing(dates.map((date, index) => {
      const rate = rateFor(date);
      return { routeId: index + 1, routeDate: date, breakdown, mealPlanAmount,
        marginPercentage: rate ? rate.percentage * (rate.gstIncluded ? 1 : 1 + rate.gstPercentage / 100) : marginPercentage };
    }));
    if (!prices) return undefined;

    const nightlyRates = [...prices.values()].filter((price) => coveredDates.includes(price.routeDate)).map((price) => ({
      ...(Array.isArray(option.nightlyRates)
        ? option.nightlyRates.find((night: any) => this.toDateOnly(night.date) === price.routeDate)
        : undefined),
      date: price.routeDate,
      baseAmount: price.baseTotalPrice,
      baseTotalPrice: price.baseTotalPrice,
      totalRoomCost: price.baseTotalPrice,
      basePricePerNight: this.money(price.baseTotalPrice / roomCount),
      extraBedAmount: 0,
      childWithBedAmount: 0,
      childWithoutBedAmount: 0,
      ...(hasMealFallback ? {
        tboMapFallbackApplied: true,
        tboMapFallbackDinnerPerNight: mealPlanAmount,
        tboMapFallbackDinnerTotal: mealPlanAmount,
        hotelMealPlanCost: mealPlanAmount,
        totalHotelMealPlanCost: mealPlanAmount,
      } : {}),
      marginPercentage: rateFor(price.routeDate)?.percentage ?? marginPercentage,
      marginAmount: price.hotelMarginAmount,
      hotelMarginPercentage: rateFor(price.routeDate)?.percentage ?? marginPercentage,
      hotelMarginAmount: price.hotelMarginAmount,
      sellAmount: price.totalPrice,
      pricingIncludesHotelMargin: true,
      pricePerNight: price.totalPrice,
      totalPrice: price.totalPrice,
      totalStayPrice: price.totalPrice,
    }));
    const baseTotalPrice = this.money(nightlyRates.reduce((sum, night) => sum + night.baseAmount, 0));
    const mealPlanTotal = this.money(mealPlanAmount * nightlyRates.length);
    const hotelMarginAmount = this.money(nightlyRates.reduce((sum, night) => sum + night.marginAmount, 0));
    const totalPrice = this.money(baseTotalPrice + mealPlanTotal + hotelMarginAmount);
    const firstNight = nightlyRates[0];
    const lastNight = nightlyRates[nightlyRates.length - 1];
    return {
      ...option,
      roomCount,
      numberOfNights: nightlyRates.length,
      checkInDate: firstNight.date,
      checkOutDate: this.toDateOnly(this.addDays(this.toDate(lastNight.date), 1)),
      basePricePerNight: firstNight.basePricePerNight,
      baseTotalPrice,
      baseHotelCost: baseTotalPrice,
      totalRoomCost: baseTotalPrice,
      extraBedAmount: 0,
      childWithBedAmount: 0,
      childWithoutBedAmount: 0,
      ...(hasMealFallback ? {
        tboMapFallbackDinnerTotal: mealPlanTotal,
        tboMapFallbackMealPlanTotal: mealPlanTotal,
        hotelMealPlanCost: mealPlanTotal,
        totalHotelMealPlanCost: mealPlanTotal,
      } : {}),
      hotelMarginPercentage: firstNight.marginPercentage,
      hotelMarginBaseAmount: this.money(baseTotalPrice + mealPlanTotal),
      hotelMarginAmount,
      hotelMarginTotalAmount: hotelMarginAmount,
      pricePerNight: firstNight.sellAmount,
      selectedPricePerNight: firstNight.sellAmount,
      selectedTotalPrice: totalPrice,
      selected_total_price: totalPrice,
      totalPrice,
      totalStayPrice: totalPrice,
      totalHotelCost: totalPrice,
      exactFullStayTotal: totalPrice,
      amountIncludesHotelMargin: true,
      pricingIncludesHotelMargin: true,
      ...(coversStay ? {
        authoritativeStayKey: option.authoritativeStayKey || prior.authoritativeStayKey,
        authoritativeRouteIds: stayRouteIds,
        authoritativeParentRouteId: prior.authoritativeParentRouteId,
        authoritativeCheckInDate: prior.authoritativeCheckInDate,
        authoritativeCheckOutDate: prior.authoritativeCheckOutDate,
        nightlyRates,
      } : { nightlyRates: undefined }),
    };
  }

  private hasMixedRoomAllocation(selection: any): boolean {
    const snapshot = parseHotelSelectionSnapshot(selection) as any;
    const roomSelections = Array.isArray(snapshot?.roomSelections)
      ? snapshot.roomSelections
      : [];
    const roomTypeIds = new Set(
      roomSelections
        .map((room: any) => Number(room?.roomTypeId ?? room?.room_type_id ?? 0))
        .filter((roomTypeId: number) => roomTypeId > 0),
    );
    return roomSelections.length > 1 && roomTypeIds.size > 1;
  }

  /**
   * Build pending pricing from the selected physical-room allocation. A
   * supplier replacement option has one roomId, so applying it to roomCount
   * would silently turn a mixed selection into a homogeneous one.
   */
  private getMixedRoomPricing(selection: any, option: any): any | null {
    const snapshot = parseHotelSelectionSnapshot(selection) as any;
    if (!this.hasMixedRoomAllocation(selection)) return null;
    const roomSelections = Array.isArray(snapshot?.roomSelections)
      ? snapshot.roomSelections
      : [];
    const breakdown = Array.isArray(snapshot?.roomTypeBreakdown)
      ? snapshot.roomTypeBreakdown
      : [];
    const amount = (item: any, ...keys: string[]): number => {
      for (const key of keys) {
        const value = Number(item?.[key] ?? 0);
        if (Number.isFinite(value) && value >= 0) return value;
      }
      return 0;
    };
    const baseTotalPrice = breakdown.reduce((sum: number, item: any) => sum + amount(item, 'roomCost', 'room_cost'), 0);
    const extraBedAmount = breakdown.reduce((sum: number, item: any) => sum + amount(item, 'extraBedCost', 'extra_bed_cost'), 0);
    const childWithBedAmount = breakdown.reduce((sum: number, item: any) => sum + amount(item, 'childWithBedCost', 'child_with_bed_cost'), 0);
    const childWithoutBedAmount = breakdown.reduce((sum: number, item: any) => sum + amount(item, 'childWithoutBedCost', 'child_without_bed_cost'), 0);
    const marginPercentage = Math.max(Number(
      snapshot?.hotelMarginPercentage ?? selection?.hotel_margin_percentage ?? 0,
    ), 0);
    const marginBase = Number((baseTotalPrice + extraBedAmount + childWithBedAmount + childWithoutBedAmount).toFixed(2));
    const marginAmount = Number((marginBase * marginPercentage / 100).toFixed(2));
    const totalPrice = Number((marginBase + marginAmount).toFixed(2));
    const persistedTotal = Number(snapshot?.totalPrice ?? selection?.selected_total_price ?? 0);
    const authoritativeTotal = totalPrice > 0 ? totalPrice : persistedTotal;
    return {
      ...option,
      roomCount: roomSelections.length,
      roomSelections,
      roomTypeBreakdown: breakdown,
      basePricePerNight: Number((baseTotalPrice / Math.max(roomSelections.length, 1)).toFixed(2)),
      baseTotalPrice,
      baseHotelCost: baseTotalPrice,
      totalRoomCost: baseTotalPrice,
      extraBedAmount,
      childWithBedAmount,
      childWithoutBedAmount,
      hotelMarginPercentage: marginPercentage,
      hotelMarginBaseAmount: marginBase,
      hotelMarginAmount: marginAmount,
      hotelMarginTotalAmount: marginAmount,
      pricePerNight: authoritativeTotal,
      totalPrice: authoritativeTotal,
      totalStayPrice: authoritativeTotal,
      totalHotelCost: authoritativeTotal,
      totalHotelTaxAmount: Number(snapshot?.totalHotelTaxAmount ?? 0),
    };
  }

  private toPendingSelectionOption(option: any): Record<string, unknown> {
    const {
      rateOptions: _rateOptions,
      recommendationTabs: _recommendationTabs,
      sharedHotelInventory: _sharedHotelInventory,
      supplierRawResponse: _supplierRawResponse,
      roomAvailabilityBreakdown: _roomAvailabilityBreakdown,
      ...selectionOption
    } = option || {};
    return JSON.parse(JSON.stringify(selectionOption));
  }

  private async resolveAxisRoomsBasePrice(
    tx: any,
    option: any,
    plan: any,
    roomCount: number,
  ): Promise<number> {
    const reference = String(
      option?.rateOptionId || option?.rate_option_id || option?.bookingCode || option?.booking_code || '',
    ).trim();
    const match = reference.match(/(?:axisrooms:|AX-)([^:|-]+)[:|-]([^:|-]+)[:|-]([^:|-]+)/i);
    const hotelId = Number(option?.canonicalHotelId || option?.hotelId || option?.hotel_id || match?.[1] || 0);
    const roomId = Number(option?.roomId || option?.room_id || match?.[2] || 0);
    const rateplanId = String(option?.rateplanId || option?.ratePlanId || option?.rateplan_id || match?.[3] || '').trim();
    const dateText = String(option?.date || option?.checkInDate || '').slice(0, 10);
    const occupancyModel = tx?.dvi_hotel_occupancy_rate;
    if (!hotelId || !roomId || !rateplanId || !/^\d{4}-\d{2}-\d{2}$/.test(dateText) || !occupancyModel?.findMany) {
      return 0;
    }

    const rows = await occupancyModel.findMany({
      where: {
        hotel_id: hotelId,
        room_id: roomId,
        rateplan_id: rateplanId,
        start_date: { lte: toDatabaseBusinessDate(dateText) },
        end_date: { gte: toDatabaseBusinessDate(dateText) },
      },
      select: { occupancy_rates: true, start_date: true, received_at: true },
      orderBy: [{ start_date: 'desc' }, { received_at: 'desc' }],
    });
    const adults = Math.max(Math.trunc(Number(plan?.total_adult || 0)), 0);
    const adultsPerRoom = Math.max(Math.ceil(adults / Math.max(roomCount, 1)), 1);
    const occupancyKey = adultsPerRoom <= 1 ? 'SINGLE' : 'DOUBLE';

    const sortedRows = [...(Array.isArray(rows) ? rows : [])].sort((a: any, b: any) => {
      const receivedDelta = new Date(b?.received_at || 0).getTime() - new Date(a?.received_at || 0).getTime();
      if (receivedDelta !== 0) return receivedDelta;
      return new Date(b?.start_date || 0).getTime() - new Date(a?.start_date || 0).getTime();
    });
    let rates: Record<string, unknown> | null = null;
    for (const candidate of sortedRows) {
      try {
        const parsed = typeof candidate?.occupancy_rates === 'string'
          ? JSON.parse(candidate.occupancy_rates)
          : (candidate?.occupancy_rates || {});
        const candidateRate = Number(parsed?.[occupancyKey]);
        if (Number.isFinite(candidateRate) && candidateRate > 0) {
          rates = parsed;
          break;
        }
      } catch {
        // Ignore malformed historical rows and continue looking for a valid rate.
      }
    }
    if (!rates) return 0;
    const roomRate = Number(rates[occupancyKey]);

    const totalRoomCost = roomRate * Math.max(roomCount, 1);
    return Number.isFinite(totalRoomCost) && totalRoomCost > 0 ? Number(totalRoomCost.toFixed(2)) : 0;
  }

  private async syncSelectedRoom(tx: any, selection: any, option: any, createdBy: number): Promise<void> {
    const activeRooms = await tx.dvi_itinerary_plan_hotel_room_details.findMany({
      where: { itinerary_plan_hotel_details_id: selection.itinerary_plan_hotel_details_ID, deleted: 0, status: 1 },
      orderBy: { itinerary_plan_hotel_room_details_ID: 'desc' },
    });
    const room = activeRooms[0];
    for (const duplicate of activeRooms.slice(1)) {
      await tx.dvi_itinerary_plan_hotel_room_details.update({
        where: { itinerary_plan_hotel_room_details_ID: duplicate.itinerary_plan_hotel_room_details_ID },
        data: { status: 0, deleted: 1, updatedon: new Date() },
      });
    }
    const meal = String(option.mealPlan || '').toUpperCase();
    const requestedBreakfast = Number(option.mealPlanBreakfast);
    const requestedLunch = Number(option.mealPlanLunch);
    const requestedDinner = Number(option.mealPlanDinner);
    const hasExplicitMealFlags = [requestedBreakfast, requestedLunch, requestedDinner]
      .every((value) => value === 0 || value === 1);
    // Supplier room identifiers are often opaque strings (for example
    // `room-1`).  They are kept in the availability snapshot, but this legacy
    // room-details table stores only the local numeric room id.  Passing
    // Number('room-1') produces NaN, which Prisma rejects and which previously
    // rolled back the entire availability snapshot during reset.
    const persistedHotelId = this.persistedHotelId(option, selection.hotel_id);
    const hotelRoomRows = (tx as any).dvi_hotel_rooms?.findMany && persistedHotelId > 0
      ? await (tx as any).dvi_hotel_rooms.findMany({
        where: { hotel_id: persistedHotelId, deleted: 0 },
        select: { room_ID: true, room_type_id: true, room_title: true, room_ref_code: true },
      })
      : [];
    const normalizeRoomText = (value: unknown): string =>
      String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    const incomingRoomTitle = normalizeRoomText(
      option.roomTypeName || option.roomType || option.roomName || option.room_type,
    );
    const incomingRoomRef = normalizeRoomText(option.roomId || option.roomCode || option.roomRefCode);
    const incomingRoomTypeId = Number(option.roomTypeId || 0);
    const matchedLocalRoom = hotelRoomRows.find((candidate: any) =>
      (incomingRoomRef && normalizeRoomText(candidate.room_ref_code) === incomingRoomRef) ||
      (incomingRoomTitle && normalizeRoomText(candidate.room_title) === incomingRoomTitle) ||
      (incomingRoomTypeId > 0 && Number(candidate.room_type_id || 0) === incomingRoomTypeId),
    );
    const existingRoomTypeId = option.tboMultiBatchStay ? 0 : Number(room?.room_type_id || selection.room_type_id || 0);
    const existingRoomId = option.tboMultiBatchStay ? 0 : Number(room?.room_id || selection.room_id || 0);
    // Room-category edits are user choices. Never replace a valid local room
    // category with a supplier's opaque/zero roomTypeId during availability
    // reconciliation. Supplier data is only used when no local category has
    // been selected yet.
    const roomTypeId = existingRoomTypeId > 0
      ? existingRoomTypeId
      : Number(matchedLocalRoom?.room_type_id || incomingRoomTypeId || 0);
    const roomId = existingRoomId > 0
      ? existingRoomId
      : Number(matchedLocalRoom?.room_ID || option.roomId || 0) || 0;
    const pricePerNight = Number(option.pricePerNight || option.price_per_night || option.price || option.totalHotelCost || option.totalStayPrice || 0);
    const roomData = {
      group_type: Number(selection.group_type || option.groupType || 0),
      itinerary_plan_id: Number(selection.itinerary_plan_id),
      itinerary_route_id: Number(selection.itinerary_route_id),
      itinerary_route_date: this.toDate(option.date || option.checkInDate || selection.itinerary_route_date),
      hotel_id: persistedHotelId,
      room_type_id: roomTypeId,
      room_id: roomId,
      room_qty: Math.max(Number(selection.total_no_of_rooms || 1), 1),
      room_rate: option.tboMultiBatchStay ? Number(option.basePricePerNight) : pricePerNight,
      total_room_cost: option.tboMultiBatchStay ? Number(option.baseTotalPrice) : hotelStayTotal(option, 1),
      breakfast_required: hasExplicitMealFlags ? requestedBreakfast : (/CP|MAP|AP|BREAKFAST|ALL/.test(meal) ? 1 : 0),
      lunch_required: hasExplicitMealFlags ? requestedLunch :
        ((option.tboMultiBatchStay ? /AP|LUNCH|ALL/ : /MAP|AP|LUNCH|ALL/).test(meal) ? 1 : 0),
      dinner_required: hasExplicitMealFlags ? requestedDinner : (/MAP|AP|DINNER|ALL/.test(meal) ? 1 : 0),
      status: 1,
      deleted: 0,
      updatedon: new Date(),
    };
    if (room) {
      await tx.dvi_itinerary_plan_hotel_room_details.update({
        where: { itinerary_plan_hotel_room_details_ID: room.itinerary_plan_hotel_room_details_ID },
        data: roomData,
      });
    } else {
      await tx.dvi_itinerary_plan_hotel_room_details.create({
        data: {
          itinerary_plan_hotel_details_id: selection.itinerary_plan_hotel_details_ID,
          createdby: createdBy || selection.createdby || 0,
          createdon: new Date(),
          ...roomData,
        },
      });
    }
  }

  private buildChange(
    changeType: HotelAvailabilityChangeType,
    selection: any,
    option: any,
    extra: Partial<HotelAvailabilityChange> = {},
  ): HotelAvailabilityChange {
    const routeId = Number(selection?.itinerary_route_id || option?.itineraryRouteId || 0);
    const groupType = Number(selection?.group_type || option?.groupType || 0);
    const date = option?.date || option?.checkInDate || selection?.itinerary_route_date || null;
    return {
      changeType,
      selectionId: Number(selection?.itinerary_plan_hotel_details_ID || 0) || undefined,
      routeId,
      day: option?.day ?? null,
      date: date ? new Date(String(date)).toISOString().slice(0, 10) : null,
      destination: option?.destination || selection?.itinerary_route_location || null,
      groupType,
      selectionOrigin: selection ? selectionOriginFromRow(selection) : undefined,
      ...extra,
    };
  }

  private toDate(value: unknown): Date {
    const parsed = value ? new Date(String(value)) : new Date();
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  }

  private toDateOnly(value: unknown): string {
    const parsed = value instanceof Date ? value : new Date(String(value || ''));
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
  }

  private addDays(date: Date, days: number): Date {
    const result = new Date(date);
    result.setUTCDate(result.getUTCDate() + Math.max(1, days || 1));
    return result;
  }
}
