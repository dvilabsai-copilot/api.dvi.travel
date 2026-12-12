import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma.service';

import {
  DEFAULT_TBO_CHILD_AGE,
  distributeTboSearchOccupancies,
} from '../utils/tbo-occupancy.util';
import { matchTboBatchHotels } from '../utils/tbo-batch-hotel-matching.util';
import { filterOyoHotels } from '../utils/oyo-hotel-policy.util';
import { getTboMealTypeForCanonicalHotelRatePlan } from '../hotel-rate-plans';

import {
  IHotelProvider,
  HotelSearchResult,
  HotelSearchCriteria,
  HotelPreferences,
} from '../interfaces/hotel-provider.interface';
import { HotelSearchDTO } from '../dto/hotel.dto';

type InternalHotelSearch = Omit<HotelSearchDTO, 'preferences'> & {
  preferences?: HotelSearchDTO['preferences'] & Pick<HotelPreferences, 'houseboatOnly' | 'preserveMealPlanFallbackSourceRates' | 'tboRoomOptionLimit'>;
};
import { TBOHotelProvider } from '../providers/tbo-hotel.provider';
import { ResAvenueHotelProvider } from '../providers/resavenue-hotel.provider';
import { HobseHotelProvider } from '../providers/hobse-hotel.provider';
import { OfflineHotelCatalogService } from '../../itineraries/services/offline-hotel-catalog.service';
import { toDatabaseBusinessDate } from '../../itineraries/utils/itinerary.utils';
import { HotelGalleryService } from './hotel-gallery.service';
import {
  applyMapDinnerFallbackToRows,
  filterEpRows,
  type TboMapFallbackConfig,
} from '../../itineraries/utils/tbo-map-fallback.util';

@Injectable()
export class HotelSearchService {
 // General room limit for AxisRooms and other channel managers.
  private static readonly MAX_ROOMS = 25;

 // TBO supports only a maximum of 6 rooms per search.
  private static readonly TBO_MAX_ROOMS = 6;

  private static readonly MAX_ADULTS_PER_ROOM = 8;
  private static readonly MAX_CHILDREN_PER_ROOM = 4;
  private static readonly DEFAULT_CHILD_AGE = DEFAULT_TBO_CHILD_AGE;
  private providers: Map<string, IHotelProvider>;
  private readonly logger = new Logger(HotelSearchService.name);

  constructor(
    private prisma: PrismaService,
    private tboProvider: TBOHotelProvider,
    private resavenueProvider: ResAvenueHotelProvider,
    private hobseProvider: HobseHotelProvider,
    private offlineHotelCatalog: OfflineHotelCatalogService,
    @Optional() private readonly hotelGallery?: HotelGalleryService,
  ) {
    this.providers = new Map<string, any>([
      ['tbo', this.tboProvider],
      ['resavenue', this.resavenueProvider],
      ['hobse', this.hobseProvider],
    ]);
  }

  async searchBookableTboRoomBatches(criteria: InternalHotelSearch, savedBatches?: readonly { roomType: string; mealPlan: string }[]) {
    const roomCount = Number(criteria.roomCount);
    const occupancies = criteria.occupancies;

    if (
      !Number.isSafeInteger(roomCount) ||
      roomCount <= HotelSearchService.TBO_MAX_ROOMS ||
      roomCount > HotelSearchService.MAX_ROOMS ||
      !Array.isArray(occupancies) ||
      occupancies.length !== roomCount
    ) {
      throw new BadRequestException(
        'TBO multi-batch search requires 7–25 rooms ' +
        'and one occupancy record per room.',
      );
    }

    const guestCount = occupancies.reduce(
      (total, room) =>
        total + Number(room.adults) + Number(room.children),
      0,
    );

    this.validateOccupancies(
      roomCount,
      guestCount,
      occupancies,
    );

    if (
      !/^[A-Z]{2}$/i.test(
        String(criteria.guestNationality || '').trim(),
      )
    ) {
      throw new BadRequestException(
        'Valid ISO-2 guestNationality is required.',
      );
    }

    const mealPlans = savedBatches?.map(batch => batch.mealPlan) ?? [criteria.preferences?.mealPlanCode];
    const needsMealRates = mealPlans.some(plan => getTboMealTypeForCanonicalHotelRatePlan(plan) === 'WithMeal');
    const supplierBatches = await this.tboProvider.searchRoomBatches(
      {
        cityCode: criteria.cityCode,
        checkInDate: criteria.checkInDate,
        checkOutDate: criteria.checkOutDate,
        hotelName: criteria.hotelName,
        roomCount,
        guestCount,
        guestNationality: criteria.guestNationality,
        occupancies,
        hotelCodes: criteria.hotelCodes,
      },
      needsMealRates || savedBatches ? {
        ...criteria.preferences,
        // The matcher needs the original supplier plans for the quote and fallback.
        mealPlanCode: undefined,
        tboMealType: needsMealRates ? 'WithMeal' : undefined,
        preserveMealPlanFallbackSourceRates: needsMealRates && (!savedBatches || mealPlans.includes('EP')),
      } : criteria.preferences,
    );

    const allowedRates = new Set(await filterOyoHotels(this.prisma, supplierBatches.flatMap(entry => entry.hotels)));
    const allowedBatches = supplierBatches.map(entry => ({ ...entry, hotels: entry.hotels.filter(hotel => allowedRates.has(hotel)) }));
    return matchTboBatchHotels(savedBatches
      ? allowedBatches.map(entry => {
          const saved = savedBatches[entry.batch.batchIndex];
          return {
            ...entry,
            hotels: entry.hotels.filter(hotel => String(hotel.roomType || '').trim() === saved?.roomType &&
              String(hotel.mealPlan || '').trim() === saved?.mealPlan),
          };
        })
      : allowedBatches);
  }

