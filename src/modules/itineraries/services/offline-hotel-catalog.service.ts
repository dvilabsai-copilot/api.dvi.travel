import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';
import { HotelPricingService } from '../hotels/hotel-pricing.service';
import { HotelSearchResult, RoomType } from '../../hotels/interfaces/hotel-provider.interface';
import { inferCanonicalHotelRatePlanCode } from '../../hotels/hotel-rate-plans';
import { HotelAvailabilityTimingLogger } from './hotel-availability-timing.logger';
import { normalizeHotelDisplayName } from '../utils/hotel-selection-identity.util';
import { ReferenceDataCacheService } from '../../../common/cache/reference-data-cache.service';
import { HotelGalleryService } from '../../hotels/services/hotel-gallery.service';
import { withEarlyArrivalHotelCheckIn } from '../utils/early-arrival-hotel-window.util';
import { OfflineHotelMealPricingService } from './offline-hotel-meal-pricing.service';
import { isHouseboatOnlyCity, loadHouseboatCities, sameHouseboatPreference } from '../utils/houseboat-city-policy.util';
import {
  mealFlagsFromRoom,
  OfflineMealBreakdown,
} from '../utils/offline-hotel-meal-plan.util';

type StayBlock = {
  destination: string;
  checkInDate: string;
  checkOutDate: string;
  routeIds: number[];
};

type OfflineRoomOffer = {
  roomId: number;
  roomTypeId: number;
roomTitle: string;
bookingCode: string;
ratePlanId?: string;
isDefaultRatePlan?: boolean;
mealPlan: string;
nightlyBase: number[];
  nightlyMargin: number[];
  nightlyMarginPercentage: number[];
  nightlySell: number[];
  nightlyRoomCost: number[];
  nightlyExtraBedCost: number[];
  nightlyChildWithBedCost: number[];
  nightlyChildWithoutBedCost: number[];
  hotelMarginPercentage: number;
  baseTotalPrice: number;
  hotelMarginTotalAmount: number;
  totalStayPrice: number;
  pricePerNight: number;
  roomCount: number;
  extraBedRate: number;
  childWithBedRate: number;
  childWithoutBedRate: number;
  extraBedAmount: number;
  childWithBedAmount: number;
  childWithoutBedAmount: number;
  mealPlanBreakdown: OfflineMealBreakdown;
  nightlyMealPlanBreakdown: OfflineMealBreakdown[];
  availableDates: string[];
  unavailableDates: string[];
  completeStayBookable: boolean;
};

type SupplementCounts = {
  extraBedCount: number;
  childWithBedCount: number;
  childWithoutBedCount: number;
};

export function selectOfflineRouteNightlyRate(
  offer: Pick<OfflineRoomOffer, 'nightlyBase' | 'nightlyMargin' | 'nightlySell' | 'nightlyRoomCost' | 'nightlyExtraBedCost' | 'nightlyChildWithBedCost' | 'nightlyChildWithoutBedCost' | 'roomCount'> & {
    nightlyMealPlanBreakdown?: OfflineMealBreakdown[];
  },
  dates: string[],
  routeDate: string,
) {
  const index = dates.indexOf(String(routeDate || '').slice(0, 10));
  const fallbackIndex = 0;
  const selectedIndex = index >= 0 ? index : fallbackIndex;
  const roomCount = Math.max(Number(offer.roomCount || 1), 1);
  const baseAmount = Number(offer.nightlyBase[selectedIndex] || 0);
  const marginAmount = Number(offer.nightlyMargin[selectedIndex] || 0);
  const sellAmount = Number(offer.nightlySell[selectedIndex] || 0);
  return {
    index: selectedIndex,
    baseAmount,
    marginAmount,
    sellAmount,
    ...(Array.isArray(offer.nightlyRoomCost)
      ? { roomCost: Number(offer.nightlyRoomCost[selectedIndex] || 0) }
      : {}),
    ...(Array.isArray(offer.nightlyExtraBedCost)
      ? { extraBedCost: Number(offer.nightlyExtraBedCost[selectedIndex] || 0) }
      : {}),
    ...(Array.isArray(offer.nightlyChildWithBedCost)
      ? { childWithBedCost: Number(offer.nightlyChildWithBedCost[selectedIndex] || 0) }
      : {}),
    ...(Array.isArray(offer.nightlyChildWithoutBedCost)
      ? { childWithoutBedCost: Number(offer.nightlyChildWithoutBedCost[selectedIndex] || 0) }
      : {}),
    ...(Array.isArray(offer.nightlyMealPlanBreakdown)
      ? { mealPlanBreakdown: offer.nightlyMealPlanBreakdown[selectedIndex] }
      : {}),
    basePricePerNight: Number((baseAmount / roomCount).toFixed(2)),
  };
}

