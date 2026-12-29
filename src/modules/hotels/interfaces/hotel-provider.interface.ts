import type { TboMultiBatchStaySnapshot } from '../utils/tbo-multi-batch-stay.util';
import type { TboRoomOccupancy } from '../utils/tbo-occupancy.util';

export interface IHotelProvider {
  getName(): string;

  search(
    criteria: HotelSearchCriteria,
    preferences?: HotelPreferences,
  ): Promise<HotelSearchResult[]>;

  getConfirmation(
    confirmationRef: string,
  ): Promise<HotelConfirmationDetails>;

  confirmBooking(
    bookingDetails: HotelConfirmationDTO,
  ): Promise<HotelConfirmationResult>;

  cancelBooking(
    confirmationRef: string,
    reason: string,
  ): Promise<CancellationResult>;
}

export interface HotelSearchResult {
  tboChildWithBedRooming?: TboRoomOccupancy[];
  provider: string;
  tboMultiBatchStay?: TboMultiBatchStaySnapshot;
 /** User-facing provider label; keep provider unchanged for internal routing. */
  providerDisplayName?: string;
  isPriority?: boolean;
  canonicalHotelId?: number | null;
  providerHotelCode?: string;
  /** Verified older TBO property code for this rate. Hotel identity stays canonical. */
  tboAvailabilityHotelCode?: string;
  /** Backend-issued stable commercial identity; never created by the client. */
  selectionKey?: string;
  rateOptionId?: string;
  roomId?: string | number;
  roomTypeId?: number;
  rateOptions?: Array<Record<string, unknown>>;
  hotelCode: string;
  hotelName: string;
  cityCode: string;
  /** The property's city from the supplier master, independent of the search city code. */
  supplierHotelCity?: string | null;
  address: string;
  latitude?: number | string | null;
  longitude?: number | string | null;
  distanceKm?: number | null;
  distanceStatus?: 'WITHIN_RADIUS' | 'OUTSIDE_RADIUS' | 'UNKNOWN';
  distanceReference?: 'HOTSPOT' | 'DESTINATION_CENTRE' | 'ROUTE_DESTINATION' | 'UNKNOWN';
  distanceSource?: string | null;
  accommodationType?: string | null;
  propertyType?: string | null;
  tags?: string[];
  rating: number;
 category?: string; // Hotel category/star rating
  hotelCategoryId?: number | null;
  hotelCategoryName?: string | null;
  hotelCategoryCode?: string | null;
  isHouseboat?: boolean;
  houseboatOnly?: boolean;
  facilities: string[];
  amenities?: string[];
  inclusions?: string[];
  rateConditions?: any[];
  cancellationPolicy?: any[] | string;
  images: string[];
  primaryImageUrl?: string | null;
  price: number;
  netAmount?: number;
  totalFare?: number;
  currency: string;
  roomTypes: RoomType[];
 roomType?: string; // Current room type name
 mealPlan?: string; // Meal plan info (if available)
 mealPlanCode?: string;
  /** Whether the selected supplier room/rate can be held. */
  isRefundable?: boolean;
 mealPlanBreakdown?: Record<string, unknown>;
 nightlyMealPlanBreakdown?: Array<Record<string, unknown>>;
 searchReference: string; // Used for confirmation
  bookingCode?: string;
 expiresAt: Date; // When search result expires
  supplierSessionExpiresAt?: string;
  supplierSearchCompletedAt?: string;
  pricePerNight?: number;
  totalStayPrice?: number;
  /** Requested room count used to obtain the supplier amount. */
  roomCount?: number;
  totalNoOfRooms?: number;
  /** TBO Search returned an aggregate amount for the requested rooms. */
  amountIncludesRoomCount?: boolean;
  /** Server-calculated TBO all-in room/night rates allocated from TotalFare. */
  tboRoomNightBreakdown?: Array<{
    roomNumber: number;
    date: string;
    adults: number;
    children: number;
    childrenAges: number[];
    baseAmount: number;
    fareAdjustment: number;
    allInAmount: number;
    nightTotal: number;
  }>;
  numberOfNights?: number;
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
  nightlyRates?: Array<{
    date: string;
    baseAmount: number;
    sellAmount: number;
    /**
     * The selected logical stay is projected back to each physical
     * route-night before persistence. Keep the supplier identity and the
     * already-calculated commercial fields on that night so the projection
     * does not fall back to the anchor night's rate.
     */
    [key: string]: unknown;
  }>;
  priceLabel?: string;
  priceSource?: 'LIVE_API' | 'DATABASE' | 'LEGACY_UNKNOWN';
  bookingMode?: 'LIVE_API' | 'MANUAL_APPROVAL';
  requiresHotelApproval?: boolean;
  isLiveRate?: boolean;
  isLiveBookable?: boolean;
  isSelectable?: boolean;
  approvalStatus?: 'NOT_REQUESTED' | 'NOT_REQUIRED' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  manualConfirmationStatus?: 'NOT_STARTED' | 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'FAILED' | 'CANCELLED';
 // Supplement summary at hotel level
  supplementSummary?: {
    hasSupplements: boolean;
    supplementCount: number;
    atPropertyChargeCount: number;
 requiresReview: boolean; // true if unknown types or mandatory charges
  };
  isBookable?: boolean;
  externalStay?: boolean;
  availabilityStatus?: 'AVAILABLE' | 'LIVE_AVAILABLE' | 'BATCH_SEARCH_MATCH' | 'OFFLINE_APPROVAL_REQUIRED' | 'NO_SUPPLIER_AVAILABILITY' | 'NO_AVAILABILITY' | 'NOT_BOOKABLE' | 'UNAVAILABLE' | 'RESTRICTED' | 'STALE' | 'UNKNOWN';
  availabilityMessage?: string | null;
  availableAgainFrom?: string | null;
}

