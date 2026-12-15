import { requireOwner } from '../../auth/booking-wallet.policy';
import { lockBookingOwner } from '../policies/booking-owner';
// FILE: src/modules/itineraries/services/itinerary-hotel-confirmation-support.service.ts

import { Injectable, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isTboBatchBooking } from '../../hotels/utils/tbo-complete-batch-validation.util';
import { PrismaService } from '../../../prisma.service';
import { ConfirmQuotationDto } from '../dto/confirm-quotation.dto';
import { ItineraryDetailsService } from '../itinerary-details.service';

type HotelConfirmationSupportCallbacks = Partial<Record<
  'mergeConsecutiveSupplierHotelBookings'
  | 'pruneHotelBookingsCoveredByMultiNight'
  | 'getProviderBookableHotelBookings'
  | 'getConfirmHotelGroupType'
  | 'uniquePositiveNumbers'
  | 'bookingKey'
  | 'assertConsistentMultiNightHotelSelection'
  | 'getAgentWalletBalance',
  (...args: any[]) => any
>>;


@Injectable()
export class ItineraryHotelConfirmationSupportService {
  private callbacks: HotelConfirmationSupportCallbacks = {};

  constructor(
    private readonly prisma: PrismaService,
    private readonly itineraryDetails: ItineraryDetailsService,
  ) {}