/** Select the canonical room charge from SINGLE/DOUBLE only. */
export function selectOfflineRoomRate(
  occupancyRates: Record<string, unknown>,
  adults = 2,
  roomCount = 1,
): number {
  const adultsPerRoom = Math.max(
    Math.ceil(Math.max(Number(adults || 0), 1) / Math.max(Number(roomCount || 1), 1)),
    1,
  );
  const key = adultsPerRoom === 1 ? 'SINGLE' : 'DOUBLE';
  const rate = Number(occupancyRates?.[key]);
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

/** Resolve an occupancy row using the same latest-covering-row rule as admin. */
export function selectAdminMatchingOccupancyRow(rows: any[], target: number): any | undefined {
  return rows
    .filter((row: any) => {
      const start = new Date(row.start_date).getTime();
      const end = new Date(row.end_date).getTime();
      return Number.isFinite(start) && Number.isFinite(end) && start <= target && end >= target;
    })
    .sort((a: any, b: any) => new Date(b.received_at || 0).getTime() - new Date(a.received_at || 0).getTime())[0];
}

// Offline availability exposes both route-night amounts and complete-stay
// amounts. The route-night fields are used when persisting one itinerary row;
// the explicit stay fields remain complete-stay values for callers that price
// or validate the continuous selection.
const oneNightRoomBase = (offer: OfflineRoomOffer): number =>
  Number((offer.nightlyBase[0] || 0).toFixed(2));

const oneRoomNightBase = (offer: OfflineRoomOffer): number =>
  Number((oneNightRoomBase(offer) / Math.max(Number(offer.roomCount || 1), 1)).toFixed(2));

export type OfflineRateResolution = {
  provider: 'offline';
  hotelId: number;
  canonicalHotelId: number;
  hotelCode: string;
  providerHotelCode: string;
  hotelName: string;
  category: number;
  /** The active route on the selected itinerary. */
  routeId: number;
  earlyArrivalCheckInDate?: string;
  routeDate: string;
  rateOptionId: string;
  bookingCode: string;
  searchReference: string;
  roomId: number;
  roomTypeId: number;
  roomType: string;
  mealPlan: string;
  mealPlanCode: string;
  roomCount: number;
  pricePerNight: number;
  basePricePerNight: number;
  baseTotalPrice: number;
  totalRoomCost: number;
  totalExtraBedCost: number;
  totalChildWithBedCost: number;
  totalChildWithoutBedCost: number;
  extraBedCount: number;
  childWithBedCount: number;
  childWithoutBedCount: number;
  hotelMarginBaseAmount: number;
  hotelMarginPercentage: number;
  hotelMarginAmount: number;
  hotelMarginTotalAmount: number;
  totalStayPrice: number;
  numberOfNights: number;
  extraBedRate: number;
  extraBedAmount: number;
  childWithBedRate: number;
  childWithBedAmount: number;
  childWithoutBedRate: number;
  childWithoutBedAmount: number;
  mealPlanBreakdown: OfflineMealBreakdown;
  nightlyMealPlanBreakdown: OfflineMealBreakdown[];
  currency: string;
  nightlyRates: OfflineRouteNight[];
};

type OfflineRouteNight = {
  date: string;
  baseAmount: number;
  marginPercentage: number;
  marginAmount: number;
  sellAmount: number;
  roomCost?: number;
  extraBedAmount?: number;
  childWithBedAmount?: number;
  childWithoutBedAmount?: number;
  mealPlanBreakdown?: OfflineMealBreakdown;
};

/** The first travel row carries both verified nights when early check-in adds a hotel-only night. */
export function resolveOfflineRouteCharge(
  nightlyRates: OfflineRouteNight[],
  routeDate: string,
  previousNightDate?: string,
): OfflineRouteNight | undefined {
  const arrival = nightlyRates.find(night => night.date === routeDate);
  if (!previousNightDate || !arrival) return arrival;
  const previousNight = nightlyRates.find(night => night.date === previousNightDate);
  if (!previousNight || !(previousNight.sellAmount > 0 && arrival.sellAmount > 0)) return undefined;

  const sum = (left?: number, right?: number) => Number(((left || 0) + (right || 0)).toFixed(2));
  const earlyMeals = previousNight.mealPlanBreakdown;
  const arrivalMeals = arrival.mealPlanBreakdown;
  const meals = arrivalMeals || earlyMeals;
  return {
    ...arrival,
    baseAmount: sum(previousNight.baseAmount, arrival.baseAmount),
    roomCost: sum(previousNight.roomCost, arrival.roomCost),
    sellAmount: sum(previousNight.sellAmount, arrival.sellAmount),
    marginAmount: sum(previousNight.marginAmount, arrival.marginAmount),
    extraBedAmount: sum(previousNight.extraBedAmount, arrival.extraBedAmount),
    childWithBedAmount: sum(previousNight.childWithBedAmount, arrival.childWithBedAmount),
    childWithoutBedAmount: sum(previousNight.childWithoutBedAmount, arrival.childWithoutBedAmount),
    ...(meals ? { mealPlanBreakdown: {
      ...meals,
      totalBreakfastCost: sum(earlyMeals?.totalBreakfastCost, arrivalMeals?.totalBreakfastCost),
      totalLunchCost: sum(earlyMeals?.totalLunchCost, arrivalMeals?.totalLunchCost),
      totalDinnerCost: sum(earlyMeals?.totalDinnerCost, arrivalMeals?.totalDinnerCost),
      totalMealPlanCost: sum(earlyMeals?.totalMealPlanCost, arrivalMeals?.totalMealPlanCost),
    } } : {}),
  };
}

type OfflineCatalogRows = {
  roomsByHotel: Map<number, any[]>;
  ratePlansByRoom: Map<number, any[]>;
  activeRoomTypeIds: Set<number>;
  occupancyRatesByRoomPlan: Map<string, any[]>;
  inventoryByHotelRoom: Map<string, any[]>;
  legacyPricebookByRoom: Map<string, any[]>;
  mealPricebookByHotelDate: Map<number, Map<string, { breakfast: number; lunch: number; dinner: number }>>;
};

const PRICEBOOK_MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

const pricebookMonthMatches = (value: unknown, month: number): boolean => {
  const normalized = String(value || '').trim().toLowerCase();
  const monthName = PRICEBOOK_MONTH_NAMES[month - 1];
  return normalized === String(month) ||
    normalized === String(month).padStart(2, '0') ||
    normalized === monthName ||
    normalized === monthName?.slice(0, 3);
};

const selectPricebookRate = (rows: any[], priceType: number, date: string): number => {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return 0;
  const year = String(parsed.getUTCFullYear());
  const month = parsed.getUTCMonth() + 1;
  const dayKey = `day_${parsed.getUTCDate()}`;
  const candidates = rows
    .filter((row) => Number(row.price_type || 0) === priceType &&
      String(row.year || '').trim() === year &&
      pricebookMonthMatches(row.month, month) &&
      Number(row[dayKey] || 0) > 0)
    .sort((a, b) => new Date(b.updatedon || b.createdon || 0).getTime() - new Date(a.updatedon || a.createdon || 0).getTime());
  return Number(candidates[0]?.[dayKey] || 0);
};

/**
 * Route data contains both customer-facing names and supplier/city-master
 * names. Keep this list deliberately small: aliases may broaden the hotel
 * search, so an unverified landmark must not silently become a city.
 */
const OFFLINE_DESTINATION_ALIASES: Record<string, string[]> = {
  // Alleppey and Alappuzha are the same destination in the city master.
  // Keep both the canonical name and the legacy Alleppey spelling so hotels
  // stored under either city code remain discoverable.
  alleppey: ['Alappuzha'],
  allepe: ['Alappuzha'],
  alappuzha: ['Alleppey'],
  bangalore: ['Bengaluru'],
  bengaluru: ['Bangalore'],
  cochin: ['Kochi'],
  kochi: ['Cochin'],
  chikmagaluru: ['Chikmagalur'],
  chikmagalur: ['Chikmagaluru'],
  trichy: ['Tiruchirappalli'],
  tiruchirappalli: ['Trichy'],
  tirupathi: ['Tirupati'],
  tirupati: ['Tirupathi'],
  pondicherry: ['Puducherry'],
  puducherry: ['Pondicherry'],
  // Route destinations may contain a locality/landmark while the hotel
  // catalog is keyed by the canonical city. Keep these verified Chennai
  // mappings explicit instead of broadening every unknown landmark.
  'chennai koyembedu': ['Chennai'],
  'ecr beach': ['Chennai'],
  trivandrum: ['Thiruvananthapuram'],
  thiruvananthapuram: ['Trivandrum'],
  // Cherai is also maintained as the more specific Cherai Beach locality.
  cherai: ['Cherai Beach'],
  'cherai beach': ['Cherai'],
};

@Injectable()
export class OfflineHotelCatalogService {
  private readonly logger = new Logger(OfflineHotelCatalogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotelPricingService: HotelPricingService,
    private readonly referenceCache?: ReferenceDataCacheService,
    private readonly hotelGallery?: HotelGalleryService,
    private readonly offlineHotelMealPricingService?: OfflineHotelMealPricingService,
  ) {}

  async searchOfflineHotels(criteria: {
    cityCode: string;
    checkInDate: string;
    checkOutDate: string;
    roomCount: number;
    adultCount?: number;
    childCount?: number;
    childAges?: number[];
    requestedMealPlanCode?: string;
  }): Promise<HotelSearchResult[]> {
    const hotels = await this.fetchOfflineHotelsForStayBlock({
      destination: String(criteria.cityCode || '').trim(),
      checkInDate: String(criteria.checkInDate || '').slice(0, 10),
      checkOutDate: String(criteria.checkOutDate || '').slice(0, 10),
      routeIds: [],
    }, Math.max(Number(criteria.roomCount || 1), 1), `adults:${Number(criteria.adultCount || 0)}|children:${Number(criteria.childCount || 0)}|ages:${(criteria.childAges || []).join(',')}|meal:${inferCanonicalHotelRatePlanCode(criteria.requestedMealPlanCode) || 'ANY'}`, Number(criteria.adultCount || 0), Number(criteria.childCount || 0), undefined, undefined, String(criteria.requestedMealPlanCode || ''));
    return hotels;
  }

  async fetchOfflineHotelsForRoutes(
    routes: any[],
    noOfNights: number,
    guestNationality: string,
    roomCount: number = 1,
    adultCount: number = 2,
    childCount: number = 0,
    childAges: number[] = [],
    requestedMealPlanCode = '',
    preferredCategories: number[] = [],
    supplementCounts: Partial<SupplementCounts> = {},
  ): Promise<Map<number, HotelSearchResult[]>> {
    const startedAt = Date.now();
    const hotelsByRoute = new Map<number, HotelSearchResult[]>();
    const stayBlocks = this.buildStayBlocks(routes, noOfNights);
    const houseboatCities = await loadHouseboatCities(this.prisma);
    const houseboatBlocks = new Set(stayBlocks.filter(block => isHouseboatOnlyCity(block.destination, houseboatCities)));
    const houseboatCategory = houseboatBlocks.size > 0
      ? await this.prisma.dvi_hotel_category.findFirst({
          where: { hotel_category_code: 'HOUSEBOAT', status: 1, deleted: 0 },
          select: { hotel_category_id: true },
        })
      : null;
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_STAGE', {
      stage: 'build-stay-blocks',
      durationMs: Date.now() - startedAt,
      routeCount: routes?.length || 0,
      stayBlockCount: stayBlocks.length,
    });

    this.logger.log(
      `Offline hotel catalog processing ${stayBlocks.length} stay block(s) ` +
        `for roomCount=${roomCount}, adults=${adultCount}, children=${childCount}, nationality=${guestNationality || 'n/a'}`,
    );

    const occupancyKey = `adults:${adultCount}|children:${childCount}|ages:${childAges.join(',')}|meal:${inferCanonicalHotelRatePlanCode(requestedMealPlanCode) || 'ANY'}`;
    const hotelLoadStartedAt = Date.now();
    const hotelsByBlock = await this.loadHotelsByStayBlock(stayBlocks, roomCount, occupancyKey);
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_STAGE', {
      stage: 'hotel-master-load',
      durationMs: Date.now() - hotelLoadStartedAt,
      stayBlockCount: stayBlocks.length,
      hotelCount: Array.from(hotelsByBlock.values()).reduce((sum, rows) => sum + rows.length, 0),
    });
    const allHotels = Array.from(
      new Map(
        Array.from(hotelsByBlock.values())
          .flat()
          .map((hotel: any) => [Number(hotel.hotel_id), hotel]),
      ).values(),
    );
    const catalogLoadStartedAt = Date.now();
    const requestedDates = Array.from(new Set(
      stayBlocks.flatMap((block) => this.getNightDates(block.checkInDate, block.checkOutDate)),
    ));
    const catalogRows = await this.loadCatalogRows(allHotels, requestedDates);
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_STAGE', {
      stage: 'room-and-price-catalog-load',
      durationMs: Date.now() - catalogLoadStartedAt,
      hotelCount: allHotels.length,
      roomCount: Array.from(catalogRows.roomsByHotel.values()).reduce((sum, rows) => sum + rows.length, 0),
      priceRowCount: Array.from(catalogRows.occupancyRatesByRoomPlan.values()).reduce((sum, rows) => sum + rows.length, 0),
    });

    const offerBuildStartedAt = Date.now();
    for (const block of stayBlocks) {
      const properties = hotelsByBlock.get(this.blockCacheKey(block, roomCount, occupancyKey)) || [];
      const houseboats = houseboatBlocks.has(block) && houseboatCategory
        ? properties.filter(hotel => hotel.hotel_category === houseboatCategory.hotel_category_id)
        : [];
      const fetchOffers = (hotels: typeof properties, mealPlan: string, requireMealPlan = false) => this.fetchOfflineHotelsForStayBlock(
        block,
        roomCount,
        occupancyKey,
        adultCount,
        childCount,
        catalogRows,
        hotels,
        mealPlan,
        supplementCounts,
        requireMealPlan,
      );
      const fetchedHotels = await fetchOffers(
        houseboats.length ? properties.filter(hotel => hotel.hotel_category !== houseboatCategory?.hotel_category_id) : properties,
        requestedMealPlanCode,
      );
      const houseboatOffers = houseboats.length ? await fetchOffers(houseboats, 'AP', true) : [];
      const preferredCategorySet = new Set(
        (preferredCategories || [])
          .map(Number)
          .filter((category) => Number.isFinite(category) && category > 0),
      );
      const hotels = preferredCategorySet.size > 0
        ? fetchedHotels.filter((hotel: any) => preferredCategorySet.has(Number(hotel.rating || hotel.category || 0)))
        : fetchedHotels;
      hotels.push(...houseboatOffers.filter(hotel => hotel.mealPlanCode === 'AP').map(hotel => ({
        ...hotel, hotelCategoryCode: 'HOUSEBOAT', isHouseboat: true, houseboatOnly: true,
      })));

      for (const routeId of block.routeIds) {
        hotelsByRoute.set(routeId, hotels);
      }
    }
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_STAGE', {
      stage: 'offer-build-and-response-shape',
      durationMs: Date.now() - offerBuildStartedAt,
      stayBlockCount: stayBlocks.length,
      routeCount: hotelsByRoute.size,
      hotelResultCount: Array.from(hotelsByRoute.values()).reduce((sum, rows) => sum + rows.length, 0),
    });

    for (const route of routes || []) {
      const routeId = Number((route as any)?.itinerary_route_ID || 0);
      if (routeId > 0 && !hotelsByRoute.has(routeId)) {
        hotelsByRoute.set(routeId, []);
      }
    }

    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_STAGE', {
      stage: 'total',
      durationMs: Date.now() - startedAt,
      stayBlockCount: stayBlocks.length,
      routeCount: hotelsByRoute.size,
    });
    return hotelsByRoute;
  }

  async fetchSelectedHotelRates(params: {
    routes: any[];
    routeId: number;
    noOfNights: number;
    hotelCode: string;
    roomCount: number;
    adultCount: number;
    childCount: number;
    supplementCounts: Partial<SupplementCounts>;
  }): Promise<HotelSearchResult[]> {
    const block = this.buildStayBlocks(params.routes, params.noOfNights)
      .find(stay => stay.routeIds.includes(params.routeId));
    if (!block) return [];

    const occupancyKey = 'selected-hotel';
    const hotelsByBlock = await this.loadHotelsByStayBlock([block], params.roomCount, occupancyKey);
    const numericHotelCode = params.hotelCode.match(/(?:^|[^0-9])(\d+)$/)?.[1];
    const hotels = (hotelsByBlock.get(this.blockCacheKey(block, params.roomCount, occupancyKey)) || [])
      .filter(hotel => [hotel.hotel_code, hotel.hotel_id].some(value => {
        const code = String(value ?? '').trim();
        return code === params.hotelCode || code === numericHotelCode;
      }));
    if (hotels.length === 0) return [];

    const dates = this.getNightDates(block.checkInDate, block.checkOutDate);
    const catalog = await this.loadCatalogRows(hotels, dates);
    // Keep the default result for existing selections. Use the existing
    // explicit-plan validation to expose other fully priced stay options.
    // A legacy room reference is shared across plans, so keep separate
    // parent results for each plan while retaining the existing reference.
    const results = await Promise.all(['', 'CP', 'MAP', 'AP'].map(code =>
      this.fetchOfflineHotelsForStayBlock(
        block, params.roomCount, occupancyKey, params.adultCount, params.childCount,
        catalog, hotels, code, params.supplementCounts,
      ),
    ));
    return results.flat();
  }

  private buildStayBlocks(routes: any[], noOfNights: number): StayBlock[] {
    const blocks: StayBlock[] = [];
    const totalRoutes = routes.length;
    let currentBlock:
      | {
          destination: string;
          checkInDate: string;
          checkOutDate: string;
          routeIds: number[];
          lastDate: Date;
        }
      | null = null;

    for (let routeIndex = 0; routeIndex < routes.length; routeIndex++) {
      const route = routes[routeIndex];
      const isLastRoute = routeIndex === totalRoutes - 1;
      if (isLastRoute && routeIndex >= noOfNights) {
        continue;
      }

      const routeId = Number((route as any).itinerary_route_ID || 0);
      const destination = String((route as any).next_visiting_location || (route as any).location_name || '').trim();
      const routeDate = new Date((route as any).itinerary_route_date);
      if (!routeId || Number.isNaN(routeDate.getTime())) {
        continue;
      }

      const checkInDate = routeDate.toISOString().slice(0, 10);
      const nextDay = new Date(routeDate.getTime() + 24 * 60 * 60 * 1000);
      const checkOutDate = nextDay.toISOString().slice(0, 10);

      if (!currentBlock) {
        currentBlock = {
          destination,
          checkInDate: String(route.hotelCheckInDate || checkInDate),
          checkOutDate,
          routeIds: [routeId],
          lastDate: routeDate,
        };
        continue;
      }

      const isSameDestination = destination === currentBlock.destination;
      const isConsecutiveDay =
        routeDate.getTime() - currentBlock.lastDate.getTime() === 24 * 60 * 60 * 1000;

      if (isSameDestination && isConsecutiveDay && sameHouseboatPreference(route, routes[routeIndex - 1])) {
        currentBlock.checkOutDate = checkOutDate;
        currentBlock.routeIds.push(routeId);
        currentBlock.lastDate = routeDate;
      } else {
        blocks.push({
          destination: currentBlock.destination,
          checkInDate: currentBlock.checkInDate,
          checkOutDate: currentBlock.checkOutDate,
          routeIds: currentBlock.routeIds,
        });

        currentBlock = {
          destination,
          checkInDate,
          checkOutDate,
          routeIds: [routeId],
          lastDate: routeDate,
        };
      }
    }

    if (currentBlock) {
      blocks.push({
        destination: currentBlock.destination,
        checkInDate: currentBlock.checkInDate,
        checkOutDate: currentBlock.checkOutDate,
        routeIds: currentBlock.routeIds,
      });
    }

    return blocks;
  }

  private async fetchOfflineHotelsForStayBlock(
    block: StayBlock,
    roomCount: number,
    occupancyKey = '',
    adultCount = 0,
    childCount = 0,
    catalogRows?: OfflineCatalogRows,
    prefetchedHotels?: any[],
    requestedMealPlanCode = '',
    supplementCounts: Partial<SupplementCounts> = {},
    requireMealPlan = false,
  ): Promise<HotelSearchResult[]> {
    const dateList = this.getNightDates(block.checkInDate, block.checkOutDate);
    if (dateList.length === 0) {
      return [];
    }

    const cityCandidates = prefetchedHotels ? [] : await this.resolveCityCandidates(block.destination);
    if (!prefetchedHotels && cityCandidates.length === 0) {
      return [];
    }

    const hotels = prefetchedHotels || await this.prisma.dvi_hotel.findMany({
      where: {
        status: 1,
        deleted: false,
        axisrooms_enabled: 0,
        staah_enabled: 0,
        AND: [
          { OR: [{ resavenue_hotel_code: null }, { resavenue_hotel_code: '' }] },
          { OR: [{ tbo_hotel_code: null }, { tbo_hotel_code: '' }] },
        ],
        OR: [
          { hotel_city: { in: cityCandidates } },
          { hotel_state: { in: cityCandidates } },
        ],
      },
      select: {
        hotel_id: true,
        hotel_name: true,
        hotel_code: true,
        hotel_city: true,
        hotel_state: true,
        hotel_address: true,
        hotel_latitude: true,
        hotel_longitude: true,
        hotel_category: true,
        hotel_margin: true,
        hotel_margin_gst_type: true,
        hotel_margin_gst_percentage: true,
        hotel_cancel_policy: true,
      },
    });

    const galleryByHotel = await this.hotelGallery?.getHotelImagesForHotels(
      (hotels as any[]).map((hotel) => Number(hotel.hotel_id)),
    );
    const results: HotelSearchResult[] = [];
    for (const hotel of hotels as any[]) {
      const gallery = galleryByHotel?.get(Number(hotel.hotel_id)) || [];
      const allOffers = await this.buildRoomOffers(hotel, dateList, roomCount, adultCount, childCount, catalogRows, requestedMealPlanCode, supplementCounts);
      const offers = requireMealPlan
        ? allOffers.filter(offer => (offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan) === requestedMealPlanCode)
        : allOffers;
      if (offers.length === 0) {
        continue;
      }
// Keep the original default-plan preference for automatic selection.
// Other valid plans remain available for manual selection.
const bestOffer = (
  !inferCanonicalHotelRatePlanCode(requestedMealPlanCode)
    ? offers.find((offer) => offer.isDefaultRatePlan)
    : undefined
) || offers[0];
      const completeStayBookable = bestOffer.completeStayBookable;
      const availableDates = [...bestOffer.availableDates];
      const unavailableDates = [...bestOffer.unavailableDates];
      const availabilityMessage = completeStayBookable
        ? 'Price subject to hotel approval'
        : `Not available on ${unavailableDates.join(', ')}. The continuous stay is unavailable because rates are missing for another linked night.`;
      const roomTypes: RoomType[] = offers.map((offer) => ({
        roomCode: this.getRateOptionId(Number(hotel.hotel_id), offer, dateList[0], dateList[dateList.length - 1]),
        roomName: `${offer.roomTitle} - ${offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan}`,
        bedType: '',
        capacity: roomCount,
        price: offer.totalStayPrice,
        cancellationPolicy: '',
      }));

      results.push({
        provider: 'offline',
        providerDisplayName: 'Offline',
        hotelCode: String(hotel.hotel_code || '').trim(),
        hotelName: normalizeHotelDisplayName(hotel.hotel_name) || 'Hotel',
        cityCode: String(hotel.hotel_city || ''),
        address: String(hotel.hotel_address || ''),
        latitude: hotel.hotel_latitude ?? null,
        longitude: hotel.hotel_longitude ?? null,
        rating: Number(hotel.hotel_category || 0),
        category: hotel.hotel_category ? String(hotel.hotel_category) : undefined,
        facilities: [],
        amenities: [],
        inclusions: [],
        rateConditions: [],
        cancellationPolicy: this.normalizeTextList(hotel.hotel_cancel_policy),
        images: gallery.map((image) => image.url),
        primaryImageUrl: gallery.find((image) => image.isPrimary)?.url || null,
        price: bestOffer.totalStayPrice,
        netAmount: bestOffer.totalStayPrice,
        totalFare: bestOffer.totalStayPrice,
        currency: 'INR',
        roomTypes,
        roomType: bestOffer.roomTitle,
        mealPlan: bestOffer.mealPlanBreakdown.mealPlanCode || bestOffer.mealPlan,
        mealPlanCode: bestOffer.mealPlanBreakdown.mealPlanCode || bestOffer.mealPlan,
        mealPlanBreakdown: bestOffer.mealPlanBreakdown,
        searchReference: this.getRateOptionId(Number(hotel.hotel_id), bestOffer, dateList[0], dateList[dateList.length - 1]),
        bookingCode: this.getRateOptionId(Number(hotel.hotel_id), bestOffer, dateList[0], dateList[dateList.length - 1]),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
        supplementSummary: {
          hasSupplements: false,
          supplementCount: 0,
          atPropertyChargeCount: 0,
          requiresReview: false,
        },
        canonicalHotelId: Number(hotel.hotel_id || 0) || null,
        // Keep the complete stay context on the parent and every nested
        // option. The itinerary pane may request the second route directly;
        // without these fields the UI date filter only sees the first night
        // and drops otherwise valid room variants.
        routeIds: [...block.routeIds],
        checkInDate: block.checkInDate,
        checkOutDate: block.checkOutDate,
        availableDates,
        unavailableDates,
        completeStayDates: [...dateList],
        completeStayBookable,
        pricePerNight: bestOffer.pricePerNight,
        basePricePerNight: oneRoomNightBase(bestOffer),
        baseTotalPrice: oneNightRoomBase(bestOffer),
        hotelMarginPercentage: bestOffer.hotelMarginPercentage,
        hotelMarginAmount: bestOffer.nightlyMargin[0] || 0,
        hotelMarginTotalAmount: bestOffer.hotelMarginTotalAmount,
        totalStayPrice: bestOffer.totalStayPrice,
        numberOfNights: dateList.length,
        extraBedRate: bestOffer.extraBedRate,
        extraBedAmount: bestOffer.extraBedAmount,
        childWithBedRate: bestOffer.childWithBedRate,
        childWithBedAmount: bestOffer.childWithBedAmount,
        childWithoutBedRate: bestOffer.childWithoutBedRate,
        childWithoutBedAmount: bestOffer.childWithoutBedAmount,
        totalRoomCost: bestOffer.nightlyRoomCost[0] || 0,
        totalExtraBedCost: bestOffer.nightlyExtraBedCost[0] || 0,
        totalChildWithBedCost: bestOffer.nightlyChildWithBedCost[0] || 0,
        totalChildWithoutBedCost: bestOffer.nightlyChildWithoutBedCost[0] || 0,
        nightlyMealPlanBreakdown: bestOffer.nightlyMealPlanBreakdown,
        nightlyRates: this.getOfferNightlyRates(bestOffer, dateList),
        priceLabel: 'Price subject to hotel approval',
        priceSource: 'DATABASE',
        bookingMode: 'MANUAL_APPROVAL',
        availabilityStatus: completeStayBookable ? 'OFFLINE_APPROVAL_REQUIRED' : 'NO_AVAILABILITY',
        availabilityMessage,
        requiresHotelApproval: true,
        isLiveRate: false,
        isLiveBookable: false,
        isSelectable: completeStayBookable,
        approvalStatus: 'NOT_REQUESTED',
        manualConfirmationStatus: 'NOT_STARTED',
        isBookable: completeStayBookable,
        externalStay: false,
        rateOptionId: this.getRateOptionId(Number(hotel.hotel_id), bestOffer, dateList[0], dateList[dateList.length - 1]),
        selectionKey: this.getRateOptionId(Number(hotel.hotel_id), bestOffer, dateList[0], dateList[dateList.length - 1]),
        roomId: bestOffer.roomId,
        roomTypeId: bestOffer.roomTypeId,
        rateOptions: offers.map((offer) => ({
          rateOptionId: this.getRateOptionId(Number(hotel.hotel_id), offer, dateList[0], dateList[dateList.length - 1]),
          canonicalHotelId: Number(hotel.hotel_id),
          routeIds: [...block.routeIds],
          checkInDate: block.checkInDate,
          checkOutDate: block.checkOutDate,
          availableDates: [...offer.availableDates],
          unavailableDates: [...offer.unavailableDates],
          completeStayDates: [...dateList],
          completeStayBookable: offer.completeStayBookable,
          provider: 'offline',
          providerDisplayName: 'Offline',
          images: gallery.map((image) => image.url),
          primaryImageUrl: gallery.find((image) => image.isPrimary)?.url || null,
          providerHotelCode: String(hotel.hotel_code || '').trim(),
          hotelCode: String(hotel.hotel_code || '').trim(),
          roomId: offer.roomId,
          roomTypeId: offer.roomTypeId,
          selectionKey: this.getRateOptionId(Number(hotel.hotel_id), offer, dateList[0], dateList[dateList.length - 1]),
          roomType: offer.roomTitle,
          mealPlan: offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan,
          mealPlanCode: offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan,
          mealPlanBreakdown: offer.mealPlanBreakdown,
          nightlyMealPlanBreakdown: offer.nightlyMealPlanBreakdown,
          bookingMode: 'MANUAL_APPROVAL',
          priceSource: 'DATABASE',
          pricePerNight: offer.pricePerNight,
          basePricePerNight: oneRoomNightBase(offer),
          baseTotalPrice: oneNightRoomBase(offer),
          hotelMarginPercentage: offer.hotelMarginPercentage,
          hotelMarginAmount: offer.nightlyMargin[0] || 0,
          hotelMarginTotalAmount: offer.hotelMarginTotalAmount,
          totalStayPrice: offer.totalStayPrice,
          numberOfNights: dateList.length,
          extraBedRate: offer.extraBedRate,
          extraBedAmount: offer.extraBedAmount,
          childWithBedRate: offer.childWithBedRate,
          childWithBedAmount: offer.childWithBedAmount,
          childWithoutBedRate: offer.childWithoutBedRate,
          childWithoutBedAmount: offer.childWithoutBedAmount,
          totalRoomCost: offer.nightlyRoomCost[0] || 0,
          totalExtraBedCost: offer.nightlyExtraBedCost[0] || 0,
          totalChildWithBedCost: offer.nightlyChildWithBedCost[0] || 0,
          totalChildWithoutBedCost: offer.nightlyChildWithoutBedCost[0] || 0,
          currency: 'INR',
          priceLabel: 'Price subject to hotel approval',
          isLiveRate: false,
          isLiveBookable: false,
          isSelectable: offer.completeStayBookable,
          requiresHotelApproval: true,
          availabilityStatus: offer.completeStayBookable ? 'OFFLINE_APPROVAL_REQUIRED' : 'NO_AVAILABILITY',
          availabilityMessage: offer.completeStayBookable
            ? 'Price subject to hotel approval'
            : `Not available on ${offer.unavailableDates.join(', ')}. The continuous stay is unavailable because rates are missing for another linked night.`,
          approvalStatus: 'NOT_REQUESTED',
          manualConfirmationStatus: 'NOT_STARTED',
          nightlyRates: this.getOfferNightlyRates(offer, dateList),
        })),
        } as HotelSearchResult & Record<string, unknown>);

      // Alleppey only: expose existing, fully priced AP offers
      // as individual candidates for automatic recommendations.
      // Keep the original hotel result and manual rate options.
      const isAlleppey =
        /^(alleppey|alappuzha|allepe)$/i.test(
          String(block.destination || '').trim()
        );

      const isHouseboat =
        /\bhouse[\s-]*boats?\b/i.test(
          String(hotel.hotel_name || '')
        );

      if (isAlleppey && isHouseboat) {
        const parentHotel = results[results.length - 1];

        const apRateOptions = (
          Array.isArray(parentHotel.rateOptions)
            ? parentHotel.rateOptions
            : []
        ).filter((rate: any) => {
          const mealCode = inferCanonicalHotelRatePlanCode(
            String(rate.mealPlanCode || rate.mealPlan || '')
          );

          return (
            mealCode === 'AP' &&
            rate.completeStayBookable === true &&
            Number(rate.totalStayPrice || 0) > 0 &&
            Array.isArray(rate.nightlyRates) &&
            rate.nightlyRates.length === dateList.length &&
            rate.nightlyRates.every(
              (night: any, index: number) =>
                String(night.date || '').slice(0, 10) ===
                  dateList[index] &&
                Number(night.sellAmount || 0) > 0
            )
          );
        });

        for (const rate of apRateOptions) {
          const apTotal = Number(rate.totalStayPrice);

          results.push({
            ...parentHotel,
            ...rate,

            provider: 'offline',
            providerDisplayName: 'Offline',

            hotelName: parentHotel.hotelName,
            hotelCode: parentHotel.hotelCode,
            canonicalHotelId: Number(hotel.hotel_id),

            mealPlan: 'AP',
            mealPlanCode: 'AP',

            price: apTotal,
            netAmount: apTotal,
            totalFare: apTotal,
            totalStayPrice: apTotal,

            roomTypes: [
              {
                roomCode: String(rate.rateOptionId),
                roomName: String(rate.roomType || 'Room'),
                bedType: '',
                capacity: roomCount,
                price: apTotal,
                cancellationPolicy: '',
              },
            ],

            rateOptions: parentHotel.rateOptions,

            bookingMode: 'MANUAL_APPROVAL',
            priceSource: 'DATABASE',
            availabilityStatus: 'OFFLINE_APPROVAL_REQUIRED',
            availabilityMessage: 'Price subject to hotel approval',
            priceLabel: 'Price subject to hotel approval',

            requiresHotelApproval: true,
            isLiveRate: false,
            isLiveBookable: false,
            isSelectable: true,
            isBookable: true,

            routeIds: [...block.routeIds],
            checkInDate: block.checkInDate,
            checkOutDate: block.checkOutDate,
            numberOfNights: dateList.length,
            completeStayBookable: true,
          } as HotelSearchResult & Record<string, unknown>);
        }
      }
    }

    results.sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
    return results;
  }

  private blockCacheKey(block: StayBlock, roomCount: number, occupancyKey: string): string {
    return [
      block.destination,
      block.checkInDate,
      block.checkOutDate,
      Math.max(Number(roomCount || 1), 1),
      occupancyKey,
    ].join('|').toLowerCase();
  }

  private getOfferNightlyRates(offer: OfflineRoomOffer, dates: string[]) {
    return dates.map((date, index) => ({
      date,
      baseAmount: offer.nightlyBase[index],
      roomCost: offer.nightlyRoomCost[index],
      extraBedAmount: offer.nightlyExtraBedCost[index],
      childWithBedAmount: offer.nightlyChildWithBedCost[index],
      childWithoutBedAmount: offer.nightlyChildWithoutBedCost[index],
      marginPercentage: offer.nightlyMarginPercentage[index],
      marginAmount: offer.nightlyMargin[index],
      sellAmount: offer.nightlySell[index],
      mealPlanBreakdown: offer.nightlyMealPlanBreakdown[index],
    }));
  }

  /** Load hotel masters with SQL city predicates, once per logical stay block. */
  private async loadHotelsByStayBlock(
    blocks: StayBlock[],
    roomCount: number,
    occupancyKey: string,
  ): Promise<Map<string, any[]>> {
    const cityCandidatesByDestination = await this.resolveCityCandidatesForDestinations(
      blocks.map((block) => block.destination),
    );
    const entries = await Promise.all(blocks.map(async (block) => {
      const cacheKey = this.blockCacheKey(block, roomCount, occupancyKey);
      const cityCandidates = cityCandidatesByDestination.get(block.destination) || [];
      if (cityCandidates.length === 0) return [cacheKey, [] as any[]] as const;

      const cached = await this.referenceCache?.get<any[]>(`dvi-hotel:${cacheKey}`);
      if (cached) return [cacheKey, cached] as const;

      const hotels = await this.prisma.dvi_hotel.findMany({
        where: {
          status: 1,
          deleted: false,
          // Provider-mapped masters belong to live provider searches. Do not
          // load the same property again as an offline catalogue option.
          // Offline inventory is a master with no live provider mapping:
          // AxisRooms/STAAH flags are off and ResAvenue/TBO codes are empty.
          axisrooms_enabled: 0,
          staah_enabled: 0,
          AND: [
            { OR: [{ resavenue_hotel_code: null }, { resavenue_hotel_code: '' }] },
            { OR: [{ tbo_hotel_code: null }, { tbo_hotel_code: '' }] },
          ],
          OR: [
            { hotel_city: { in: cityCandidates } },
            { hotel_state: { in: cityCandidates } },
          ],
        },
        select: {
          hotel_id: true,
          hotel_name: true,
          hotel_code: true,
          hotel_city: true,
          hotel_state: true,
          hotel_address: true,
          hotel_latitude: true,
          hotel_longitude: true,
          hotel_category: true,
          axisrooms_enabled: true,
          staah_enabled: true,
          resavenue_hotel_code: true,
          tbo_hotel_code: true,
          hotel_margin: true,
          hotel_margin_gst_type: true,
          hotel_margin_gst_percentage: true,
          hotel_cancel_policy: true,
        },
      });
      await this.referenceCache?.set(`dvi-hotel:${cacheKey}`, hotels);
      return [cacheKey, hotels as any[]] as const;
    }));

    return new Map(entries);
  }

  /** Load all room, room-type, and monthly price rows in three bulk queries. */
  private async loadCatalogRows(hotels: any[], requestedDates: string[] = []): Promise<OfflineCatalogRows> {
    const hotelIds = Array.from(new Set(
      hotels.map((hotel) => Number(hotel.hotel_id || 0)).filter((id) => id > 0),
    ));
    if (hotelIds.length === 0) {
      return {
        roomsByHotel: new Map(),
        ratePlansByRoom: new Map(),
        activeRoomTypeIds: new Set(),
        occupancyRatesByRoomPlan: new Map(),
        inventoryByHotelRoom: new Map(),
        legacyPricebookByRoom: new Map(),
        mealPricebookByHotelDate: new Map(),
      };
    }

    const catalogCacheKey = `catalog:${hotelIds.sort((a, b) => a - b).join(',')}:${requestedDates.slice().sort().join(',')}`;
    const cachedCatalog = await this.referenceCache?.get<any>(catalogCacheKey);
    // Older catalog-cache entries predate meal-pricebook parity. Rebuild those
    // entries once so the new offline breakdown cannot remain empty until a
    // long-lived cache expires. Live-provider caches are not involved here.
    if (cachedCatalog && Array.isArray(cachedCatalog.mealPricebookByHotelDate) && Array.isArray(cachedCatalog.inventoryByHotelRoom) && Array.isArray(cachedCatalog.legacyPricebookByRoom)) {
      return {
        roomsByHotel: new Map(cachedCatalog.roomsByHotel || []),
        ratePlansByRoom: new Map(cachedCatalog.ratePlansByRoom || []),
        activeRoomTypeIds: new Set(cachedCatalog.activeRoomTypeIds || []),
        occupancyRatesByRoomPlan: new Map(cachedCatalog.occupancyRatesByRoomPlan || []),
        inventoryByHotelRoom: new Map(cachedCatalog.inventoryByHotelRoom || []),
        legacyPricebookByRoom: new Map(cachedCatalog.legacyPricebookByRoom || []),
        mealPricebookByHotelDate: new Map(
          (cachedCatalog.mealPricebookByHotelDate || []).map(([hotelId, entries]: [number, any[]]) => [
            Number(hotelId),
            new Map(entries || []),
          ]),
        ),
      };
    }

    const activeRoomsStartedAt = Date.now();
    const activeRooms = await this.prisma.dvi_hotel_rooms.findMany({
      where: { hotel_id: { in: hotelIds }, status: 1, deleted: 0 },
      select: {
        hotel_id: true,
        room_ID: true,
        room_type_id: true,
        room_title: true,
        room_ref_code: true,
        total_max_adults: true,
        total_max_childrens: true,
        breakfast_included: true,
        lunch_included: true,
        dinner_included: true,
      },
      orderBy: [{ room_type_id: 'asc' }, { room_ID: 'asc' }],
    });
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_QUERY', {
      query: 'active-rooms',
      durationMs: Date.now() - activeRoomsStartedAt,
      hotelCount: hotelIds.length,
      rowCount: activeRooms.length,
    });
    const roomsByHotel = new Map<number, any[]>();
    for (const room of activeRooms as any[]) {
      const hotelId = Number(room.hotel_id || 0) || (hotelIds.length === 1 ? hotelIds[0] : 0);
      const rows = roomsByHotel.get(hotelId) || [];
      rows.push(room);
      roomsByHotel.set(hotelId, rows);
    }

    const activeRoomIds = Array.from(new Set(
      (activeRooms as any[]).map((room) => Number(room.room_ID || 0)).filter((id) => id > 0),
    ));
    const activeRoomTypeIdsForPricebook = Array.from(new Set(
      (activeRooms as any[]).map((room) => Number(room.room_type_id || 0)).filter((id) => id > 0),
    ));
    const legacyPricebookRows = activeRoomIds.length > 0 || activeRoomTypeIdsForPricebook.length > 0
      ? await this.prisma.dvi_hotel_room_price_book.findMany({
          where: {
            hotel_id: { in: hotelIds },
            room_id: { in: [...activeRoomIds, 0] },
            room_type_id: { in: activeRoomTypeIdsForPricebook },
            price_type: { in: [0, 1, 2, 3] },
            status: 1,
            deleted: 0,
          },
        })
      : [];
    const legacyPricebookByRoom = new Map<string, any[]>();
    for (const row of legacyPricebookRows as any[]) {
      // Real rows always carry hotel_id. Keep the single-hotel fallback for
      // older test/import adapters that return only the scoped price columns.
      const rowHotelId = Number(row.hotel_id || 0) || (hotelIds.length === 1 ? hotelIds[0] : 0);
      const key = `${rowHotelId}|${Number(row.room_id || 0)}|${Number(row.room_type_id || 0)}`;
      const rows = legacyPricebookByRoom.get(key) || [];
      rows.push(row);
      legacyPricebookByRoom.set(key, rows);
    }

    const ratePlansByRoom = new Map<number, any[]>();
    const ratePlanModel = (this.prisma as any).dvi_hotel_room_rate_plan;
    if (ratePlanModel?.findMany) {
      const ratePlans = await ratePlanModel.findMany({
        where: { hotel_id: { in: hotelIds }, status: 1, deleted: 0 },
        select: { room_id: true, rateplan_id: true, rateplan_name: true, meal_plan_description: true, occupancy: true },
      });
      for (const plan of ratePlans as any[]) {
        const roomId = Number(plan.room_id || 0);
        if (roomId <= 0) continue;
        const rows = ratePlansByRoom.get(roomId) || [];
        rows.push(plan);
        ratePlansByRoom.set(roomId, rows);
      }
    }

    const roomTypeIds = Array.from(new Set(
      (activeRooms as any[]).map((room) => Number(room.room_type_id || 0)).filter((id) => id > 0),
    ));
    const roomTypeModel = (this.prisma as any).dvi_hotel_roomtype;
    const hasRoomTypeModel = Boolean(roomTypeModel?.findMany);
    const activeRoomTypesStartedAt = Date.now();
    const activeRoomTypes = hasRoomTypeModel && roomTypeIds.length > 0
      ? await roomTypeModel.findMany({
          where: { room_type_id: { in: roomTypeIds }, status: 1, deleted: 0 },
          select: { room_type_id: true },
        })
      : [];
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_QUERY', {
      query: 'active-room-types',
      durationMs: Date.now() - activeRoomTypesStartedAt,
      roomTypeCount: roomTypeIds.length,
      rowCount: activeRoomTypes.length,
    });
    const activeRoomTypeIds = new Set<number>(
      hasRoomTypeModel
        ? (activeRoomTypes as any[]).map((row) => Number(row.room_type_id)).filter((id) => id > 0)
        : roomTypeIds,
    );

    const occupancyRowsStartedAt = Date.now();
    const occupancyModel = (this.prisma as any).dvi_hotel_occupancy_rate;
    const occupancyRows = occupancyModel?.findMany ? await occupancyModel.findMany({
      where: {
        hotel_id: { in: hotelIds },
        // Fetch every rate interval intersecting the stay. Daily migrated
        // rows must not be filtered out by a multi-night range predicate.
        start_date: { lte: new Date(`${requestedDates[requestedDates.length - 1] || '2999-12-31'}T00:00:00.000Z`) },
        end_date: { gte: new Date(`${requestedDates[0] || '1900-01-01'}T00:00:00.000Z`) },
      },
      select: { hotel_id: true, room_id: true, rateplan_id: true, start_date: true, end_date: true, occupancy_rates: true, received_at: true },
    }) : [];
    HotelAvailabilityTimingLogger.log('OFFLINE_CATALOG_QUERY', {
      query: 'occupancy-rates', durationMs: Date.now() - occupancyRowsStartedAt,
      hotelCount: hotelIds.length, rowCount: occupancyRows.length,
    });
    const occupancyRatesByRoomPlan = new Map<string, any[]>();
    for (const row of occupancyRows as any[]) {
      const key = `${Number(row.hotel_id || 0)}|${Number(row.room_id || 0)}|${String(row.rateplan_id || '')}`;
      const rows = occupancyRatesByRoomPlan.get(key) || [];
      rows.push(row); occupancyRatesByRoomPlan.set(key, rows);

      // The canonical occupancy table is the source of truth for Offline
      // prices.  Some migrated hotels do not have a corresponding active row
      // in dvi_hotel_room_rate_plan, so synthesize only the metadata needed by
      // the offer builder from the canonical rate-plan id.  This does not
      // create or alter database rows and keeps the legacy rate-plan table out
      // of the Offline pricing path.
      const roomId = Number(row.room_id || 0);
      const rateplanId = String(row.rateplan_id || '').trim();
      if (roomId > 0 && rateplanId) {
        const plans = ratePlansByRoom.get(roomId) || [];
        if (!plans.some((plan: any) => String(plan.rateplan_id || '').trim() === rateplanId)) {
          plans.push({
            room_id: roomId,
            rateplan_id: rateplanId,
            rateplan_name: rateplanId,
            meal_plan_description: rateplanId,
            occupancy: null,
          });
          ratePlansByRoom.set(roomId, plans);
        }
      }
    }

    const inventoryByHotelRoom = new Map<string, any[]>();
    const availabilityModel = (this.prisma as any).dvi_hotel_room_availability;
    if (availabilityModel?.findMany && requestedDates.length > 0) {
      const inventoryRows = await availabilityModel.findMany({
        where: {
          hotel_id: { in: hotelIds },
          start_date: { lte: new Date(`${requestedDates[requestedDates.length - 1]}T00:00:00.000Z`) },
          end_date: { gte: new Date(`${requestedDates[0]}T00:00:00.000Z`) },
        },
        select: { hotel_id: true, room_id: true, start_date: true, end_date: true, free: true, received_at: true },
      });
      for (const row of inventoryRows as any[]) {
        const key = `${Number(row.hotel_id || 0)}|${Number(row.room_id || 0)}`;
        const rows = inventoryByHotelRoom.get(key) || [];
        rows.push(row);
        inventoryByHotelRoom.set(key, rows);
      }
    }

    const mealPricebookByHotelDate = this.offlineHotelMealPricingService
      ? await this.offlineHotelMealPricingService.loadPricebookByDate(hotelIds, requestedDates)
      : new Map();

    const result = { roomsByHotel, ratePlansByRoom, activeRoomTypeIds, occupancyRatesByRoomPlan, inventoryByHotelRoom, legacyPricebookByRoom, mealPricebookByHotelDate };
    await this.referenceCache?.set(catalogCacheKey, {
      roomsByHotel: Array.from(roomsByHotel.entries()),
      ratePlansByRoom: Array.from(ratePlansByRoom.entries()),
      activeRoomTypeIds: Array.from(activeRoomTypeIds),
      occupancyRatesByRoomPlan: Array.from(occupancyRatesByRoomPlan.entries()),
      inventoryByHotelRoom: Array.from(inventoryByHotelRoom.entries()),
      legacyPricebookByRoom: Array.from(legacyPricebookByRoom.entries()),
      mealPricebookByHotelDate: Array.from(mealPricebookByHotelDate.entries()).map(([hotelId, byDate]) => [
        hotelId,
        Array.from(byDate.entries()),
      ]),
    });
    return result;
  }

  clearCache(): void {
    // Kept for call-site compatibility; offline inventory is request-scoped.
  }

  private buildRoomOffersFromCatalogRows(
    hotel: any,
    dateList: string[],
    roomCount: number,
    adultCount: number,
    childCount: number,
    catalogRows: OfflineCatalogRows,
    marginRates: Awaited<ReturnType<HotelPricingService['resolveHotelMarginRatesByDate']>>,
    requestedMealPlanCode = '',
    supplementCounts: Partial<SupplementCounts> = {},
  ): OfflineRoomOffer[] {
    const hotelId = Number(hotel.hotel_id || 0);
    const roomsNeeded = Math.max(Number(roomCount || 1), 1);
    const counts: SupplementCounts = {
      extraBedCount: Math.max(Number(supplementCounts.extraBedCount || 0), 0),
      childWithBedCount: Math.max(Number(supplementCounts.childWithBedCount || 0), 0),
      childWithoutBedCount: Math.max(Number(supplementCounts.childWithoutBedCount || 0), 0),
    };
    const activeRooms = (catalogRows.roomsByHotel.get(hotelId) || []).filter((room: any) =>
      catalogRows.activeRoomTypeIds.has(Number(room.room_type_id || 0)),
    );
    const offers: OfflineRoomOffer[] = [];

    for (const room of activeRooms) {
      const roomTypeId = Number(room.room_type_id || 0);
      const roomPlans = catalogRows.ratePlansByRoom.get(Number(room.room_ID || 0)) || [];
      const requested = inferCanonicalHotelRatePlanCode(requestedMealPlanCode);

// Check every configured rate plan matching the requested meal plan.
// Existing per-plan pricing and full-stay validation remain unchanged.
const plansToOffer = requested
  ? roomPlans.filter(plan => this.resolveCatalogRatePlanCode(plan) === requested)
  : roomPlans;
const seenRatePlanIds = new Set<string>();

for (const plan of plansToOffer) {
  const ratePlanId = String(plan.rateplan_id || '');

  if (seenRatePlanIds.has(ratePlanId)) continue;
  seenRatePlanIds.add(ratePlanId);

  const isDefaultRatePlan = plan === roomPlans[0];

  // An alternative cannot be selected safely without its own identity.
  if (!isDefaultRatePlan && !ratePlanId.trim()) continue;

  const planMealCode = this.resolveCatalogRatePlanCode(plan) || this.resolveMealPlan(
    room,
    requestedMealPlanCode,
    catalogRows.ratePlansByRoom,
  );

  const matchingRateRows =
    catalogRows.occupancyRatesByRoomPlan.get(
      `${hotelId}|${Number(room.room_ID || 0)}|${ratePlanId}`
    ) || [];

  if (matchingRateRows.length === 0) continue;

  const nightlyBase: number[] = [];
      const nightlyMargin: number[] = [];
      const nightlySell: number[] = [];
      const nightlyRoomCost: number[] = [];
      const nightlyExtraBed: number[] = [];
      const nightlyChildWithBed: number[] = [];
      const nightlyChildWithoutBed: number[] = [];
      const nightlyMealPlanBreakdown: OfflineMealBreakdown[] = [];
      const unavailableDates: string[] = [];
const mealFlags = mealFlagsFromRoom(room, planMealCode);
      const appendUnavailableNight = (date: string): void => {
        unavailableDates.push(date);
        nightlyBase.push(0);
        nightlyMargin.push(0);
        nightlySell.push(0);
        nightlyRoomCost.push(0);
        nightlyExtraBed.push(0);
        nightlyChildWithBed.push(0);
        nightlyChildWithoutBed.push(0);
        nightlyMealPlanBreakdown.push({
          ...mealFlags,
          mealPlanCode: planMealCode,
          breakfastCostPerPerson: 0,
          lunchCostPerPerson: 0,
          dinnerCostPerPerson: 0,
          foodRequiredCount: 0,
          roomQuantity: roomsNeeded,
          totalBreakfastCost: 0,
          totalLunchCost: 0,
          totalDinnerCost: 0,
          totalMealPlanCost: 0,
        });
      };
      for (const date of dateList) {
        const target = new Date(`${date}T00:00:00.000Z`).getTime();
        // Offline hotels do not publish live inventory or availability. The
        // room master and configured rates identify the offer; fulfillment is
        // confirmed after itinerary selection. Do not use occupancy/capacity
        // fields as an availability gate for offline catalogue offers.
        const selectedRateRow = selectAdminMatchingOccupancyRow(matchingRateRows, target);
        const rates = this.parseJsonObject(selectedRateRow?.occupancy_rates);
        const supplements = this.resolveSupplementRatesFromOccupancyRows(matchingRateRows, date);
        // ROOM_RATE is the authoritative per-room nightly price used by the
        // itinerary. DOUBLE is the legacy/admin-form fallback only when the
        // pricebook row has no ROOM_RATE. Taking the minimum occupancy value
        // silently selected a different rate on nights where ROOM_RATE was
        // higher (for example 02-Sep: ₹3,675 instead of the stale lower value).
        const nightlyPrice = selectOfflineRoomRate(rates, adultCount, roomsNeeded);
        if (!(nightlyPrice > 0)) {
          appendUnavailableNight(date);
          continue;
        }

        // Offline stays are confirmed manually with the hotel. Supplement
        // rates are pricing inputs, not supplier availability, so a missing
        // extra-bed/child supplement must not make an otherwise priced room
        // unavailable. Keep any configured supplement amount; an absent one
        // remains zero and can be confirmed offline.
        const extraBedAmount = this.hotelPricingService.money(supplements.extraBedRate * counts.extraBedCount);
        const childWithBedAmount = this.hotelPricingService.money(supplements.childWithBedRate * counts.childWithBedCount);
        const childWithoutBedAmount = this.hotelPricingService.money(supplements.childWithoutBedRate * counts.childWithoutBedCount);
        const mealPrices = catalogRows.mealPricebookByHotelDate?.get(hotelId)?.get(date) || {
          breakfast: 0,
          lunch: 0,
          dinner: 0,
        };
        const mealPlanBreakdown = this.offlineHotelMealPricingService?.calculate({
          flags: mealFlags,
          prices: mealPrices,
fallbackMealPlanCode: planMealCode,
          adultCount,
          childCount,
          roomCount: roomsNeeded,
          roomQuantity: roomsNeeded,
        }) || {
          ...mealFlags,
mealPlanCode: planMealCode,
          breakfastCostPerPerson: 0,
          lunchCostPerPerson: 0,
          dinnerCostPerPerson: 0,
          foodRequiredCount: 0,
          roomQuantity: roomsNeeded,
          totalBreakfastCost: 0,
          totalLunchCost: 0,
          totalDinnerCost: 0,
          totalMealPlanCost: 0,
        };
        nightlyMealPlanBreakdown.push(mealPlanBreakdown);
        const roomCost = this.hotelPricingService.money(nightlyPrice * roomsNeeded);
        const baseAmount = this.hotelPricingService.money(
          nightlyPrice * roomsNeeded + extraBedAmount + childWithBedAmount + childWithoutBedAmount,
        );
        const margin = marginRates.get(date)!;
        const breakdown = margin.configured
          ? this.hotelPricingService.dateWiseHotelMarginBreakdown(baseAmount, margin.rate)
          : this.hotelPricingService.marginBreakdown(baseAmount, margin.rate.percentage);
        nightlyBase.push(breakdown.baseAmount);
        nightlyMargin.push(breakdown.marginAmount);
        nightlySell.push(breakdown.sellAmount);
        nightlyRoomCost.push(roomCost);
        nightlyExtraBed.push(extraBedAmount);
        nightlyChildWithBed.push(childWithBedAmount);
        nightlyChildWithoutBed.push(childWithoutBedAmount);
      }

      if (unavailableDates.length === dateList.length || nightlySell.length !== dateList.length) continue;
      const supplements = this.resolveSupplementRatesFromOccupancy(matchingRateRows, dateList);
      const pricedNightlySell = nightlySell.filter((amount) => amount > 0);
      const mealPlanBreakdown = {
        ...nightlyMealPlanBreakdown[0],
       mealPlanCode: nightlyMealPlanBreakdown.find(
  (meal) => meal.mealPlanCode
)?.mealPlanCode || planMealCode,
        totalBreakfastCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalBreakfastCost, 0)),
        totalLunchCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalLunchCost, 0)),
        totalDinnerCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalDinnerCost, 0)),
        totalMealPlanCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalMealPlanCost, 0)),
      };
      offers.push({
        roomId: Number(room.room_ID || 0),
        roomTypeId,
        roomTitle: String(room.room_title || room.room_ref_code || `Room ${roomTypeId}`),
bookingCode: `OFFLINE-${hotelId}-${room.room_ID}-${roomTypeId}`,
ratePlanId,
isDefaultRatePlan,
mealPlan: planMealCode,
nightlyBase,
        nightlyMargin,
        nightlySell,
        nightlyMarginPercentage: dateList.map(date => marginRates.get(date)!.rate.percentage),
        hotelMarginPercentage: marginRates.get(dateList[0])?.rate.percentage ?? 0,
        baseTotalPrice: this.hotelPricingService.money(nightlyBase.reduce((sum, amount) => sum + amount, 0)),
        hotelMarginTotalAmount: this.hotelPricingService.money(nightlyMargin.reduce((sum, amount) => sum + amount, 0)),
        totalStayPrice: this.hotelPricingService.money(nightlySell.reduce((sum, amount) => sum + amount, 0)),
        pricePerNight: this.hotelPricingService.money(Math.min(...pricedNightlySell)),
        roomCount,
        extraBedRate: supplements.extraBedRate,
        childWithBedRate: supplements.childWithBedRate,
        childWithoutBedRate: supplements.childWithoutBedRate,
        extraBedAmount: this.hotelPricingService.money(nightlyExtraBed.reduce((sum, amount) => sum + amount, 0)),
        childWithBedAmount: this.hotelPricingService.money(nightlyChildWithBed.reduce((sum, amount) => sum + amount, 0)),
        childWithoutBedAmount: this.hotelPricingService.money(nightlyChildWithoutBed.reduce((sum, amount) => sum + amount, 0)),
        nightlyRoomCost,
        nightlyExtraBedCost: nightlyExtraBed,
        nightlyChildWithBedCost: nightlyChildWithBed,
        nightlyChildWithoutBedCost: nightlyChildWithoutBed,
        mealPlanBreakdown,
        nightlyMealPlanBreakdown,
        availableDates: dateList.filter((date) => !unavailableDates.includes(date)),
        unavailableDates: [...unavailableDates],
        completeStayBookable: unavailableDates.length === 0,
              });
      } // End of rate-plan loop
    } // End of room loop

    return offers.sort((a, b) => a.totalStayPrice - b.totalStayPrice);
  }

  private buildRoomOffersFromLegacyPricebook(
    hotel: any,
    dateList: string[],
    roomCount: number,
    adultCount: number,
    childCount: number,
    catalogRows: OfflineCatalogRows,
    marginRates: Awaited<ReturnType<HotelPricingService['resolveHotelMarginRatesByDate']>>,
    requestedMealPlanCode = '',
    supplementCounts: Partial<SupplementCounts> = {},
  ): OfflineRoomOffer[] {
    const hotelId = Number(hotel.hotel_id || 0);
    const roomsNeeded = Math.max(Number(roomCount || 1), 1);
    const counts: SupplementCounts = {
      extraBedCount: Math.max(Number(supplementCounts.extraBedCount || 0), 0),
      childWithBedCount: Math.max(Number(supplementCounts.childWithBedCount || 0), 0),
      childWithoutBedCount: Math.max(Number(supplementCounts.childWithoutBedCount || 0), 0),
    };
    const requestedMealPlan = inferCanonicalHotelRatePlanCode(requestedMealPlanCode);
    const activeRooms = (catalogRows.roomsByHotel.get(hotelId) || []).filter((room: any) =>
      catalogRows.activeRoomTypeIds.has(Number(room.room_type_id || 0)),
    );
    const offers: OfflineRoomOffer[] = [];

    for (const room of activeRooms) {
      const roomId = Number(room.room_ID || 0);
      const roomTypeId = Number(room.room_type_id || 0);
      const directRows = catalogRows.legacyPricebookByRoom.get(`${hotelId}|${roomId}|${roomTypeId}`) || [];
      const typeRows = catalogRows.legacyPricebookByRoom.get(`${hotelId}|0|${roomTypeId}`) || [];
      const priceRows = [...directRows, ...typeRows];
      if (priceRows.length === 0) continue;

      const nightlyBase: number[] = [];
      const nightlyMargin: number[] = [];
      const nightlySell: number[] = [];
      const nightlyRoomCost: number[] = [];
      const nightlyExtraBed: number[] = [];
      const nightlyChildWithBed: number[] = [];
      const nightlyChildWithoutBed: number[] = [];
      const nightlyMealPlanBreakdown: OfflineMealBreakdown[] = [];
      const unavailableDates: string[] = [];

      const mealFlags = mealFlagsFromRoom(room, requestedMealPlanCode);
      const appendUnavailableNight = (date: string): void => {
        unavailableDates.push(date);
        nightlyBase.push(0);
        nightlyMargin.push(0);
        nightlySell.push(0);
        nightlyRoomCost.push(0);
        nightlyExtraBed.push(0);
        nightlyChildWithBed.push(0);
        nightlyChildWithoutBed.push(0);
        nightlyMealPlanBreakdown.push({
          ...mealFlags,
          mealPlanCode: requestedMealPlan || requestedMealPlanCode || 'EP',
          breakfastCostPerPerson: 0,
          lunchCostPerPerson: 0,
          dinnerCostPerPerson: 0,
          foodRequiredCount: 0,
          roomQuantity: roomsNeeded,
          totalBreakfastCost: 0,
          totalLunchCost: 0,
          totalDinnerCost: 0,
          totalMealPlanCost: 0,
        });
      };
      for (const date of dateList) {
        const baseRate = selectPricebookRate(priceRows, 0, date);
        const extraBedRate = selectPricebookRate(priceRows, 1, date);
        const childWithBedRate = selectPricebookRate(priceRows, 2, date);
        const childWithoutBedRate = selectPricebookRate(priceRows, 3, date);
        // For offline pricebook stays, the base room rate and meal-plan
        // coverage determine whether the room can be selected. Extra-bed and
        // child rates may be confirmed manually over the phone and therefore
        // are not an availability gate.
        if (!(baseRate > 0)) {
          appendUnavailableNight(date);
          continue;
        }

        const mealPrices = catalogRows.mealPricebookByHotelDate.get(hotelId)?.get(date) || {
          breakfast: 0,
          lunch: 0,
          dinner: 0,
        };
        const mealPlanBreakdown = this.offlineHotelMealPricingService?.calculate({
          flags: mealFlags,
          prices: mealPrices,
          fallbackMealPlanCode: requestedMealPlanCode,
          adultCount,
          childCount,
          roomCount: roomsNeeded,
          roomQuantity: roomsNeeded,
        }) || {
          ...mealFlags,
          mealPlanCode: requestedMealPlanCode || 'EP',
          breakfastCostPerPerson: 0,
          lunchCostPerPerson: 0,
          dinnerCostPerPerson: 0,
          foodRequiredCount: 0,
          roomQuantity: roomsNeeded,
          totalBreakfastCost: 0,
          totalLunchCost: 0,
          totalDinnerCost: 0,
          totalMealPlanCost: 0,
        };
        if (requestedMealPlan && mealPlanBreakdown.mealPlanCode !== requestedMealPlan) {
          appendUnavailableNight(date);
          continue;
        }

        nightlyMealPlanBreakdown.push(mealPlanBreakdown);
        const extraBedAmount = this.hotelPricingService.money(extraBedRate * counts.extraBedCount);
        const childWithBedAmount = this.hotelPricingService.money(childWithBedRate * counts.childWithBedCount);
        const childWithoutBedAmount = this.hotelPricingService.money(childWithoutBedRate * counts.childWithoutBedCount);
        const roomCost = this.hotelPricingService.money(baseRate * roomsNeeded);
        const baseAmount = this.hotelPricingService.money(roomCost + extraBedAmount + childWithBedAmount + childWithoutBedAmount);
        const margin = marginRates.get(date)!;
        const breakdown = margin.configured
          ? this.hotelPricingService.dateWiseHotelMarginBreakdown(baseAmount, margin.rate)
          : this.hotelPricingService.marginBreakdown(baseAmount, margin.rate.percentage);
        nightlyBase.push(breakdown.baseAmount);
        nightlyMargin.push(breakdown.marginAmount);
        nightlySell.push(breakdown.sellAmount);
        nightlyRoomCost.push(roomCost);
        nightlyExtraBed.push(extraBedAmount);
        nightlyChildWithBed.push(childWithBedAmount);
        nightlyChildWithoutBed.push(childWithoutBedAmount);
      }

      if (unavailableDates.length === dateList.length || nightlySell.length !== dateList.length) continue;
      const pricedNightlySell = nightlySell.filter((amount) => amount > 0);
      const mealPlanBreakdown = {
        ...nightlyMealPlanBreakdown[0],
        mealPlanCode: nightlyMealPlanBreakdown.find((meal) => meal.mealPlanCode)?.mealPlanCode || requestedMealPlanCode || 'EP',
        totalBreakfastCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalBreakfastCost, 0)),
        totalLunchCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalLunchCost, 0)),
        totalDinnerCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalDinnerCost, 0)),
        totalMealPlanCost: this.hotelPricingService.money(nightlyMealPlanBreakdown.reduce((sum, meal) => sum + meal.totalMealPlanCost, 0)),
      };
      const rateForType = (priceType: number): number => {
        const rates = dateList.map((date) => selectPricebookRate(priceRows, priceType, date)).filter((rate) => rate > 0);
        return rates.length > 0 ? rates[0] : 0;
      };
      offers.push({
        roomId,
        roomTypeId,
        roomTitle: String(room.room_title || room.room_ref_code || `Room ${roomTypeId}`),
        bookingCode: `OFFLINE-${hotelId}-${roomId}-${roomTypeId}`,
        ratePlanId: 'OFFLINE',
        isDefaultRatePlan: true,
        mealPlan: mealPlanBreakdown.mealPlanCode,
        nightlyBase,
        nightlyMargin,
        nightlySell,
        nightlyRoomCost,
        nightlyExtraBedCost: nightlyExtraBed,
        nightlyChildWithBedCost: nightlyChildWithBed,
        nightlyChildWithoutBedCost: nightlyChildWithoutBed,
        nightlyMarginPercentage: dateList.map(date => marginRates.get(date)!.rate.percentage),
        hotelMarginPercentage: marginRates.get(dateList[0])?.rate.percentage ?? 0,
        baseTotalPrice: this.hotelPricingService.money(nightlyBase.reduce((sum, amount) => sum + amount, 0)),
        hotelMarginTotalAmount: this.hotelPricingService.money(nightlyMargin.reduce((sum, amount) => sum + amount, 0)),
        totalStayPrice: this.hotelPricingService.money(nightlySell.reduce((sum, amount) => sum + amount, 0)),
        pricePerNight: this.hotelPricingService.money(Math.min(...pricedNightlySell)),
        roomCount: roomsNeeded,
        extraBedRate: rateForType(1),
        childWithBedRate: rateForType(2),
        childWithoutBedRate: rateForType(3),
        extraBedAmount: this.hotelPricingService.money(nightlyExtraBed.reduce((sum, amount) => sum + amount, 0)),
        childWithBedAmount: this.hotelPricingService.money(nightlyChildWithBed.reduce((sum, amount) => sum + amount, 0)),
        childWithoutBedAmount: this.hotelPricingService.money(nightlyChildWithoutBed.reduce((sum, amount) => sum + amount, 0)),
        mealPlanBreakdown,
        nightlyMealPlanBreakdown,
        availableDates: dateList.filter((date) => !unavailableDates.includes(date)),
        unavailableDates: [...unavailableDates],
        completeStayBookable: unavailableDates.length === 0,
      });
    }

    return offers.sort((a, b) => a.totalStayPrice - b.totalStayPrice);
  }

  private async buildRoomOffers(
    hotel: any,
    dateList: string[],
    roomCount: number,
    adultCount = 0,
    childCount = 0,
    catalogRows?: OfflineCatalogRows,
    requestedMealPlanCode = '',
    supplementCounts: Partial<SupplementCounts> = {},
  ): Promise<OfflineRoomOffer[]> {
    const marginRates = await this.hotelPricingService.resolveHotelMarginRatesByDate(hotel, dateList);
    const rows = catalogRows || await this.loadCatalogRows([hotel], dateList);

    // PHP-style offline hotels are priced from the monthly room price book and
    // have no supplier rate-plan identity. Existing migrated hotels that only
    // have occupancy rows continue through the canonical fallback below.
    const legacyOffers = this.buildRoomOffersFromLegacyPricebook(
      hotel, dateList, roomCount, adultCount, childCount, rows,
      marginRates, requestedMealPlanCode, supplementCounts,
    );
    if (legacyOffers.length > 0) return legacyOffers;

    return this.buildRoomOffersFromCatalogRows(
      hotel, dateList, roomCount, adultCount, childCount, rows,
      marginRates, requestedMealPlanCode, supplementCounts,
    );
  }

  async resolveOfflineRateOption(input: {
    planId: number;
    routeId: number;
    routeDate?: string;
    canonicalHotelId: number;
    rateOptionId: string;
    roomCount?: number;
    requestedMealPlanCode?: string;
    extraBedCount?: number;
    childWithBedCount?: number;
    childWithoutBedCount?: number;
  }): Promise<OfflineRateResolution> {
    const parts = String(input.rateOptionId || '').split(':');
   if (
  ![6, 7].includes(parts.length) ||
  parts[0] !== 'offline' ||
  (parts.length === 7 && !parts[6])
) {
  throw new Error('Offline rate option identifier is invalid or expired');
}

    const [, hotelIdText, roomIdText, roomTypeIdText, checkInDate, checkOutDate] = parts;
    const hotelId = Number(hotelIdText);
    const roomId = Number(roomIdText);
    const roomTypeId = Number(roomTypeIdText);
    if (
      hotelId !== Number(input.canonicalHotelId) ||
      !Number.isInteger(hotelId) || hotelId <= 0 ||
      !Number.isInteger(roomId) || roomId <= 0 ||
      !Number.isInteger(roomTypeId) || roomTypeId <= 0
    ) {
      throw new Error('Offline rate option does not belong to the selected hotel');
    }

    const [plan, requestedRoute, hotel] = await Promise.all([
      this.prisma.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: Number(input.planId) } }),
      (this.prisma as any).dvi_itinerary_route_details.findFirst({
        where: { itinerary_route_ID: Number(input.routeId), itinerary_plan_ID: Number(input.planId), deleted: 0 },
      }),
      this.prisma.dvi_hotel.findFirst({
        where: { hotel_id: hotelId, status: 1, deleted: false },
        select: {
          hotel_id: true,
          hotel_code: true,
          hotel_name: true,
          hotel_category: true,
          hotel_margin: true,
          hotel_margin_gst_type: true,
          hotel_margin_gst_percentage: true,
        },
      }),
    ]);
    if (!plan || !hotel) {
      throw new Error('Offline rate option is no longer available for this itinerary');
    }
    if (!requestedRoute) {
      throw new ConflictException({
        code: 'HOTEL_ROUTE_PLAN_MISMATCH',
        message: `Route ${Number(input.routeId)} does not belong to itinerary plan ${Number(input.planId)}.`,
        routeId: Number(input.routeId),
        planId: Number(input.planId),
      });
    }

    const routes = await this.prisma.dvi_itinerary_route_details.findMany({
      where: { itinerary_plan_ID: Number(input.planId), deleted: 0, status: 1 },
      orderBy: [{ itinerary_route_date: 'asc' }, { itinerary_route_ID: 'asc' }],
    });
    const hotelSearchRoutes = await withEarlyArrivalHotelCheckIn(this.prisma, Number(input.planId), routes);
    const previousNight = hotelSearchRoutes[0]?.hotelCheckInDate;
    const earlyStay = previousNight
      ? this.buildStayBlocks(hotelSearchRoutes, Number(plan.no_of_nights || 0)).find(
          block => block.checkInDate === previousNight && block.routeIds.includes(Number(input.routeId)),
        )
      : undefined;
    if (earlyStay && (checkInDate !== earlyStay.checkInDate || checkOutDate !== earlyStay.checkOutDate)) {
      throw new Error(`Offline rate must cover the full stay from ${earlyStay.checkInDate} through ${earlyStay.checkOutDate}.`);
    }

    const dateList = this.getNightDates(checkInDate, checkOutDate);
    const route = requestedRoute;

    const routeDate = new Date(route.itinerary_route_date);
    const resolvedRouteDateOnly = Number.isNaN(routeDate.getTime()) ? '' : routeDate.toISOString().slice(0, 10);
    // A continuous offline stay is exposed against each route in the block,
    // but its rate option is keyed by the block's first night. Selecting a
    // room/meal option from a later day must therefore validate against the
    // complete stay window, not only the first night.
    if (!dateList.includes(resolvedRouteDateOnly)) {
      throw new Error('Offline rate option is stale for the selected stay dates');
    }

    const offers = await this.buildRoomOffers(
      hotel,
      dateList,
      // The itinerary header is authoritative for the number of rooms being
      // priced. Confirmation requests may omit roomCount (and older clients
      // can send a stale value), so using the request first can incorrectly
      // reject a valid room on occupancy capacity during revalidation.
      Math.max(
        Number((plan as any).preferred_room_count || input.roomCount || 1),
        1,
      ),
      Number((plan as any).total_adult || 0),
      Number((plan as any).total_children || 0),
      undefined,
parts.length === 7 ? '' : String(input.requestedMealPlanCode || ''),
{
  extraBedCount: Number((plan as any).total_extra_bed || input.extraBedCount || 0),
        childWithBedCount: Number((plan as any).total_child_with_bed || input.childWithBedCount || 0),
        childWithoutBedCount: Number((plan as any).total_child_without_bed || input.childWithoutBedCount || 0),
      },
    );
    const matchingOffers = offers.filter(
  (candidate) =>
    candidate.roomId === roomId &&
    candidate.roomTypeId === roomTypeId
);