  private isAxisOnlyFetchEnabled(): boolean {
    const raw = String(process.env.HOTEL_FETCH_AXIS_ONLY || '').trim().toLowerCase();
    return raw === 'true' || raw === '1' || raw === 'yes';
  }

  private isTboOnlyFetchEnabled(): boolean {
    const raw = String(process.env.HOTEL_FETCH_TBO_ONLY || '').trim().toLowerCase();
    return raw === 'true' || raw === '1' || raw === 'yes';
  }

  private parseDateOnly(input: string): Date {
    const raw = String(input || '').trim();
    const datePart = raw.includes('T') ? raw.split('T')[0] : raw;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(datePart);
    if (!match) {
      throw new BadRequestException(`Invalid date format: ${input}. Expected YYYY-MM-DD.`);
    }

    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    return new Date(year, month, day, 0, 0, 0, 0);
  }

  private async getMapDinnerConfig(): Promise<TboMapFallbackConfig> {
    const row = await (this.prisma as any).dvi_global_settings.findFirst({
      where: { deleted: 0, status: 1 },
      orderBy: { global_settings_ID: 'asc' },
      select: {
        show_ep_hotels: true,
        show_hobse_ep_hotels: true,
        tbo_map_fallback_enabled: true,
        tbo_map_breakfast_rate: true,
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
      showHobseEpHotels: Number(row?.show_hobse_ep_hotels ?? 1) === 1,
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

  private async normalizeMealPlanRows(
    rows: HotelSearchResult[],
    criteria: Pick<InternalHotelSearch, 'adultCount' | 'childCount' | 'roomCount' | 'checkInDate' | 'checkOutDate' | 'preferences'>,
    preferredMealPlanCode?: string | null,
    fallbackConfig?: TboMapFallbackConfig,
  ): Promise<HotelSearchResult[]> {
    const config = fallbackConfig ?? await this.getMapDinnerConfig();
    const nights = Math.max(
      Math.round((this.parseDateOnly(criteria.checkOutDate).getTime() - this.parseDateOnly(criteria.checkInDate).getTime()) / 86_400_000),
      1,
    );
    const normalizedRows = applyMapDinnerFallbackToRows(rows, {
      preferredMealPlanCode: preferredMealPlanCode || null,
      adultCount: Number(criteria.adultCount ?? 0),
      childCount: Number(criteria.childCount ?? 0),
      roomCount: Number(criteria.roomCount || 1),
      numberOfNights: nights,
    }, config);

    // The inline hotel-name search is an explicit HOBSE catalogue lookup.
    // HOBSE commonly exposes EP-only tariffs (for example, juSTa in
    // Rameswaram). Its dedicated global setting controls whether that
    // explicit result is shown; normal itinerary inventory and every other
    // provider continue to honor show_ep_hotels.
    const requestedProviders = Array.isArray((criteria as any).providers)
      ? (criteria as any).providers
        .map((provider: unknown) => String(provider || '').trim().toLowerCase())
        .filter(Boolean)
      : [];
    const bypassEpFilterForExplicitHobseSearch =
      requestedProviders.length === 1 &&
      requestedProviders[0] === 'hobse' &&
      Boolean(String((criteria as any).hotelName || '').trim()) &&
      config.showHobseEpHotels === true;

    if (bypassEpFilterForExplicitHobseSearch || config.showEpHotels) return normalizedRows;

    // Selected-hotel searches add meals to VSR room-only offers before hiding EP.
    return normalizedRows.flatMap((row) =>
      criteria.preferences?.preserveMealPlanFallbackSourceRates === true && row.provider === 'tbo'
        ? [row]
        : filterEpRows([row], false),
    );
  }

  /** Verification needs the original supplier meal plans, including EP/CP. */
  async searchVsrSupplierRates(
    criteria: HotelSearchCriteria,
    rooming: { adultCount: number; childCount: number; childAges: number[] },
    supplierMealPlanCode?: string,
  ): Promise<HotelSearchResult[]> {
    const occupancies = criteria.occupancies ?? this.deriveOccupancies(
      criteria.roomCount,
      rooming.adultCount,
      rooming.childCount,
      this.normalizeChildAges(rooming.childCount, rooming.childAges),
    );
    this.validateOccupancies(criteria.roomCount, criteria.guestCount, occupancies);
    const tboMealType = getTboMealTypeForCanonicalHotelRatePlan(supplierMealPlanCode);
    const hotels = await this.tboProvider.search({ ...criteria, occupancies }, {
      tboNoOfRooms: criteria.roomCount,
      ...(tboMealType === 'WithMeal' ? { tboMealType } : {}),
    }, {
      refreshSelectedRate: true,
    });
    return filterOyoHotels(this.prisma, hotels);
  }

  async searchHotels(searchCriteria: InternalHotelSearch): Promise<HotelSearchResult[]> {
    const startTime = Date.now();
    try {
      if (this.isAxisOnlyFetchEnabled() && this.isTboOnlyFetchEnabled()) {
        throw new BadRequestException('HOTEL_FETCH_AXIS_ONLY and HOTEL_FETCH_TBO_ONLY cannot both be enabled');
      }
      if (this.isAxisOnlyFetchEnabled()) {
 this.logger.warn(
          'HOTEL_FETCH_AXIS_ONLY enabled: fetching Offline + AxisRooms only in HotelSearchService.',
        );
        const [offlineHotels, axisRoomsHotels] = await Promise.all([
          this.offlineHotelCatalog.searchOfflineHotels({
            cityCode: searchCriteria.cityCode,
            checkInDate: searchCriteria.checkInDate,
            checkOutDate: searchCriteria.checkOutDate,
            roomCount: searchCriteria.roomCount,
            adultCount: searchCriteria.adultCount,
            childCount: searchCriteria.childCount,
            childAges: searchCriteria.childAges,
          }),
          this.searchAxisRoomsHotels(searchCriteria),
        ]);
        return this.normalizeMealPlanRows(
          await filterOyoHotels(this.prisma, [...axisRoomsHotels, ...offlineHotels]),
          searchCriteria,
          searchCriteria.preferences?.mealPlanCode,
        );
      }

      if ((searchCriteria.providers || []).some((provider) => String(provider).trim().toLowerCase() === 'axisrooms')) {
        return filterOyoHotels(this.prisma, await this.searchAxisRoomsHotels(searchCriteria));
      }

      const {
        cityCode,
        checkInDate,
        checkOutDate,
        roomCount,
        guestCount,
        adultCount,
        childCount,
        childAges,
        guestNationality,
        occupancies,
 providers = ['tbo', 'resavenue', 'hobse'], // Search all providers by default
      } = searchCriteria;

 this.logger.log('\n HOTEL SEARCH SERVICE PROCESSING');
 this.logger.log(` Input Criteria:`);
 this.logger.log(` - City Code: ${cityCode}`);
 this.logger.log(` - Check-in: ${checkInDate}`);
 this.logger.log(` - Check-out: ${checkOutDate}`);
 this.logger.log(` - Rooms: ${roomCount}`);
 this.logger.log(` - Guests: ${guestCount}`);
      if (adultCount !== undefined || childCount !== undefined) {
  this.logger.log(` - Adults: ${adultCount ?? 'n/a'}`);
  this.logger.log(` - Children: ${childCount ?? 'n/a'}`);
      }
      if (guestNationality) {
 this.logger.log(` - Nationality: ${guestNationality}`);
      }
 this.logger.log(` - Providers: ${providers.join(', ')}`);

 // Validation
      if (!cityCode) {
        throw new BadRequestException('City code is required');
      }

     const requestedProviderKeys = (
  Array.isArray(providers) && providers.length > 0
    ? providers
    : ['tbo', 'resavenue', 'hobse']
)
  .map((provider) => String(provider || '').trim().toLowerCase())
  .filter(
    (provider, index, items) =>
      Boolean(provider) && items.indexOf(provider) === index,
  );

// For 725 rooms, do not send the search to TBO.
// Other registered channel managers will continue handling the search.
const providerKeysToSearch =
  Number(roomCount) > HotelSearchService.TBO_MAX_ROOMS
    ? requestedProviderKeys.filter((provider) => provider !== 'tbo')
    : requestedProviderKeys;

if (
  Number(roomCount) > HotelSearchService.TBO_MAX_ROOMS &&
  requestedProviderKeys.includes('tbo')
) {
 this.logger.log(
    `Skipping TBO because roomCount ${roomCount} exceeds the TBO limit of ${HotelSearchService.TBO_MAX_ROOMS}.`,
  );
}

const isTboRequested = providerKeysToSearch.includes('tbo');

if (
  isTboRequested &&
  (!guestNationality ||
    !/^[A-Z]{2}$/i.test(String(guestNationality).trim()))
) {
  throw new BadRequestException(
    'guestNationality is required as ISO-2 code when searching VSR hotels (example: IN).',
  );
}

      const checkIn = this.parseDateOnly(checkInDate);
      const checkOut = this.parseDateOnly(checkOutDate);

      if (checkIn >= checkOut) {
        throw new BadRequestException('Check-in must be before check-out');
      }

 // Compare at day granularity so same-day bookings remain valid after midnight.
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (checkIn < today) {
        throw new BadRequestException('Check-in date cannot be in the past');
      }

  const normalizedRoomCount = Number(roomCount);

if (
  !Number.isInteger(normalizedRoomCount) ||
  normalizedRoomCount < 1
) {
  throw new BadRequestException(
    'roomCount must be a positive integer',
  );
}

if (normalizedRoomCount > HotelSearchService.MAX_ROOMS) {
  throw new BadRequestException(
    `roomCount cannot exceed ${HotelSearchService.MAX_ROOMS}`,
  );
}

      let normalizedOccupancies = occupancies;

      if (adultCount !== undefined || childCount !== undefined || (childAges && childAges.length > 0)) {
        const safeAdultCount = Number(adultCount ?? 0);
        const safeChildCount = Number(childCount ?? 0);
        const safeChildAges = Array.isArray(childAges)
          ? childAges
              .filter((age) => age !== null && age !== undefined && String(age).trim() !== '')
              .map((age) => Number(age))
              .filter((age) => !Number.isNaN(age))
          : [];
        const normalizedChildAges = this.normalizeChildAges(safeChildCount, safeChildAges);

        if (safeAdultCount < 1) {
          throw new BadRequestException('At least one adult is required for hotel search');
        }

        if (roomCount === 1 && safeAdultCount > HotelSearchService.MAX_ADULTS_PER_ROOM) {
          throw new BadRequestException(
            `adultCount cannot exceed ${HotelSearchService.MAX_ADULTS_PER_ROOM} for one room`,
          );
        }

        if (roomCount === 1 && safeChildCount > HotelSearchService.MAX_CHILDREN_PER_ROOM) {
          throw new BadRequestException(
            `childCount cannot exceed ${HotelSearchService.MAX_CHILDREN_PER_ROOM} for one room`,
          );
        }

        if (safeAdultCount + safeChildCount !== guestCount) {
          throw new BadRequestException(
            `guestCount (${guestCount}) must equal adultCount + childCount (${safeAdultCount + safeChildCount})`,
          );
        }

 // Derive occupancies from adult/child counts if not explicitly provided
        if (!normalizedOccupancies || normalizedOccupancies.length === 0) {
          normalizedOccupancies = this.deriveOccupancies(
            roomCount,
            safeAdultCount,
            safeChildCount,
            normalizedChildAges,
          );
        }
      }

      this.validateOccupancies(roomCount, guestCount, normalizedOccupancies);

      // Preview TBO multi-batch search without exposing unbookable results.
      // Disabled by default; existing provider search behavior is unchanged.
      if (
        normalizedRoomCount > HotelSearchService.TBO_MAX_ROOMS &&
        requestedProviderKeys.includes('tbo') &&
        process.env.TBO_BATCH_SEARCH_PREVIEW === 'true'
      ) {
        try {
          const batchResults = await this.tboProvider.searchRoomBatches(
            {
              cityCode,
              checkInDate,
              checkOutDate,
              hotelName: searchCriteria.hotelName,
              roomCount: normalizedRoomCount,
              guestCount,
              guestNationality,
              occupancies: normalizedOccupancies,
              hotelCodes: searchCriteria.hotelCodes,
            },
            searchCriteria.preferences,
          );

          const matchingHotels = matchTboBatchHotels(batchResults);

          this.logger.log(
            `[TBO BATCH PREVIEW] ${normalizedRoomCount} rooms; ` +
            `${batchResults.length} supplier batches; ` +
            `${matchingHotels.length} matching hotel/rate groups. ` +
            `Results are not exposed for booking.`,
                   );

        } catch (error) {
          this.logger.warn(
            `[TBO BATCH PREVIEW] Search failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

// Get only providers eligible for the requested room count.
const activeProviders = providerKeysToSearch
  .map((providerKey) => this.providers.get(providerKey))
  .filter(
    (provider): provider is IHotelProvider =>
      provider !== undefined,
  );

const offlineOnlyRequested = Array.isArray(searchCriteria.providers)
  && searchCriteria.providers.length > 0
  && searchCriteria.providers.every((provider) => String(provider).trim().toLowerCase() === 'offline');

if (activeProviders.length === 0 && !offlineOnlyRequested) {
  if (Number(roomCount) > HotelSearchService.TBO_MAX_ROOMS) {
    throw new BadRequestException(
      `No eligible non-TBO hotel provider is available for ${roomCount} rooms. ` +
        `TBO supports a maximum of ${HotelSearchService.TBO_MAX_ROOMS} rooms.`,
    );
  }

  throw new BadRequestException(
    'No valid hotel providers specified',
  );
}

 this.logger.log(` Searching across ${activeProviders.length} provider(s): ${activeProviders.map(p => p.getName()).join(', ')}`);

      const requestedMealPlanCode = String(searchCriteria.preferences?.mealPlanCode || '').trim().toUpperCase();
      const needsTboFallbackSourceRates = providerKeysToSearch.includes('tbo') &&
        ['CP', 'MAP'].includes(requestedMealPlanCode);
      const mealPlanFallbackConfig = needsTboFallbackSourceRates
        ? await this.getMapDinnerConfig()
        : undefined;
      const preserveMealPlanFallbackSourceRates = mealPlanFallbackConfig?.enabled === true;

 // Search in parallel across all providers
      const searchPromises = activeProviders.map((provider) =>
        this.executeProviderSearch(
          provider,
          {
            cityCode,
            checkInDate,
            checkOutDate,
            hotelName: searchCriteria.hotelName,
            roomCount,
            guestCount,
            guestNationality,
            occupancies: normalizedOccupancies,
            hotelCodes: searchCriteria.hotelCodes,
          },
          provider === this.tboProvider && preserveMealPlanFallbackSourceRates
            ? { ...searchCriteria.preferences, preserveMealPlanFallbackSourceRates: true }
            : searchCriteria.preferences,
        ),
      );

      const includeOfflineHotels =
        !Array.isArray(searchCriteria.providers) ||
        searchCriteria.providers.length === 0 ||
        searchCriteria.providers.some((provider) => String(provider).trim().toLowerCase() === 'offline');

      const offlineSearchPromise = includeOfflineHotels
        ? this.offlineHotelCatalog.searchOfflineHotels({
            cityCode: searchCriteria.cityCode,
            checkInDate: searchCriteria.checkInDate,
            checkOutDate: searchCriteria.checkOutDate,
            roomCount: searchCriteria.roomCount,
            adultCount: searchCriteria.adultCount,
            childCount: searchCriteria.childCount,
            childAges: searchCriteria.childAges,
          })
        : Promise.resolve([] as HotelSearchResult[]);

      const [providerResults, offlineHotels] = await Promise.all([
        Promise.all(searchPromises),
        offlineSearchPromise,
      ]);
      const allHotels = await this.normalizeMealPlanRows(
        await filterOyoHotels(this.prisma, [...providerResults.flat(), ...offlineHotels]),
        searchCriteria,
        searchCriteria.preferences?.mealPlanCode,
        mealPlanFallbackConfig,
      );

      const hotelNameQuery = String(searchCriteria.hotelName || '').trim().toLowerCase();
      const filteredHotels = hotelNameQuery
        ? allHotels.filter((hotel) =>
            String(hotel.hotelName || '').toLowerCase().includes(hotelNameQuery),
          )
        : allHotels;

      if (filteredHotels.length === 0) {
 this.logger.warn(` No hotels found for the given criteria`);
 this.logger.log(` Total Time: ${Date.now() - startTime}ms`);
        return [];
      }

      this.logger.log(` Found ${filteredHotels.length} hotels across all providers and offline catalog`);
 this.logger.log(` Provider Search Time: ${Date.now() - startTime}ms`);

 // Deduplicate and rank hotels
      const uniqueHotels = this.deduplicateHotels(filteredHotels);
      const rankedHotels = this.rankHotels(uniqueHotels, searchCriteria.preferences);

 this.logger.log(` Returning ${rankedHotels.length} unique, ranked hotels`);
 this.logger.log(` Total Service Time: ${Date.now() - startTime}ms\n`);

      return rankedHotels;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : 'No stack trace';
 this.logger.error(`\n Hotel search error: ${errorMessage}`);
 this.logger.error(`Error Stack: ${errorStack}`);
 this.logger.log(` Failed After: ${Date.now() - startTime}ms\n`);
      throw error;
    }
  }

  private async searchAxisRoomsHotels(criteria: HotelSearchDTO): Promise<HotelSearchResult[]> {
    const cityToken = String(criteria.cityCode || '').trim().toLowerCase();
    const checkIn = toDatabaseBusinessDate(criteria.checkInDate);
    const requiredRoomCount = Math.max(Number(criteria.roomCount || 1), 1);
    const hotels = await (this.prisma as any).dvi_hotel.findMany({
      where: { axisrooms_enabled: 1, status: 1, OR: [{ deleted: false }, { deleted: null }] },
      select: { hotel_id: true, hotel_name: true, hotel_city: true, hotel_address: true, hotel_category: true, axisrooms_property_id: true },
    });
    const matching = hotels.filter((hotel: any) => String(hotel.hotel_city || '').trim().toLowerCase() === cityToken || String(hotel.hotel_id) === cityToken);
    const requestedHotelCodes = new Set(String(criteria.hotelCodes || '')
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean));
    const scopedMatching = requestedHotelCodes.size === 0
      ? matching
      : matching.filter((hotel: any) => requestedHotelCodes.has(String(hotel.axisrooms_property_id || hotel.hotel_id || '').trim()));
    const galleryByHotel = await this.hotelGallery?.getHotelImagesForHotels(
      scopedMatching.map((hotel: any) => Number(hotel.hotel_id)),
    );
    const results: HotelSearchResult[] = [];
    for (const hotel of scopedMatching) {
      const availability = await (this.prisma as any).dvi_hotel_room_availability.findMany({
        where: { hotel_id: hotel.hotel_id, start_date: { lte: checkIn }, end_date: { gte: checkIn } },
        select: { room_id: true, free: true, start_date: true, end_date: true, received_at: true },
      });
      const gallery = galleryByHotel?.get(Number(hotel.hotel_id)) || [];
      const effectiveAvailability = new Map<string, any>();
      for (const row of availability) {
        const key = String(row.room_id);
        const current = effectiveAvailability.get(key);
        const receivedAt = new Date(row.received_at).getTime();
        const currentReceivedAt = current ? new Date(current.received_at).getTime() : Number.NaN;
        if (!current || receivedAt > currentReceivedAt) {
          effectiveAvailability.set(key, row);
        }
      }
      const eligibleAvailability = Array.from(effectiveAvailability.values()).filter(
        (row: any) => Number(row.free || 0) >= requiredRoomCount,
      );
      if (!eligibleAvailability.length) continue;
      const roomIds = eligibleAvailability.map((row: any) => Number(row.room_id)).filter((id: number) => id > 0);
      // A rate plan can be maintained locally (for example MAP_PLAN) even
      // when AxisRooms did not send an external room mapping for that plan.
      // The price is still authoritative in dvi_hotel_occupancy_rate, so do
      // not discard the plan solely because axisrooms_room_id is null.
      const plans = await (this.prisma as any).dvi_hotel_room_rate_plan.findMany({ where: { hotel_id: hotel.hotel_id, room_id: { in: roomIds }, status: 1, deleted: 0 }, select: { room_id: true, rateplan_id: true, rateplan_name: true, meal_plan_description: true } });
      if (!plans.length) continue;
      const occupancyRows = await (this.prisma as any).dvi_hotel_occupancy_rate.findMany({ where: { hotel_id: hotel.hotel_id, room_id: { in: roomIds }, start_date: { lte: checkIn }, end_date: { gte: checkIn } }, select: { room_id: true, rateplan_id: true, occupancy_rates: true, start_date: true, end_date: true, received_at: true } });
      const effectiveOccupancy = new Map<string, any>();
      const requestedAdultCount = Math.max(Number(criteria.adultCount || 2), 1);
      for (const row of occupancyRows) {
        const startTime = new Date(row.start_date).getTime();
        const endTime = new Date(row.end_date).getTime();
        const rangeDays = Math.max(0, Math.round((endTime - startTime) / 86_400_000));
        const key = `${row.room_id}|${row.rateplan_id}`;
        const current = effectiveOccupancy.get(key);
        const currentRangeDays = current
          ? Math.max(0, Math.round((new Date(current.end_date).getTime() - new Date(current.start_date).getTime()) / 86_400_000))
          : Number.MAX_SAFE_INTEGER;
        const receivedAt = new Date(row.received_at).getTime();
        const currentReceivedAt = current ? new Date(current.received_at).getTime() : Number.NaN;
        const rowHasRoomRate = this.extractAxisRate(row.occupancy_rates, requestedAdultCount, requiredRoomCount) > 0;
        const currentHasRoomRate = current
          ? this.extractAxisRate(current.occupancy_rates, requestedAdultCount, requiredRoomCount) > 0
          : false;
        // Prefer a row containing the requested room occupancy. A legacy row
        // with only EXTRABED/child supplements must never hide a valid
        // SINGLE/DOUBLE row merely because its date range is shorter.
        if (!current ||
          (rowHasRoomRate && !currentHasRoomRate) ||
          (rowHasRoomRate === currentHasRoomRate &&
            (rangeDays < currentRangeDays || (rangeDays === currentRangeDays && receivedAt > currentReceivedAt)))) {
          effectiveOccupancy.set(key, row);
        }
      }
      const occupancy = Array.from(effectiveOccupancy.values());
      const validPlans = plans.filter((candidate: any) => {
        const rateRow = occupancy.find((row: any) => String(row.room_id) === String(candidate.room_id) && String(row.rateplan_id) === String(candidate.rateplan_id));
        return this.extractAxisRate(rateRow?.occupancy_rates, requestedAdultCount, requiredRoomCount) > 0;
      });
      for (const plan of validPlans) {
        const rateRow = occupancy.find((row: any) => String(row.room_id) === String(plan.room_id) && String(row.rateplan_id) === String(plan.rateplan_id));
        const rate = this.extractAxisRate(rateRow?.occupancy_rates, requestedAdultCount, requiredRoomCount);
        if (!rate) continue;
        const room = await (this.prisma as any).dvi_hotel_rooms.findFirst({ where: { room_ID: plan.room_id, deleted: 0 }, select: { room_title: true } });
        const optionId = `axisrooms:${hotel.hotel_id}:${plan.room_id}:${plan.rateplan_id}:${String(criteria.checkInDate).slice(0, 10)}`;
        const mealPlan = String(plan.meal_plan_description || plan.rateplan_name || plan.rateplan_id || '-');
        results.push({
        provider: 'axisrooms', providerDisplayName: 'AxisRooms', canonicalHotelId: Number(hotel.hotel_id), providerHotelCode: String(hotel.axisrooms_property_id || hotel.hotel_id), rateOptionId: optionId,
        hotelCode: String(hotel.hotel_id), hotelName: String(hotel.hotel_name || 'Hotel'), cityCode: String(hotel.hotel_city || criteria.cityCode), address: String(hotel.hotel_address || ''), rating: Number(hotel.hotel_category || 0), facilities: [], amenities: [], inclusions: [], rateConditions: [], cancellationPolicy: [], images: gallery.map((image) => image.url), primaryImageUrl: gallery.find((image) => image.isPrimary)?.url || null, price: rate, currency: 'INR', roomTypes: [{ roomCode: String(plan.room_id), roomName: String(room?.room_title || 'Room'), bedType: '', capacity: 0, price: rate, cancellationPolicy: '' }], roomType: String(room?.room_title || 'Room'), mealPlan, searchReference: optionId, expiresAt: new Date(Date.now() + 15 * 60 * 1000), pricePerNight: rate, bookingMode: 'LIVE_API', priceSource: 'DATABASE', availabilityStatus: 'AVAILABLE', isLiveRate: false, isLiveBookable: true, isSelectable: true, requiresHotelApproval: false, approvalStatus: 'NOT_REQUIRED', manualConfirmationStatus: 'NOT_STARTED',
        });
      }
    }
    return results;
  }

  private extractAxisRate(value: unknown, adultCount?: number, roomCount = 1): number {
    // EXTRABED and child rates are supplements, never the room rate. A row
    // without the requested SINGLE/DOUBLE rate is not a sellable room option.
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
    const rates = value as Record<string, unknown>;
    const adultsPerRoom = Math.max(
      Math.ceil(Math.max(Number(adultCount || 2), 1) / Math.max(Number(roomCount || 1), 1)),
      1,
    );
    const roomRate = Number(rates[adultsPerRoom <= 1 ? 'SINGLE' : 'DOUBLE']);
    return Number.isFinite(roomRate) && roomRate > 0 ? roomRate : 0;
  }

  private async executeProviderSearch(
    provider: IHotelProvider,
    criteria: HotelSearchCriteria,
    preferences?: HotelPreferences,
  ): Promise<HotelSearchResult[]> {
    try {
 this.logger.log(` [${provider.getName()}] Starting search...`);
 this.logger.log(` [${provider.getName()}] Criteria: ${JSON.stringify(criteria)}`);
      const results = await provider.search(criteria, preferences);
 this.logger.log(` [${provider.getName()}] Found ${results.length} hotels`);
      if (results.length === 0) {
 this.logger.warn(` [${provider.getName()}] Returned empty array!`);
      }
      return results;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : 'No stack';
 this.logger.error(
        `   âŒ [${provider.getName()}] Search failed: ${errorMsg}`,
      );
 this.logger.error(` Stack: ${errorStack}`);
 // Return empty array instead of failing entire search
      return [];
    }
  }

  private deduplicateHotels(hotels: HotelSearchResult[]): HotelSearchResult[] {
 // Don't deduplicate - keep ALL room types for price tier generation
 // Each room type should be treated as a separate pricing option
 // for the tier generation algorithm
 this.logger.log(`Keeping all ${hotels.length} room types (no deduplication) for price tier diversity`);
    return hotels;
  }

  private rankHotels(
    hotels: HotelSearchResult[],
    preferences?: HotelPreferences,
  ): HotelSearchResult[] {
    return hotels.sort((a, b) => {
      const bucketOf = (hotel: HotelSearchResult): number => {
        const provider = String(hotel.provider || '').trim().toLowerCase();
        const providerName = String(hotel.providerDisplayName || '').trim().toLowerCase();
        const offline = provider === 'offline' || providerName === 'offline';
        if (offline) return 2;
        if (provider === 'tbo' || providerName === 'vsr') {
          return hotel.isPriority ? 0 : 1;
        }
        return 0;
      };
      const bucketDifference = bucketOf(a) - bucketOf(b);
      if (bucketDifference !== 0) {
        return bucketDifference;
      }

      // The first bucket combines priority VSR with other live providers and
      // is price ascending. Non-priority VSR follows, and offline is last.
      if (a.price !== b.price) {
        return a.price - b.price;
      }

      // Preserve the existing rating preference as the tie-breaker within a
      // price bucket.
      if (preferences?.minRating) {
        const aRatingMatch = a.rating >= preferences.minRating ? 1 : 0;
        const bRatingMatch = b.rating >= preferences.minRating ? 1 : 0;
        if (aRatingMatch !== bRatingMatch) {
          return bRatingMatch - aRatingMatch;
        }
      }

 // Priority 2: Price (ascending)
      if (a.price !== b.price) {
        return a.price - b.price;
      }

 // Priority 3: Rating (descending)
      return b.rating - a.rating;
    });
  }

  private deriveOccupancies(
    roomCount: number,
    adultCount: number,
    childCount: number,
    childAges?: number[],
  ): Array<{ adults: number; children: number; childrenAges?: number[] }> {
 // Validate that even distribution across rooms won't exceed TBO limits
    const maxAdultsInAnyRoom = Math.ceil(adultCount / roomCount);
    const maxChildrenInAnyRoom = Math.ceil(childCount / roomCount);

    if (maxAdultsInAnyRoom > HotelSearchService.MAX_ADULTS_PER_ROOM) {
      throw new BadRequestException(
        `Cannot distribute ${adultCount} adults across ${roomCount} room(s). ` +
        `Minimum ${maxAdultsInAnyRoom} adults per room exceeds TBO limit of ${HotelSearchService.MAX_ADULTS_PER_ROOM}.`,
      );
    }

    if (maxChildrenInAnyRoom > HotelSearchService.MAX_CHILDREN_PER_ROOM) {
      throw new BadRequestException(
        `Cannot distribute ${childCount} children across ${roomCount} room(s). ` +
        `Minimum ${maxChildrenInAnyRoom} children per room exceeds TBO limit of ${HotelSearchService.MAX_CHILDREN_PER_ROOM}.`,
      );
    }

    return distributeTboSearchOccupancies(roomCount, adultCount, childCount, childAges || []);
  }

  private normalizeChildAges(childCount: number, childAges: number[]): number[] {
    if (childCount <= 0) {
      return [];
    }

    const sanitized = (childAges || [])
      .map((age) => Math.trunc(Number(age)))
      .filter((age) => Number.isFinite(age))
      .map((age) => Math.max(0, Math.min(11, age)));

    if (sanitized.length > childCount) {
 this.logger.warn(
        `Received ${sanitized.length} child ages for childCount ${childCount}; trimming extras.`,
      );
      return sanitized.slice(0, childCount);
    }

    if (sanitized.length < childCount) {
      const missing = childCount - sanitized.length;
 this.logger.warn(
        `Received ${sanitized.length} child ages for childCount ${childCount}; padding ${missing} age(s) with default ${HotelSearchService.DEFAULT_CHILD_AGE}.`,
      );
      return [
        ...sanitized,
        ...Array.from({ length: missing }, () => HotelSearchService.DEFAULT_CHILD_AGE),
      ];
    }

    return sanitized;
  }

  private validateOccupancies(
    roomCount: number,
    guestCount: number,
    occupancies?: Array<{ adults: number; children: number; childrenAges?: number[] }>,
  ): void {
    if (!occupancies || occupancies.length === 0) {
      throw new BadRequestException(
        'Occupancies must be provided and non-empty. This indicates a missing derivation from adultCount/childCount.',
      );
    }

    if (occupancies.length !== roomCount) {
      throw new BadRequestException(
        `occupancies length (${occupancies.length}) must match roomCount (${roomCount})`,
      );
    }

    let totalGuestsFromOccupancy = 0;
    for (let i = 0; i < occupancies.length; i++) {
      const occ = occupancies[i];
      const childrenAges = occ.childrenAges || [];
      totalGuestsFromOccupancy += occ.adults + occ.children;

      if (occ.adults > HotelSearchService.MAX_ADULTS_PER_ROOM) {
        throw new BadRequestException(
          `occupancies[${i}].adults cannot exceed ${HotelSearchService.MAX_ADULTS_PER_ROOM}`,
        );
      }

      if (occ.children > HotelSearchService.MAX_CHILDREN_PER_ROOM) {
        throw new BadRequestException(
          `occupancies[${i}].children cannot exceed ${HotelSearchService.MAX_CHILDREN_PER_ROOM}`,
        );
      }

      if (occ.children > 0 && childrenAges.length === 0) {
        throw new BadRequestException(
          `occupancies[${i}].childrenAges is required when children > 0`,
        );
      }

      if (childrenAges.length !== occ.children) {
        throw new BadRequestException(
          `occupancies[${i}].childrenAges length must equal children count`,
        );
      }

      const hasInvalidAge = childrenAges.some((age) => age < 0 || age > 11);
      if (hasInvalidAge) {
        throw new BadRequestException(
          `occupancies[${i}].childrenAges must be between 0 and 11`,
        );
      }
    }

    if (totalGuestsFromOccupancy !== guestCount) {
      throw new BadRequestException(
        `guestCount (${guestCount}) does not match occupancies total (${totalGuestsFromOccupancy})`,
      );
    }
  }
}