  setCallbacks(callbacks: HotelConfirmationSupportCallbacks) {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  private call(name: keyof HotelConfirmationSupportCallbacks, ...args: any[]) {
    const callback = this.callbacks[name];
    if (!callback) {
      throw new Error(`Hotel confirmation support callback is not configured: ${String(name)}`);
    }
    return callback(...args);
  }

  private mergeConsecutiveSupplierHotelBookings(...args: any[]) { return this.call('mergeConsecutiveSupplierHotelBookings', ...args); }
  private pruneHotelBookingsCoveredByMultiNight(...args: any[]) { return this.call('pruneHotelBookingsCoveredByMultiNight', ...args); }
  private getProviderBookableHotelBookings(...args: any[]) { return this.call('getProviderBookableHotelBookings', ...args); }
  private getConfirmHotelGroupType(...args: any[]) { return this.call('getConfirmHotelGroupType', ...args); }
  private uniquePositiveNumbers(...args: any[]) { return this.call('uniquePositiveNumbers', ...args); }
  private bookingKey(...args: any[]) { return this.call('bookingKey', ...args); }
  private assertConsistentMultiNightHotelSelection(...args: any[]) { return this.call('assertConsistentMultiNightHotelSelection', ...args); }
  private getAgentWalletBalance(...args: any[]) { return this.call('getAgentWalletBalance', ...args); }

  async syncSelectedHotelDraftRowsForConfirmation(
    dto: ConfirmQuotationDto,
    userId: number,
  ): Promise<{
    providerHotelBookings: any[];
    selectedRouteIds: number[];
    externalRouteIds: number[];
    groupType: number;
    skippedExternalStayCount: number;
  }> {
 console.debug(
      `[CONFIRM_HOTELS] incoming hotel_bookings count=${dto.hotel_bookings?.length || 0}`,
    );
    // A route on the itinerary's checkout date is a departure route, not an
    // overnight hotel stay. Exclude it before selection sync/copy so a one
    // night stay cannot become a second confirmed hotel row.
    const planModel = (this.prisma as any)?.dvi_itinerary_plan_details;
    const plan = planModel?.findUnique
      ? await planModel.findUnique({
          where: { itinerary_plan_ID: dto.itinerary_plan_ID },
          select: { trip_end_date_and_time: true },
        })
      : null;
    const eligibleHotelRouteIds = plan?.trip_end_date_and_time
      ? new Set(
          (
            await (this.prisma as any).dvi_itinerary_route_details.findMany({
              where: {
                itinerary_plan_ID: dto.itinerary_plan_ID,
                itinerary_route_date: { lt: plan.trip_end_date_and_time },
                deleted: 0,
                status: 1,
              },
              select: { itinerary_route_ID: true },
            })
          ).map((route) => Number(route.itinerary_route_ID)).filter((id) => id > 0),
        )
      : null;
    const isEligibleRoute = (routeId: unknown) =>
      !eligibleHotelRouteIds || eligibleHotelRouteIds.has(Number(routeId || 0));
    const removedRouteIds = new Set<number>();
    const removedRows = await (this.prisma as any).dvi_itinerary_plan_hotel_details.findMany({
      where: {
        itinerary_plan_id: Number(dto.itinerary_plan_ID),
        selection_origin: 'USER_REMOVED',
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_id: true,
        selected_price_snapshot: true,
      },
    });
    removedRows.forEach((row: any) => {
      const snapshot = (() => {
        try {
          const parsed = typeof row?.selected_price_snapshot === 'string'
            ? JSON.parse(row.selected_price_snapshot)
            : row?.selected_price_snapshot;
          return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
          return {};
        }
      })();
      [
        Number(row?.itinerary_route_id || 0),
        ...(Array.isArray(snapshot?.removedRouteIds) ? snapshot.removedRouteIds : []),
      ].map(Number).filter((routeId) => routeId > 0).forEach((routeId) => removedRouteIds.add(routeId));
    });
    const filteredHotelBookings = (dto.hotel_bookings || []).flatMap((booking: any) => {
      const routeIds = Array.isArray(booking?.routeIds)
        ? this.uniquePositiveNumbers(booking.routeIds)
          .filter(isEligibleRoute)
          .filter((routeId) => !removedRouteIds.has(Number(routeId)))
        : [];
      const routeId = Number(booking?.routeId || 0);
      const normalizedRouteId = removedRouteIds.has(routeId) ? 0 : routeId;

      if (isTboBatchBooking(booking)) {
        if (!isEligibleRoute(normalizedRouteId) || !routeIds.includes(normalizedRouteId) ||
            routeIds.length !== booking.routeIds?.length) {
          throw new BadRequestException('The selected VSR batches no longer match the active itinerary routes.');
        }
        return [booking];
      }
      if (routeIds.length > 0) {
        return [{
          ...booking,
          routeId: isEligibleRoute(normalizedRouteId) && normalizedRouteId > 0 ? normalizedRouteId : routeIds[0],
          routeIds,
          nights: routeIds.length,
        }];
      }

      return isEligibleRoute(normalizedRouteId) && normalizedRouteId > 0 ? [booking] : [];
    });
    const incomingHotelBookings = this.pruneHotelBookingsCoveredByMultiNight(
      this.mergeConsecutiveSupplierHotelBookings(filteredHotelBookings),
    );
    (dto as any).hotel_bookings = incomingHotelBookings;
    const providerHotelBookings = this.getProviderBookableHotelBookings(incomingHotelBookings);
    const manualApprovalHotelBookings = incomingHotelBookings.filter((hotel: any) => {
      const provider = String(hotel?.provider || '').trim().toLowerCase();
      const bookingMode = String(hotel?.bookingMode || '').trim().toUpperCase();
      return provider === 'offline' || hotel?.requiresHotelApproval === true || bookingMode === 'MANUAL_APPROVAL';
    });
    const groupType = this.getConfirmHotelGroupType(dto);
 console.debug(
      `[CONFIRM_HOTELS] normalized hotel_bookings count=${incomingHotelBookings.length}`,
    );

    this.assertConsistentMultiNightHotelSelection(providerHotelBookings);

 // Confirmation must use the same backend-selected rate snapshot as the
 // draft preview. Monetary values sent by the browser are deliberately not
 // trusted for persistence or wallet calculations.
    const draftSelections = providerHotelBookings.filter((booking: any) => !isTboBatchBooking(booking));
    const authoritativePreview = draftSelections.length > 0
      ? await this.itineraryDetails.previewHotelSelectionCost({
          planId: dto.itinerary_plan_ID,
          selections: draftSelections,
          groupType: this.getConfirmHotelGroupType(dto),
        })
      : null;
    const authoritativePricingByRoute = new Map<number, any>(
      (authoritativePreview?.selectedHotelBreakdown || []).map((row: any) => [
        Number(row.routeId || 0),
        row,
      ]),
    );

    const manualMismatchOverrideRows = providerHotelBookings.filter((booking: any) =>
      Boolean(booking?.manualRoomMealMismatchOverride),
    );

    if (manualMismatchOverrideRows.length > 0) {
 console.warn('[CONFIRM_QUOTATION_MANUAL_ROOM_MEAL_MISMATCH_OVERRIDE]', {
        planId: dto.itinerary_plan_ID,
        count: manualMismatchOverrideRows.length,
        rows: manualMismatchOverrideRows.map((booking: any) => ({
          routeId: booking?.routeId,
          provider: booking?.provider,
          hotelCode: booking?.hotelCode,
          hotelName: booking?.hotelName,
          roomId: booking?.roomId,
          rateId: booking?.rateId,
          roomType: booking?.roomType,
          mealPlan: booking?.mealPlan,
        })),
      });
    }

    const selectedRouteIds = this.uniquePositiveNumbers([
      ...((dto as any).selected_hotel_route_ids || []),
      ...providerHotelBookings.flatMap((hotel: any) => {
        const routeIds = Array.isArray(hotel?.routeIds) && hotel.routeIds.length > 0
          ? hotel.routeIds
          : [hotel?.routeId];

        return routeIds;
      }),
      ...manualApprovalHotelBookings.flatMap((hotel: any) => {
        const routeIds = Array.isArray(hotel?.routeIds) && hotel.routeIds.length > 0
          ? hotel.routeIds
          : [hotel?.routeId];

        return routeIds;
      }),
    ]).filter(isEligibleRoute);

    const externalRouteIds = this.uniquePositiveNumbers(
      (dto as any).external_stay_route_ids || [],
    ).filter((routeId) => !selectedRouteIds.includes(routeId));

    const skippedExternalStayCount =
      incomingHotelBookings.length - providerHotelBookings.length - manualApprovalHotelBookings.length;

    const explicitHotelStateProvided =
      selectedRouteIds.length > 0 ||
      externalRouteIds.length > 0 ||
      incomingHotelBookings.length > 0;

    if (explicitHotelStateProvided) {
      await this.prisma.dvi_itinerary_plan_hotel_details.updateMany({
        where: {
          itinerary_plan_id: dto.itinerary_plan_ID,
          deleted: 0,
          NOT: {
            group_type: groupType,
          },
        } as any,
        data: {
          deleted: 1,
          status: 0,
          updatedon: new Date(),
        } as any,
      });

      await this.prisma.dvi_itinerary_plan_hotel_room_details.updateMany({
        where: {
          itinerary_plan_id: dto.itinerary_plan_ID,
          deleted: 0,
          NOT: {
            group_type: groupType,
          },
        } as any,
        data: {
          deleted: 1,
          status: 0,
          updatedon: new Date(),
        } as any,
      });

      await this.prisma.dvi_itinerary_plan_hotel_room_amenities.updateMany({
        where: {
          itinerary_plan_id: dto.itinerary_plan_ID,
          deleted: 0,
          NOT: {
            group_type: groupType,
          },
        } as any,
        data: {
          deleted: 1,
          status: 0,
          updatedon: new Date(),
        } as any,
      });

      const staleWhere: any = {
        itinerary_plan_id: dto.itinerary_plan_ID,
        group_type: groupType,
        deleted: 0,
      };

      if (selectedRouteIds.length > 0) {
        staleWhere.itinerary_route_id = {
          notIn: selectedRouteIds,
        };
      } else if (externalRouteIds.length > 0) {
        staleWhere.itinerary_route_id = {
          in: externalRouteIds,
        };
      }

      if (selectedRouteIds.length > 0 || externalRouteIds.length > 0) {
        const staleHotelRows =
          await this.prisma.dvi_itinerary_plan_hotel_details.findMany({
            where: staleWhere,
            select: {
              itinerary_plan_hotel_details_ID: true,
              itinerary_route_id: true,
            },
          });

        const staleHotelDetailsIds = this.uniquePositiveNumbers(
          staleHotelRows.map((row) => row.itinerary_plan_hotel_details_ID),
        );

        const staleRouteIds = this.uniquePositiveNumbers(
          staleHotelRows.map((row) => row.itinerary_route_id),
        );

        if (staleHotelDetailsIds.length > 0) {
          await this.prisma.dvi_itinerary_plan_hotel_details.updateMany({
            where: {
              itinerary_plan_hotel_details_ID: {
                in: staleHotelDetailsIds,
              },
            },
            data: {
              deleted: 1,
              status: 0,
              updatedon: new Date(),
            },
          });
        }

        if (staleHotelDetailsIds.length > 0 || staleRouteIds.length > 0) {
          await this.prisma.dvi_itinerary_plan_hotel_room_details.updateMany({
            where: {
              itinerary_plan_id: dto.itinerary_plan_ID,
              group_type: groupType,
              deleted: 0,
              OR: [
                ...(staleHotelDetailsIds.length > 0
                  ? [
                      {
                        itinerary_plan_hotel_details_id: {
                          in: staleHotelDetailsIds,
                        },
                      },
                    ]
                  : []),
                ...(staleRouteIds.length > 0
                  ? [
                      {
                        itinerary_route_id: {
                          in: staleRouteIds,
                        },
                      },
                    ]
                  : []),
              ],
            } as any,
            data: {
              deleted: 1,
              status: 0,
              updatedon: new Date(),
            } as any,
          });

          await this.prisma.dvi_itinerary_plan_hotel_room_amenities.updateMany({
            where: {
              itinerary_plan_id: dto.itinerary_plan_ID,
              group_type: groupType,
              deleted: 0,
              OR: [
                ...(staleHotelDetailsIds.length > 0
                  ? [
                      {
                        itinerary_plan_hotel_details_id: {
                          in: staleHotelDetailsIds,
                        },
                      },
                    ]
                  : []),
                ...(staleRouteIds.length > 0
                  ? [
                      {
                        itinerary_route_id: {
                          in: staleRouteIds,
                        },
                      },
                    ]
                  : []),
              ],
            } as any,
            data: {
              deleted: 1,
              status: 0,
              updatedon: new Date(),
            } as any,
          });
        }

 console.log('[CONFIRM_HOTEL_STALE_ROWS_DEACTIVATED]', {
          planId: dto.itinerary_plan_ID,
          groupType,
          selectedRouteIds,
          externalRouteIds,
          staleHotelDetailsIds,
          staleRouteIds,
        });
      }
    }

    const getNextDateOnly = (date: string): string => {
      const raw = String(date || '').trim();

      if (!raw) {
        return '';
      }

      const parsed = new Date(`${raw}T00:00:00.000Z`);

      if (Number.isNaN(parsed.getTime())) {
        return '';
      }

      parsed.setUTCDate(parsed.getUTCDate() + 1);
      return parsed.toISOString().slice(0, 10);
    };

    const selectedHotelBookingsForDraft = [
      ...draftSelections,
      ...manualApprovalHotelBookings.filter((booking: any) => !providerHotelBookings.includes(booking)),
    ];

    const expandedDraftBookings = selectedHotelBookingsForDraft.flatMap((booking: any) => {
      const isMultiNightBooking = Boolean(booking?.multiNightBooking);

      const routeIds = isMultiNightBooking && Array.isArray(booking?.routeIds) && booking.routeIds.length > 0
        ? this.uniquePositiveNumbers(booking.routeIds)
        : this.uniquePositiveNumbers([booking?.routeId]);

      if (routeIds.length <= 1) {
        return [booking];
      }

      const nightlyRates = Array.isArray(booking?.nightlyRates)
        ? booking.nightlyRates
        : [];

      const fallbackTotal = Number(
        booking?.totalAmountAfterTax ??
          booking?.netAmount ??
          booking?.totalAmount ??
          booking?.totalHotelCost ??
          0,
      );

      const fallbackPerNight =
        routeIds.length > 0 && fallbackTotal > 0
          ? fallbackTotal / routeIds.length
          : fallbackTotal;

      return routeIds.map((routeId: number, index: number) => {
        const nightlyRate = nightlyRates[index];
        const checkInDate = String(
          nightlyRate?.date ||
            booking?.checkInDate ||
            '',
        ).trim();

        const amountAfterTax = Number(
          nightlyRate?.amountAfterTax ??
            nightlyRate?.baseAmount ??
            fallbackPerNight ??
            0,
        );

        return {
          ...booking,
          routeId,
          checkInDate,
          checkOutDate: getNextDateOnly(checkInDate),
          netAmount: amountAfterTax,
          totalAmount: amountAfterTax,
          totalHotelCost: amountAfterTax,
          totalAmountAfterTax: amountAfterTax,
          roomId: String(booking?.roomId || '').trim() || undefined,
          rateId: String(booking?.rateId || '').trim() || undefined,
          roomType: String(booking?.roomType || '').trim() || undefined,
          mealPlan: String(booking?.mealPlan || '').trim() || undefined,
          multiNightBooking: true,
          multiNightParentRouteId: Number(booking?.routeId || 0),
          routeIds,
          stayKey: booking?.stayKey,
        };
      });
    });

    for (const booking of expandedDraftBookings) {
      const normalizedProvider = String((booking as any).provider || '')
        .trim()
        .toLowerCase();
      const isManualApproval = normalizedProvider === 'offline' ||
        Boolean((booking as any).requiresHotelApproval) ||
        String((booking as any).bookingMode || '').trim().toUpperCase() === 'MANUAL_APPROVAL';

      const hotelCodeRaw = String((booking as any).hotelCode || '').trim();
      // Provider hotel codes are not canonical dvi_hotel.hotel_id values.
      // Persist the canonical identity supplied by the selection DTO and keep
      // the provider code in hotel_code for booking/provider operations.
      const canonicalHotelId = Number((booking as any).canonicalHotelId ?? (booking as any).hotelId ?? 0);
      const hotelId = Number.isFinite(canonicalHotelId) && canonicalHotelId > 0 ? canonicalHotelId : 0;
      const hotelCodeForSave = hotelCodeRaw || null;

      let bookingAmount = Number(
        (booking as any).prebookContext?.prebookNetAmount ??
          (booking as any).prebookContext?.finalPrice ??
          (booking as any).netAmount ??
          (booking as any).totalAmount ??
          (booking as any).totalHotelCost ??
          0,
      );

      let bookingTaxAmount = Number(
        (booking as any).totalHotelTaxAmount ??
          (booking as any).taxAmount ??
          0,
      );

      const bookingRoomCount = Math.max(
        Number((booking as any).numberOfRooms ?? (booking as any).noOfRooms ?? 1),
        1,
      );

      const routeId = Number((booking as any).routeId || 0);
      if (!routeId) {
        continue;
      }

      const authoritativeRate = authoritativePricingByRoute.get(routeId);
      if (providerHotelBookings.length > 0 && !isManualApproval && !authoritativeRate) {
        throw new BadRequestException(`Selected hotel rate could not be revalidated for route ${routeId}`);
      }
      if (authoritativeRate) {
        const authoritativeTax = Number(authoritativeRate.roomGstAmount || 0)
          + Number(authoritativeRate.marginGstAmount || 0);
        bookingTaxAmount = Number(authoritativeTax.toFixed(2));
        bookingAmount = Number(
          Math.max(0, Number(authoritativeRate.totalAmount || 0) - authoritativeTax).toFixed(2),
        );
      }

      const route = await this.prisma.dvi_itinerary_route_details.findFirst({
        where: {
          itinerary_plan_ID: dto.itinerary_plan_ID,
          itinerary_route_ID: routeId,
          deleted: 0,
        },
        select: {
          itinerary_route_date: true,
          location_name: true,
          next_visiting_location: true,
        },
      });

      const existing =
        await this.prisma.dvi_itinerary_plan_hotel_details.findFirst({
          where: {
            itinerary_plan_id: dto.itinerary_plan_ID,
            itinerary_route_id: routeId,
            group_type: groupType,
            hotel_required: { not: 2 },
            deleted: 0,
          } as any,
          orderBy: {
            itinerary_plan_hotel_details_ID: 'desc',
          } as any,
        });

      let selectedDraftHotelDetailsId = 0;

      let selectedPriceSnapshot: any = {};
      const rawSelectedPriceSnapshot = (booking as any).selectedPriceSnapshot;
      if (rawSelectedPriceSnapshot && typeof rawSelectedPriceSnapshot === 'object') {
        selectedPriceSnapshot = { ...rawSelectedPriceSnapshot };
      } else if (typeof rawSelectedPriceSnapshot === 'string') {
        try {
          const parsed = JSON.parse(rawSelectedPriceSnapshot);
          if (parsed && typeof parsed === 'object') selectedPriceSnapshot = { ...parsed };
        } catch { /* preserve a clean object for the authoritative fields below */ }
      }
      // Store the supplier selection identity in the existing snapshot. TBO
      // confirmation responses do not consistently echo RoomTypeName, while
      // the copied legacy room-detail row may belong to a previous selection.
      selectedPriceSnapshot = {
        ...selectedPriceSnapshot,
        ...((booking as any).roomType || selectedPriceSnapshot.roomType
          ? { roomType: (booking as any).roomType || selectedPriceSnapshot.roomType }
          : {}),
        ...((booking as any).roomId || selectedPriceSnapshot.roomId
          ? { roomId: (booking as any).roomId || selectedPriceSnapshot.roomId }
          : {}),
        ...((booking as any).rateId || selectedPriceSnapshot.rateId
          ? { rateId: (booking as any).rateId || selectedPriceSnapshot.rateId }
          : {}),
        ...((booking as any).mealPlan || selectedPriceSnapshot.mealPlan
          ? { mealPlan: (booking as any).mealPlan || selectedPriceSnapshot.mealPlan }
          : {}),
        ...((normalizedProvider || selectedPriceSnapshot.provider)
          ? { provider: normalizedProvider || selectedPriceSnapshot.provider }
          : {}),
        ...((hotelCodeForSave || selectedPriceSnapshot.hotelCode)
          ? { hotelCode: hotelCodeForSave || selectedPriceSnapshot.hotelCode }
          : {}),
      };

      const saveData: any = {
        group_type: groupType,
        itinerary_route_date: route?.itinerary_route_date || undefined,
        itinerary_route_location:
          route?.next_visiting_location || route?.location_name || undefined,
        total_hotel_cost: bookingAmount,
        total_hotel_tax_amount: bookingTaxAmount,
        total_room_cost: authoritativeRate
          ? Number(authoritativeRate.baseAmount || 0)
          : undefined,
        total_room_gst_amount: authoritativeRate
          ? Number(authoritativeRate.roomGstAmount || 0)
          : undefined,
        hotel_margin_rate: authoritativeRate
          ? Number(authoritativeRate.marginAmount || 0)
          : undefined,
        hotel_margin_rate_tax_amt: authoritativeRate
          ? Number(authoritativeRate.marginGstAmount || 0)
          : undefined,
        total_hotel_meal_plan_cost: 0,
        total_hotel_meal_plan_cost_gst_amount: 0,
        total_amenities_cost: 0,
        total_extra_bed_cost: 0,
        total_childwith_bed_cost: 0,
        total_childwithout_bed_cost: 0,
        total_no_of_rooms: bookingRoomCount,
        hotel_id: hotelId,
        hotel_code: hotelCodeForSave,
        hotel_provider: normalizedProvider || null,
        hotel_booking_mode: isManualApproval ? 'MANUAL_APPROVAL' : 'LIVE_API',
        price_source: isManualApproval ? String((booking as any).priceSource || 'DATABASE') : String((booking as any).priceSource || 'LIVE_API'),
        is_live_rate: !isManualApproval,
        selected_rate_option_id: (booking as any).selectedRateOptionId || (booking as any).rateOptionId || null,
        selected_price_per_night: (booking as any).selectedPricePerNight || (booking as any).pricePerNight || null,
        selected_total_price: (booking as any).selectedTotalPrice || (booking as any).totalStayPrice || bookingAmount,
        selected_currency: (booking as any).selectedCurrency || (booking as any).currency || 'INR',
        selected_price_snapshot: JSON.stringify(selectedPriceSnapshot),
        hotel_approval_status: isManualApproval
          ? existing?.hotel_approval_status || (booking as any).approvalStatus || 'PENDING_APPROVAL'
          : 'NOT_REQUIRED',
        hotel_approval_requested_at: isManualApproval
          ? existing?.hotel_approval_requested_at || new Date()
          : null,
        hotel_approval_requested_by: isManualApproval
          ? existing?.hotel_approval_requested_by || userId
          : null,
        manual_confirmation_status: isManualApproval
          ? existing?.manual_confirmation_status || (booking as any).manualConfirmationStatus || 'NOT_STARTED'
          : 'NOT_STARTED',
        hotel_required: 1,
        status: 1,
        deleted: 0,
        updatedon: new Date(),
      };

      if (existing) {
        const updated =
          await this.prisma.dvi_itinerary_plan_hotel_details.update({
            where: {
              itinerary_plan_hotel_details_ID:
                existing.itinerary_plan_hotel_details_ID,
            },
            data: saveData,
          });

        selectedDraftHotelDetailsId = Number(
          (updated as any).itinerary_plan_hotel_details_ID || 0,
        );
      } else {
        const created =
          await this.prisma.dvi_itinerary_plan_hotel_details.create({
            data: {
              itinerary_plan_id: dto.itinerary_plan_ID,
              itinerary_route_id: routeId,
              createdby: userId,
              createdon: new Date(),
              ...saveData,
            },
          });

        selectedDraftHotelDetailsId = Number(
          (created as any).itinerary_plan_hotel_details_ID || 0,
        );
      }

      await this.prisma.dvi_itinerary_plan_hotel_details.updateMany({
        where: {
          itinerary_plan_id: dto.itinerary_plan_ID,
          itinerary_route_id: routeId,
          group_type: groupType,
          deleted: 0,
          NOT: {
            itinerary_plan_hotel_details_ID: selectedDraftHotelDetailsId,
          },
        } as any,
        data: {
          deleted: 1,
          status: 0,
          updatedon: new Date(),
        } as any,
      });

 console.log('[CONFIRM_SELECTED_HOTEL_DRAFT_SYNCED]', {
        planId: dto.itinerary_plan_ID,
        routeId,
        provider: normalizedProvider,
        hotelId,
        hotelCode: hotelCodeForSave,
        hotelName: (booking as any).hotelName,
        roomType: (booking as any).roomType,
        mealPlan: (booking as any).mealPlan,
        checkInDate: (booking as any).checkInDate,
        checkOutDate: (booking as any).checkOutDate,
        bookingAmount,
        groupType,
        multiNightBooking: Boolean((booking as any).multiNightBooking),
        stayKey: (booking as any).stayKey,
        routeIds: (booking as any).routeIds,
      });
    }

    return {
      providerHotelBookings,
      selectedRouteIds,
      externalRouteIds,
      groupType,
      skippedExternalStayCount,
    };
  }

  async finalizeConfirmationFinancials(baseResult: any, dto: ConfirmQuotationDto, userId: number): Promise<void> {
    const plan = await this.prisma.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: baseResult.itinerary_plan_ID },
    });
    if (!plan?.itinerary_quote_ID) {
      throw new BadRequestException('Quote ID not found while finalizing confirmation financials');
    }

    const details = await this.itineraryDetails.getItineraryDetails(plan.itinerary_quote_ID);
    const cost = details.costBreakdown;
    const debitAmount = Number(cost?.netPayable || 0);
    const owner = requireOwner(plan.agent_id, dto.agent, userId, dto.itinerary_plan_ID);
    const walletInfo = await this.getAgentWalletBalance(owner);

    await this.prisma.$transaction(async (tx) => {
      await lockBookingOwner(tx, dto.itinerary_plan_ID, owner, plan.itinerary_quote_ID!, userId);
      const confirmed = await tx.dvi_confirmed_itinerary_plan_details.findFirst({
        where: { confirmed_itinerary_plan_ID: baseResult.confirmed_itinerary_plan_ID,
          itinerary_plan_ID: dto.itinerary_plan_ID, deleted: 0 },
        select: { agent_id: true },
      });
      requireOwner(owner, confirmed?.agent_id, userId, dto.itinerary_plan_ID);
      const existingDebit = await tx.dvi_cash_wallet.findFirst({
        where: {
          transaction_id: plan.itinerary_quote_ID,
          transaction_type: 2,
          deleted: 0,
        },
      });

      if (existingDebit) {
        requireOwner(owner, existingDebit.agent_id, userId, dto.itinerary_plan_ID);
      } else {
        const currentAgentWallet = await tx.dvi_agent.findUnique({
          where: { agent_ID: owner },
          select: {
            total_cash_wallet: true,
          },
        });
        const storedCashBalance = Number(currentAgentWallet?.total_cash_wallet ?? 0);
        const resolvedCashBalance = storedCashBalance > 0 ? storedCashBalance : Number(walletInfo.balance || 0);
        const nextCashBalance = resolvedCashBalance - Number(debitAmount || 0);

        if (nextCashBalance < 0) throw new BadRequestException('Insufficient wallet balance.');
        const claim = await tx.dvi_agent.updateMany({
          where: { agent_ID: owner, total_cash_wallet: new Prisma.Decimal(storedCashBalance) },
          data: {
            total_cash_wallet: new Prisma.Decimal(nextCashBalance),
          },
        });
        if (claim.count !== 1) throw new BadRequestException('Wallet balance changed. Refresh and retry.');

        await tx.dvi_cash_wallet.create({
          data: {
            agent_id: owner,
            transaction_date: new Date(),
            transaction_amount: debitAmount,
            transaction_type: 2,
            remarks: `Confirmed Itinerary: ${plan.itinerary_quote_ID}`,
            transaction_id: plan.itinerary_quote_ID,
            createdby: userId,
            createdon: new Date(),
            status: 1,
            deleted: 0,
          },
        });
      }

      if (dto.hotel_bookings?.some(isTboBatchBooking)) {
        await tx.dvi_confirmed_itinerary_plan_details.update({
          where: { confirmed_itinerary_plan_ID: baseResult.confirmed_itinerary_plan_ID },
          data: {
            total_hotel_charges: cost.totalHotelAmount || 0,
            itinerary_sub_total: (cost.totalHotelAmount || 0) + (cost.totalVehicleAmount || 0),
            itinerary_agent_margin_charges: cost.agentMargin || 0,
            itinerary_gross_total_amount: cost.totalAmount || 0,
            itinerary_total_margin_cost: cost.additionalMargin || 0,
            itinerary_total_net_payable_amount: debitAmount,
            itinerary_total_paid_amount: debitAmount,
          },
        });
      }

      const existingAccount = await tx.dvi_accounts_itinerary_details.findFirst({
        where: {
          itinerary_plan_ID: baseResult.itinerary_plan_ID,
          confirmed_itinerary_plan_ID: baseResult.confirmed_itinerary_plan_ID,
          deleted: 0,
        },
      });

      if (!existingAccount) {
        await tx.dvi_accounts_itinerary_details.create({
          data: {
            itinerary_plan_ID: baseResult.itinerary_plan_ID,
            agent_id: owner,
            staff_id: Number(plan.staff_id || 0),
            confirmed_itinerary_plan_ID: baseResult.confirmed_itinerary_plan_ID,
            itinerary_quote_ID: plan.itinerary_quote_ID,
            trip_start_date_and_time: plan.trip_start_date_and_time,
            trip_end_date_and_time: plan.trip_end_date_and_time,
            total_billed_amount: debitAmount,
            total_received_amount: debitAmount,
            total_receivable_amount: 0,
            total_payable_amount: Number(cost?.totalAmount || 0),
            total_payout_amount: 0,
            createdby: userId,
            createdon: new Date(),
            status: 1,
            deleted: 0,
          },
        });
      }
    });
  }

  async filterAlreadySuccessfulBookings(itineraryPlanId: number, bookings: any[]) {
    const alreadySuccessKeys = new Set<string>();
    const alreadyConfirmedResults: any[] = [];

    const requestedBatches = bookings.filter(isTboBatchBooking);
    const batchesByRoute = new Map<number, any[]>();
    for (const batch of requestedBatches) {
      const routeId = Number(batch.routeId);
      const existing = batchesByRoute.get(routeId) || [];
      existing.push(batch);
      batchesByRoute.set(routeId, existing);
    }
    const tboRows = await this.prisma.tbo_hotel_booking_confirmation.findMany({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        tbo_hotel_code: true,
        booking_code: true,
        number_of_rooms: true,
        tbo_booking_id: true,
        tbo_booking_reference_number: true,
      },
    });

    const confirmedBatchCodes = new Set<string>();
    const batchKey = (routeId: number, bookingCode: string) => JSON.stringify([routeId, bookingCode]);
    for (const row of tboRows) {
      const routeId = Number(row.itinerary_route_ID || 0);
      const batch = batchesByRoute.get(routeId)?.find((item) =>
        item.bookingCode === row.booking_code && item.hotelCode === row.tbo_hotel_code &&
        item.numberOfRooms === Number(row.number_of_rooms),
      );
      if (batchesByRoute.has(routeId)) {
        if (!batch) {
          throw new BadRequestException('An existing VSR booking conflicts with the selected batches. Reconcile it before retrying.');
        }
        const key = batchKey(routeId, batch.bookingCode);
        if (confirmedBatchCodes.has(key)) continue;
        confirmedBatchCodes.add(key);
      } else {
        alreadySuccessKeys.add(this.bookingKey('tbo', routeId));
      }
      alreadyConfirmedResults.push({
        provider: 'tbo',
        providerDisplayName: 'VSR',
        routeId,
        hotelCode: row.tbo_hotel_code,
        ...(batch ? { bookingCode: batch.bookingCode, batchIndex: batch.batchIndex, bookingId: row.tbo_booking_id } : {}),
        status: 'already_confirmed',
        success: true,
        bookingRef: row.tbo_booking_reference_number || null,
      });
    }

    const raRows = await this.prisma.resavenue_hotel_booking_confirmation.findMany({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        resavenue_hotel_code: true,
        resavenue_booking_reference: true,
      },
    });

    for (const row of raRows) {
      const key = this.bookingKey('resavenue', Number(row.itinerary_route_ID || 0));
      alreadySuccessKeys.add(key);
      alreadyConfirmedResults.push({
        provider: 'resavenue',
        routeId: Number(row.itinerary_route_ID || 0),
        hotelCode: row.resavenue_hotel_code,
        status: 'already_confirmed',
        success: true,
        bookingRef: row.resavenue_booking_reference || null,
      });
    }

    const hobseRows = await (this.prisma as any).hobse_hotel_booking_confirmation.findMany({
      where: {
        plan_id: itineraryPlanId,
        booking_status: 'confirmed',
      },
      select: {
        route_id: true,
        hotel_code: true,
        booking_id: true,
      },
    });

    for (const row of hobseRows) {
      const key = this.bookingKey('hobse', Number(row.route_id || 0));
      alreadySuccessKeys.add(key);
      alreadyConfirmedResults.push({
        provider: 'hobse',
        routeId: Number(row.route_id || 0),
        hotelCode: row.hotel_code,
        status: 'already_confirmed',
        success: true,
        bookingRef: row.booking_id || null,
      });
    }

 // Build a set that includes both provider::route and provider::route::bookingCode keys
    const successKeySet = new Set<string>(Array.from(alreadySuccessKeys));

 // AxisRooms
    const axisRows = await (this.prisma as any).axisrooms_hotel_booking_confirmation.findMany({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        booking_code: true,
        axisrooms_booking_reference: true,
      },
    });
    for (const row of axisRows) {
      const routeId = Number(row.itinerary_route_ID || 0);
      successKeySet.add(this.bookingKey('axisrooms', routeId));
      const code = String(row.booking_code || row.axisrooms_booking_reference || '').trim();
      if (code) successKeySet.add(`${String('axisrooms')}::${routeId}::${code}`);
      alreadyConfirmedResults.push({
        provider: 'axisrooms',
        routeId,
        hotelCode: String(row.axisrooms_booking_reference || ''),
        status: 'already_confirmed',
        success: true,
        bookingRef: String(row.booking_code || row.axisrooms_booking_reference || null),
      });
    }

    // An AxisRooms confirmation notification is sent at Hold time with payment
    // pending. Reuse that accepted notification if a caller reaches the
    // standard confirmation endpoint so it is not sent a second time. The
    // existing VSR booking path is intentionally untouched here.
    const providerHoldRows = await (this.prisma as any).dvi_hotel_block_request.findMany({
      where: {
        itinerary_plan_id: itineraryPlanId,
        confirmation_channel: 'AXISROOMS_HOLD',
        status: { in: ['BLOCKED', 'CONFIRMED'] },
      },
    });
    const holdSelectionIds = Array.from(new Set(providerHoldRows.flatMap((row: any) => {
      try {
        const ids = typeof row.selection_ids === 'string' ? JSON.parse(row.selection_ids) : row.selection_ids;
        return Array.isArray(ids) ? ids.map(Number).filter((id: number) => Number.isInteger(id) && id > 0) : [];
      } catch {
        return [];
      }
    })));
    const holdRouteRows = holdSelectionIds.length
      ? await (this.prisma as any).dvi_itinerary_plan_hotel_details.findMany({
          where: {
            itinerary_plan_id: itineraryPlanId,
            itinerary_plan_hotel_details_ID: { in: holdSelectionIds },
          },
          select: { itinerary_plan_hotel_details_ID: true, itinerary_route_id: true },
        })
      : [];
    const routeBySelectionId = new Map(holdRouteRows.map((row: any) => [
      Number(row.itinerary_plan_hotel_details_ID), Number(row.itinerary_route_id || 0),
    ]));
    const now = Date.now();
    for (const hold of providerHoldRows) {
      if (String(hold.status || '').toUpperCase() !== 'CONFIRMED'
        && (!hold.cutoff_at || new Date(hold.cutoff_at).getTime() <= now)) continue;
      const provider = 'axisrooms';
      const selectionIds = (() => {
        try {
          const ids = typeof hold.selection_ids === 'string' ? JSON.parse(hold.selection_ids) : hold.selection_ids;
          return Array.isArray(ids) ? ids.map(Number) : [];
        } catch {
          return [];
        }
      })();
      for (const selectionId of selectionIds) {
        const routeId = Number(routeBySelectionId.get(selectionId) || 0);
        if (!routeId) continue;
        const key = this.bookingKey(provider, routeId);
        if (successKeySet.has(key)) continue;
        successKeySet.add(key);
        alreadyConfirmedResults.push({
          provider,
          providerDisplayName: 'AxisRooms',
          routeId,
          hotelCode: hold.hotel_code,
          status: 'already_confirmed',
          success: true,
          bookingRef: hold.confirmation_reference || null,
        });
      }
    }

 // STAAH
    const staahRows = await (this.prisma as any).staah_hotel_booking_confirmation.findMany({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        booking_code: true,
        staah_booking_reference: true,
      },
    });
    for (const row of staahRows) {
      const routeId = Number(row.itinerary_route_ID || 0);
      successKeySet.add(this.bookingKey('staah', routeId));
      const code = String(row.booking_code || row.staah_booking_reference || '').trim();
      if (code) successKeySet.add(`${String('staah')}::${routeId}::${code}`);
      alreadyConfirmedResults.push({
        provider: 'staah',
        routeId,
        hotelCode: String(row.staah_booking_reference || ''),
        status: 'already_confirmed',
        success: true,
        bookingRef: String(row.booking_code || row.staah_booking_reference || null),
      });
    }

    const pendingBookings = bookings.filter((hotel) => {
      const provider = String(hotel.__provider || '').trim().toLowerCase();
      const routeId = Number(hotel.routeId || 0);
      const bookingCode = String(hotel.bookingCode || hotel.booking_code || '').trim();
      if (isTboBatchBooking(hotel)) return !confirmedBatchCodes.has(batchKey(routeId, bookingCode));
      const key = this.bookingKey(provider, routeId);
      const keyWithCode = bookingCode ? `${provider}::${routeId}::${bookingCode}` : null;
      if (keyWithCode && successKeySet.has(keyWithCode)) return false;
      return !successKeySet.has(key);
    });

    return { pendingBookings, alreadyConfirmedResults };
  }

}