const offer = parts.length === 7
  ? matchingOffers.find(
      (candidate) =>
        this.getRateOptionId(
          hotelId,
          candidate,
          checkInDate,
          dateList[dateList.length - 1],
        ) === input.rateOptionId
    )
  : inferCanonicalHotelRatePlanCode(input.requestedMealPlanCode)
    ? matchingOffers[0]
    : matchingOffers.find(
        (candidate) => candidate.isDefaultRatePlan !== false
      );

if (!offer || !offer.completeStayBookable) {
  throw new Error('Offline rate option is no longer priced for every requested night');
}

const requestedPlan = inferCanonicalHotelRatePlanCode(
  input.requestedMealPlanCode
);

if (
  parts.length === 7 &&
  requestedPlan &&
  offer.mealPlan !== requestedPlan
) {
  throw new Error(
    'Offline rate option does not match the requested meal plan'
  );
}

    const routeNight = selectOfflineRouteNightlyRate(offer, dateList, resolvedRouteDateOnly);
    const routeBaseAmount = routeNight.baseAmount || oneNightRoomBase(offer);
    const routeMarginAmount = routeNight.marginAmount;
    const routeSellAmount = routeNight.sellAmount || Number(offer.nightlySell[0] || 0);

    return {
      provider: 'offline',
      hotelId,
      canonicalHotelId: hotelId,
      hotelCode: String((hotel as any).hotel_code || '').trim(),
      providerHotelCode: String((hotel as any).hotel_code || '').trim(),
      hotelName: normalizeHotelDisplayName(hotel.hotel_name),
      category: Number(hotel.hotel_category || 0),
      routeId: Number(route.itinerary_route_ID),
      routeDate: resolvedRouteDateOnly,
      ...(earlyStay?.routeIds[0] === Number(input.routeId) ? { earlyArrivalCheckInDate: earlyStay.checkInDate } : {}),
      rateOptionId: input.rateOptionId,
      bookingCode: input.rateOptionId,
      searchReference: input.rateOptionId,
      roomId,
      roomTypeId,
      roomType: offer.roomTitle,
      mealPlan: offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan,
      mealPlanCode: offer.mealPlanBreakdown.mealPlanCode || offer.mealPlan,
      mealPlanBreakdown: offer.mealPlanBreakdown,
      nightlyMealPlanBreakdown: offer.nightlyMealPlanBreakdown,
      roomCount: offer.roomCount,
      // The resolved option is consumed by a single itinerary route/night.
      // Keep totalStayPrice as the complete continuous-stay amount, but make
      // the route-night fields date-specific instead of reusing night one.
      pricePerNight: routeSellAmount,
      basePricePerNight: routeNight.basePricePerNight || oneRoomNightBase(offer),
      baseTotalPrice: offer.baseTotalPrice,
      totalRoomCost: routeNight.roomCost,
      hotelMarginBaseAmount: offer.baseTotalPrice,
      hotelMarginPercentage: offer.nightlyMarginPercentage[routeNight.index],
      hotelMarginAmount: routeMarginAmount,
      hotelMarginTotalAmount: offer.hotelMarginTotalAmount,
      totalStayPrice: offer.totalStayPrice,
      numberOfNights: dateList.length,
      extraBedRate: offer.extraBedRate,
      extraBedAmount: routeNight.extraBedCost,
      childWithBedRate: offer.childWithBedRate,
      childWithBedAmount: routeNight.childWithBedCost,
      childWithoutBedRate: offer.childWithoutBedRate,
      childWithoutBedAmount: routeNight.childWithoutBedCost,
      totalExtraBedCost: routeNight.extraBedCost,
      totalChildWithBedCost: routeNight.childWithBedCost,
      totalChildWithoutBedCost: routeNight.childWithoutBedCost,
      extraBedCount: Number(plan.total_extra_bed || 0),
      childWithBedCount: Number(plan.total_child_with_bed || 0),
      childWithoutBedCount: Number(plan.total_child_without_bed || 0),
      currency: 'INR',
      nightlyRates: this.getOfferNightlyRates(offer, dateList),
    };
  }

  private resolveSupplementRates(
    room: any,
    requestedMealPlanCode: string,
    ratePlansByRoom: Map<number, any[]>,
  ): { extraBedRate: number; childWithBedRate: number; childWithoutBedRate: number } {
    const plans = ratePlansByRoom.get(Number(room?.room_ID || 0)) || [];
    const requested = inferCanonicalHotelRatePlanCode(requestedMealPlanCode);
    const plan = plans.find(candidate => !requested || this.resolveCatalogRatePlanCode(candidate) === requested) || plans[0];
    const occupancy = this.parseJsonObject(plan?.occupancy);
    const extraBedRate = Number(occupancy.EXTRABED ?? occupancy.EXTRAADULT ?? occupancy.EXTRACHILD ?? 0);
    const childWithBedRate = Number(occupancy.CHILDWITHBED ?? occupancy.CHILD_WITH_BED ?? occupancy.CWB ?? 0);
    const childWithoutBedRate = Number(occupancy.CHILDWITHOUTBED ?? occupancy.CHILD_WITHOUT_BED ?? occupancy.CWOB ?? 0);
    return {
      extraBedRate: Number.isFinite(extraBedRate) && extraBedRate > 0 ? extraBedRate : 0,
      childWithBedRate: Number.isFinite(childWithBedRate) && childWithBedRate > 0 ? childWithBedRate : 0,
      childWithoutBedRate: Number.isFinite(childWithoutBedRate) && childWithoutBedRate > 0 ? childWithoutBedRate : 0,
    };
  }

  private resolveSupplementRatesFromOccupancy(rows: any[], dates: string[]): { extraBedRate: number; childWithBedRate: number; childWithoutBedRate: number } {
    const values = { extraBedRate: 0, childWithBedRate: 0, childWithoutBedRate: 0 };
    for (const date of dates) {
      const target = new Date(`${date}T00:00:00.000Z`).getTime();
      const row = selectAdminMatchingOccupancyRow(rows, target);
      const rates = this.parseJsonObject(row?.occupancy_rates);
      const extra = Number(rates.EXTRABED ?? rates.EXTRA_BED ?? rates.EXTRAADULT ?? 0);
      const child = Number(rates.CHILDWITHBED ?? rates.CHILD_WITH_BED ?? rates.CWB ?? 0);
      const childWithout = Number(rates.CHILDWITHOUTBED ?? rates.CHILD_WITHOUT_BED ?? rates.CWOB ?? 0);
      if (extra > 0) values.extraBedRate = extra;
      if (child > 0) values.childWithBedRate = child;
      if (childWithout > 0) values.childWithoutBedRate = childWithout;
    }
    return values;
  }

  private resolveSupplementRatesFromOccupancyRows(rowSet: any[], date: string): { extraBedRate: number; childWithBedRate: number; childWithoutBedRate: number } {
    const row = selectAdminMatchingOccupancyRow(rowSet, new Date(`${date}T00:00:00.000Z`).getTime());
    const rates = this.parseJsonObject(row?.occupancy_rates);
    return {
      extraBedRate: this.positiveRate(rates.EXTRABED ?? rates.EXTRA_BED ?? rates.EXTRAADULT),
      childWithBedRate: this.positiveRate(rates.CHILDWITHBED ?? rates.CHILD_WITH_BED ?? rates.CWB),
      childWithoutBedRate: this.positiveRate(rates.CHILDWITHOUTBED ?? rates.CHILD_WITHOUT_BED ?? rates.CWOB),
    };
  }

  private positiveRate(value: unknown): number {
    const rate = Number(value ?? 0);
    return Number.isFinite(rate) && rate > 0 ? rate : 0;
  }

  private getRateOptionId(hotelId: number, offer: OfflineRoomOffer, checkInDate: string, lastNightDate: string): string {
    const checkOutDate = new Date(`${lastNightDate}T00:00:00.000Z`);
    checkOutDate.setUTCDate(checkOutDate.getUTCDate() + 1);
const legacyId =
  `offline:${hotelId}:${offer.roomId}:${offer.roomTypeId}:${checkInDate}:${checkOutDate.toISOString().slice(0, 10)}`;

// Preserve the existing ID for the default plan.
// Give additional plans their own identity.
return offer.isDefaultRatePlan === false && offer.ratePlanId
  ? `${legacyId}:${encodeURIComponent(offer.ratePlanId)}`
  : legacyId;
  }

  /**
   * Prisma returns JSON columns as objects, but older deployments may still
   * have the canonical columns physically stored as LONGTEXT. Keep the
   * canonical occupancy-rate source compatible with both schemas while the
   * database migration is rolled out.
   */
  private parseJsonObject(value: unknown): Record<string, any> {
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
      return value as Record<string, any>;
    }
    if (typeof value !== 'string' || !value.trim()) return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private resolveCatalogRatePlanCode(plan: {
    rateplan_id?: string | null;
    rateplan_name?: string | null;
    meal_plan_description?: string | null;
  }) {
    const { rateplan_id, rateplan_name, meal_plan_description } = plan;
    return inferCanonicalHotelRatePlanCode(rateplan_id) ||
      inferCanonicalHotelRatePlanCode(rateplan_name) ||
      inferCanonicalHotelRatePlanCode(meal_plan_description) ||
      inferCanonicalHotelRatePlanCode(`${rateplan_id || ''} ${rateplan_name || ''} ${meal_plan_description || ''}`);
  }

  private resolveMealPlan(room: any, requestedMealPlanCode = '', ratePlansByRoom?: Map<number, any[]>): string {
    const requested = inferCanonicalHotelRatePlanCode(requestedMealPlanCode);
    if (requested && ratePlansByRoom) {
      const roomPlans = ratePlansByRoom.get(Number(room?.room_ID || 0)) || [];
      const hasRequestedPlan = roomPlans.some(plan => this.resolveCatalogRatePlanCode(plan) === requested);
      if (hasRequestedPlan) return requested;
    }

    const breakfast = Number(room?.breakfast_included || 0) === 1;
    const lunch = Number(room?.lunch_included || 0) === 1;
    const dinner = Number(room?.dinner_included || 0) === 1;

    if (breakfast && lunch && dinner) return 'AP';
    if (breakfast && (lunch || dinner)) return 'MAP';
    if (breakfast) return 'CP';
    return 'EP';
  }

  private getNightDates(checkInDate: string, checkOutDate: string): string[] {
    const start = new Date(`${checkInDate}T00:00:00.000Z`);
    const end = new Date(`${checkOutDate}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      return [];
    }

    const dates: string[] = [];
    const cursor = new Date(start);
    while (cursor < end) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return dates;
  }

  private async resolveCityCandidates(destination: string): Promise<string[]> {
    const candidatesByDestination = await this.resolveCityCandidatesForDestinations([destination]);
    return candidatesByDestination.get(String(destination || '').trim()) || [];
  }

  /** Resolve all requested destinations with one city-master query. */
  private async resolveCityCandidatesForDestinations(
    destinations: string[],
  ): Promise<Map<string, string[]>> {
    const uniqueDestinations = Array.from(new Set(
      destinations.map((destination) => String(destination || '').trim()).filter(Boolean),
    ));
    const result = new Map<string, string[]>();
    if (uniqueDestinations.length === 0) return result;

    const lookupTermsByDestination = new Map(
      uniqueDestinations.map((destination) => [destination, this.destinationLookupTerms(destination)]),
    );
    const lookupParts = Array.from(new Set(
      Array.from(lookupTermsByDestination.values())
        .flat()
        .filter(Boolean),
    )).flatMap((term) => [
      { name: { equals: term } },
      { name: { contains: term } },
    ]);
    const cityRecords = await this.prisma.dvi_cities.findMany({
      where: { deleted: 0, OR: lookupParts },
      select: { id: true, name: true },
    });

    for (const destination of uniqueDestinations) {
      const lookupTerms = lookupTermsByDestination.get(destination) || [destination];
      const normalizedTerms = new Set(lookupTerms.map((term) => this.normalizeCityLookupKey(term)));
      const candidates = new Set<string>(lookupTerms);
      for (const city of cityRecords as any[]) {
        const cityName = String(city.name || '').trim();
        const normalizedCityName = this.normalizeCityLookupKey(cityName);
        if (Array.from(normalizedTerms).some((term) => (
          normalizedCityName === term ||
          normalizedCityName.startsWith(`${term} `)
        ))) {
          candidates.add(String(city.id || '').trim());
          candidates.add(cityName);
          const prefix = cityName.split(',')[0].trim();
          if (prefix) candidates.add(prefix);
        }
      }
      result.set(destination, Array.from(candidates).filter(Boolean));
    }

    return result;
  }

  private destinationLookupTerms(destination: string): string[] {
    const raw = String(destination || '').trim();
    if (!raw) return [];

    const firstPart = raw.split(/[,(-]/)[0].trim();
    const withoutFacilitySuffix = firstPart
      .replace(/\b(international|domestic)?\s*airport\b/gi, '')
      .replace(/\brailway\s+station\b/gi, '')
      .replace(/\bbus\s+stand\b/gi, '')
      .replace(/\bport\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const base = withoutFacilitySuffix || firstPart || raw;
    const aliases = OFFLINE_DESTINATION_ALIASES[this.normalizeCityLookupKey(base)] || [];

    return Array.from(new Set([raw, firstPart, base, ...aliases].filter(Boolean)));
  }

  private normalizeCityLookupKey(value: string): string {
    return String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  private normalizeTextList(value: unknown): string[] {
    if (!value) return [];
    if (Array.isArray(value)) {
      return value.map((item) => String(item || '').trim()).filter(Boolean);
    }

    return String(value)
      .split(/[\n,|;]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
}