export interface RoomType {
  roomCode: string;
  roomName: string;
  /** Canonical supplier rate-plan identity for this room/rate option. */
  mealPlan?: string;
  bedType: string;
  capacity: number;
  price: number;
  cancellationPolicy: string;
  /** Whether this supplier room/rate can be held. */
  isRefundable?: boolean;
 // Supplements (optional - from search response)
  supplements?: Array<{
 type: string; // "AtProperty", etc
    description: string;
    amount: number;
    currency: string;
    chargeType?: string;
    fromDate?: string;
  }>;
}

export interface HotelSearchCriteria {
  cityCode: string;
 checkInDate: string; // YYYY-MM-DD
  checkOutDate: string;
  /** Optional property-name filter for interactive, provider-scoped search. */
  hotelName?: string;
  roomCount: number;
  guestCount: number;
  guestNationality?: string;
  occupancies?: RoomOccupancy[];
 hotelCodes?: string; // Optional: specific hotel codes to search (comma-separated)
}

export type RoomOccupancy = TboRoomOccupancy;

export interface HotelPreferences {
  minRating?: number;
  maxPrice?: number;
  facilities?: string[];
  preferredProvider?: string;
  starRatings?: number[];
  mealPlanCode?: string;
  tboMealType?: string;
  /** Optional TBO Search room-count override for flows that require an exact room quote. */
  tboNoOfRooms?: number;
  /** Separate response limit for an expanded, single-property room search. */
  tboRoomOptionLimit?: number;
  /** Internal flag: retain VSR EP rates as inputs to the requested CP/MAP fallback. */
  preserveMealPlanFallbackSourceRates?: boolean;
  /** Internal itinerary city policy. Restrict TBO Search to classified houseboats. */
  houseboatOnly?: boolean;
}

export interface HotelConfirmationDTO {
  itineraryPlanId: number;
  searchReference: string;
  hotelCode: string;
  checkInDate: string;
  checkOutDate: string;
  roomCount: number;
  guestNationality?: string;
  guests: GuestDetails[];
  rooms: RoomSelection[];
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  invCode?: number;
  rateCode?: number;
}

export interface GuestDetails {
  title?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  nationality?: string;
  pan?: string;
  passportNo?: string;
}

export interface RoomSelection {
  roomCode: string;
  quantity: number;
  guestCount: number;
}

export interface HotelConfirmationResult {
  provider: string;
 /** User-facing provider label; keep provider unchanged for internal routing. */
  providerDisplayName?: string;
  confirmationReference: string;
  hotelCode: string;
  hotelName: string;
  checkIn: string;
  checkOut: string;
  roomCount: number;
  totalPrice: number;
  priceBreadown: {
    roomCharges: number;
    taxes: number;
    discounts: number;
  };
  cancellationPolicy: string;
  status: string;
  bookingDeadline: string;
}

export interface HotelConfirmationDetails {
  confirmationRef: string;
  bookingId?: number;
  hotelName: string;
  checkIn: string;
  checkOut: string;
  roomCount: number;
  totalPrice: number;
  status: string;
  /** Supplier-provided deadline for an active hold, when available. */
  bookingDeadline?: string | null;
  /** Whether the supplier has issued a voucher for this booking. */
  voucherStatus?: boolean | null;
  cancellationPolicy: string;
}

export interface CancellationResult {
  cancellationRef: string;
  refundAmount: number;
  charges: number;
  refundDays: number;
}
