import {
  BadRequestException, Body, ConflictException, Controller, ForbiddenException,
  Get, Header, NotFoundException, Param, ParseIntPipe, Post, Put, Query, Req, ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma, dvi_itinerary_offline_hotel_booking } from '@prisma/client';
import { Request } from 'express';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PrismaService } from '../../prisma.service';
import { Public } from '../../auth/public.decorator';
import { getRoleId, isLegacyTravelExpertUser, SystemRole } from '../auth/constants/system-role.constants';
import {
  OfflineHotelBookingDetailsDto, OfflineVoucherStayDto, PreviewOfflineVoucherDto,
  ReadOfflineHotelContactsDto, RespondToOfflineVoucherDto, SaveOfflineHotelBookingDto, SendOfflineVouchersDto,
} from './dto/offline-hotel-booking.dto';
import { ItineraryAccessService, ItineraryViewer } from './services/itinerary-access.service';
import { loadOfflineHotelAddresses, loadOfflineHotelContacts } from './services/offline-hotel-contacts';
import { HotelBlockEmailService } from './services/hotel-block-email.service';
import { HotelBlockingService } from './services/hotel-blocking.service';
import { getAssignedTravelExpert, loadOfflineHotelVoucherContext } from './services/offline-hotel-voucher-context';
import { renderOfflineHotelVoucher } from './templates/offline-hotel-voucher.template';
// DVI SCRUM-466 cancellation notes and voucher PDF
import { offlineVoucherLocalTestRecipient } from './services/offline-voucher-pdf';
// DVI SCRUM-466 daily offline hotel voucher
import { loadOfflineVoucherMealPlans } from './utils/offline-hotel-voucher-daily.util';
import { readOfflineHotelVoucherScope } from './utils/offline-hotel-voucher-link';
import { supplierVoucherLink } from './services/supplier-voucher-links';

type BookingRequest = Request & { user?: ItineraryViewer & { userId?: number | string } };

const stayKey = ({ routeId, hotelKey, checkIn, checkOut }: Pick<OfflineVoucherStayDto, 'routeId' | 'hotelKey' | 'checkIn' | 'checkOut'>) =>
  JSON.stringify([routeId, hotelKey, checkIn, checkOut]);

const bookingScope = (planId: number, groupType: number, stay: Pick<OfflineVoucherStayDto, 'routeId' | 'hotelKey' | 'checkIn' | 'checkOut'>) => ({
  itinerary_plan_id: planId,
  group_type: groupType,
  route_id: stay.routeId,
  hotel_key: stay.hotelKey,
  check_in: new Date(stay.checkIn),
  check_out: new Date(stay.checkOut),
});

function assertRoomNightsWithinStay(
  stay: Pick<OfflineVoucherStayDto, 'checkIn' | 'checkOut'>,
  details: OfflineHotelBookingDetailsDto,
) {
  if (details.rooms.some(room => room.nightDate &&
    (room.nightDate < stay.checkIn || room.nightDate >= stay.checkOut))) {
    throw new BadRequestException('Each room night must be within the hotel stay dates.');
  }
}

// DVI Hotel Stays policy-free V1 — validate any supplied policy; empty policy is allowed.
function validCancellationPolicy(details: Pick<OfflineHotelBookingDetailsDto, 'status' | 'cancellationPolicies'>): boolean {
  if (details.status !== 'cancelled') return true;
  return Array.isArray(details.cancellationPolicies) && details.cancellationPolicies.every(policy => {
    if (!policy || typeof policy.beforeDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(policy.beforeDate)) return false;
    const day = new Date(policy.beforeDate + 'T00:00:00Z');
    return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === policy.beforeDate &&
      Number.isFinite(policy.percentage) && policy.percentage >= 0 && policy.percentage <= 100 &&
      Math.abs(policy.percentage * 100 - Math.round(policy.percentage * 100)) < 1e-7;
  });
}

async function assertManualCancellationAllowed(prisma: PrismaService, scope: ReturnType<typeof bookingScope>) {
  const match = /^(?:tbo|vsr):(.+)$/i.exec(scope.hotel_key.trim());
  if (!match) return;
  const code = match[1].trim();
  const active = await prisma.tbo_hotel_booking_confirmation.findFirst({
    where: {
      itinerary_plan_ID: scope.itinerary_plan_id,
      status: 1,
      deleted: 0,
      ...(/^\d+$/.test(code) ? { tbo_hotel_code: code } : {}),
      OR: [
        { check_in_date: { lt: scope.check_out }, check_out_date: { gt: scope.check_in } },
        {
          itinerary_route_ID: scope.route_id,
          OR: [{ check_in_date: null }, { check_out_date: null }],
        },
      ],
    },
    select: { tbo_hotel_booking_confirmation_ID: true },
  });
  if (active) {
    throw new ConflictException('This VSR booking is still active. Use Cancel Hotel Voucher to request cancellation from VSR.');
  }
}

function bookingResponse(row: dvi_itinerary_offline_hotel_booking) {
  return {
    routeId: row.route_id,
    hotelKey: row.hotel_key,
    checkIn: row.check_in.toISOString().slice(0, 10),
    checkOut: row.check_out.toISOString().slice(0, 10),
    details: row.details,
    version: row.version,
  };
}

type VoucherDeliveryResult = {
  key: string;
  status: 'sent' | 'demo' | 'partial' | 'failed' | 'skipped';
  message?: string;
};

@ApiTags('Offline hotel bookings')
@ApiBearerAuth()
@Controller('itineraries/:planId/offline-hotel-bookings/:groupType')
export class OfflineHotelBookingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: ItineraryAccessService,
    private readonly email: HotelBlockEmailService,
    private readonly hotelBlocking: HotelBlockingService,
  ) {}

  @Get()
  async list(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Req() request: BookingRequest,
  ) {
    this.assertScope(request, planId, groupType);
    await this.access.assertCanViewPlan(planId, request.user);
    const rows = await this.prisma.dvi_itinerary_offline_hotel_booking.findMany({
      where: { itinerary_plan_id: planId, group_type: groupType },
    });
    return rows.map(bookingResponse);
  }

  @Get('confirmed-stays')
  async confirmedStays(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Req() request: BookingRequest,
  ) {
    this.assertValidScope(planId, groupType);
    await this.access.assertCanViewPlan(planId, request.user);
    const rows = await this.prisma.dvi_itinerary_offline_hotel_booking.findMany({
      where: { itinerary_plan_id: planId, group_type: groupType, details: { path: '$.status', equals: 'confirmed' } },
      select: { route_id: true, hotel_key: true, check_in: true, check_out: true },
    });
    return rows.map((row) => ({
      routeId: row.route_id,
      hotelKey: row.hotel_key,
      checkIn: row.check_in.toISOString().slice(0, 10),
      checkOut: row.check_out.toISOString().slice(0, 10),
    }));
  }

  @Post('contacts')
  async contacts(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Body() body: ReadOfflineHotelContactsDto,
    @Query('includeConfirmedBy') includeConfirmedBy: string | undefined,
    @Req() request: BookingRequest,
  ) {
    this.assertScope(request, planId, groupType);
    await this.access.assertCanViewPlan(planId, request.user);
    if (includeConfirmedBy !== 'true') {
      return loadOfflineHotelContacts(this.prisma, body.hotelKeys);
    }

    const [contacts, expert] = await Promise.all([
      loadOfflineHotelContacts(this.prisma, body.hotelKeys),
      getAssignedTravelExpert(this.prisma, planId),
    ]);
    return { contacts, confirmedBy: expert?.staff_name?.trim() ?? '' };
  }

  @Post('voucher-preview')
  async previewVoucher(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Body() body: PreviewOfflineVoucherDto,
    @Req() request: BookingRequest,
  ) {
    this.assertScope(request, planId, groupType);
    await this.access.assertCanViewPlan(planId, request.user);
    assertRoomNightsWithinStay(body.stay, body.details);
    const [voucher, addresses, mealPlans] = await Promise.all([
      loadOfflineHotelVoucherContext(this.prisma, this.hotelBlocking, planId),
      loadOfflineHotelAddresses(this.prisma, [body.stay.hotelKey]),
      body.details.rooms.length ? loadOfflineVoucherMealPlans(this.prisma, planId, groupType, body.stay) : undefined,
    ]);
    const { subject, html } = renderOfflineHotelVoucher(voucher, body.stay, body.details, {
      brandedPreview: true,
      hotelAddress: addresses.get(body.stay.hotelKey),
      mealPlans,
    });
    return { subject, html };
  }

  @Post('voucher-emails')
  async sendVouchers(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Body() body: SendOfflineVouchersDto,
    @Req() request: BookingRequest,
  ) {
    this.assertScope(request, planId, groupType);
    await this.access.assertCanEditPlan(planId, request.user);
    const localTestRecipient = offlineVoucherLocalTestRecipient();
    if (!this.email.isDispatchEnabled() && !localTestRecipient) {
      throw new ServiceUnavailableException('Hotel email delivery is disabled.');
    }

    const stays = [...new Map(body.stays.map((stay) => [stayKey(stay), stay])).values()];
    const routeIds = [...new Set(stays.map((stay) => stay.routeId))];
    const [voucher, bookings, routes, addresses] = await Promise.all([
      loadOfflineHotelVoucherContext(this.prisma, this.hotelBlocking, planId),
      this.prisma.dvi_itinerary_offline_hotel_booking.findMany({
        where: { itinerary_plan_id: planId, group_type: groupType, route_id: { in: routeIds } },
      }),
      this.prisma.dvi_itinerary_route_details.findMany({
        where: { itinerary_plan_ID: planId, itinerary_route_ID: { in: routeIds }, deleted: 0 },
        select: { itinerary_route_ID: true, itinerary_route_date: true },
      }),
      loadOfflineHotelAddresses(this.prisma, stays.map((stay) => stay.hotelKey)),
    ]);
    const assignedExpertEmail = voucher.travelExpert.email;
    const bookedByKey = new Map(bookings.map((row) => {
      const booking = bookingResponse(row);
      return [stayKey(booking), booking] as const;
    }));
    const dateByRoute = new Map(routes.map((route) => [route.itinerary_route_ID, route.itinerary_route_date?.toISOString().slice(0, 10)]));
    const results: VoucherDeliveryResult[] = [];

    for (const stay of stays) {
      const key = stayKey(stay);
      const booking = bookedByKey.get(key);
      const routeDate = dateByRoute.get(stay.routeId);
      if (!booking || !routeDate || routeDate < stay.checkIn || routeDate >= stay.checkOut) {
        results.push({ key, status: 'skipped', message: 'A current saved booking is required.' });
        continue;
      }
      if (stay.version !== booking.version) {
        results.push({ key, status: 'skipped', message: 'Booking details changed. Reopen Offline Booking before sending.' });
        continue;
      }
      const details = plainToInstance(OfflineHotelBookingDetailsDto, booking.details);
      if (!details || validateSync(details, { forbidUnknownValues: true }).length) {
        results.push({ key, status: 'skipped', message: 'Review and save the booking details before sending.' });
        continue;
      }
      if (!validCancellationPolicy(details)) {
        results.push({ key, status: 'skipped', message: 'Stored cancellation policy is invalid. Contact support before sending this hotel voucher.' });
        continue;
      }
      // DVI SCRUM-466 selected primary recipient and preview notes
      const savedRecipients = [...new Map(details.emails.map((email) => [email.trim().toLowerCase(), email.trim()])).values()].filter(Boolean);
      const selectedEmail = stay.recipientEmail?.trim();
      const explicitRecipients = stay.recipientEmails ?? (selectedEmail ? [selectedEmail] : undefined);
      const selectedKeys = new Set(explicitRecipients?.map(email => email.trim().toLowerCase()));
      const selectedRecipients = savedRecipients.filter(email => selectedKeys.has(email.toLowerCase()));
      if (explicitRecipients && (!selectedKeys.size || selectedRecipients.length !== selectedKeys.size)) {
        results.push({ key, status: 'skipped', message: 'Selected email is not saved for this hotel. Reopen Offline Booking.' });
        continue;
      }
      const recipients = explicitRecipients ? selectedRecipients : savedRecipients;
      if (!recipients.length) {
        results.push({ key, status: 'skipped', message: 'No hotel email is saved for this stay.' });
        continue;
      }
      try {
        const confirmationUrl = details.status === 'cancelled' || localTestRecipient ? undefined : supplierVoucherLink({
          kind: 'offline-hotel', planId, groupType, routeId: stay.routeId, hotelKey: stay.hotelKey,
          checkIn: stay.checkIn, checkOut: stay.checkOut, version: booking.version, hotelName: stay.hotelName,
        });
        const mealPlans = details.rooms.length ? await loadOfflineVoucherMealPlans(this.prisma, planId, groupType, stay) : undefined;
        const renderOptions = { mealPlans, confirmationUrl, hotelAddress: addresses.get(stay.hotelKey) };
        const message = renderOfflineHotelVoucher(voucher, stay, details, renderOptions);
        const branded = renderOfflineHotelVoucher(voucher, stay, details, { ...renderOptions, brandedPreview: true });
        const outcome = await this.email.dispatchOfflineVoucher(
          recipients,
          { ...message, voucherPdf: { html: branded.html, filename: 'Hotel-Voucher-' + voucher.quote.replace(/[^a-zA-Z0-9_-]/g, '_') + '.pdf', logoUrl: voucher.logoUrl } },
          assignedExpertEmail,
          Boolean(explicitRecipients || confirmationUrl),
          explicitRecipients ? undefined : assignedExpertEmail,
          'intended-recipients',
        );
        results.push({ key, status: outcome.partial ? 'partial' : outcome.demo ? 'demo' : 'sent' });
      } catch (error) {
        this.email.logFailure(error, 'offline voucher for ' + voucher.quote);
        // DVI SCRUM-466 bounded voucher delivery: expose only safe, stage-specific errors, not SMTP secrets.
        const failure = error instanceof Error ? error.message : '';
        const message = failure.startsWith('Voucher PDF could not be generated.') || failure.startsWith('SMTP delivery failed or timed out.')
          ? failure : 'Email delivery failed. Check backend logs and the recipient inbox before retrying.';
        results.push({ key, status: 'failed', message });
      }
    }
    return { results };
  }

  @Put()
  async save(
    @Param('planId', ParseIntPipe) planId: number,
    @Param('groupType', ParseIntPipe) groupType: number,
    @Body() booking: SaveOfflineHotelBookingDto,
    @Req() request: BookingRequest,
  ) {
    this.assertScope(request, planId, groupType);
    await this.access.assertCanEditPlan(planId, request.user);
    const { routeId, hotelKey, checkIn, checkOut, version, details } = booking;
    assertRoomNightsWithinStay(booking, details);
    const route = await this.prisma.dvi_itinerary_route_details.findFirst({
      where: {
        itinerary_plan_ID: planId,
        itinerary_route_ID: routeId,
        deleted: 0,
        itinerary_route_date: { gte: new Date(checkIn), lt: new Date(checkOut) },
      },
      select: { itinerary_route_ID: true },
    });
    if (!route || !hotelKey.trim()) {
      throw new BadRequestException('The hotel stay dates must include a current itinerary route.');
    }

    const confirmedBy = details.confirmedBy.trim();
    const phone = details.phone.trim();
    const scope = bookingScope(planId, groupType, booking);
    if (details.status === 'cancelled') await assertManualCancellationAllowed(this.prisma, scope);
    if (!validCancellationPolicy(details)) throw new BadRequestException('Invalid cancellation policy data.');
    const bookings = this.prisma.dvi_itinerary_offline_hotel_booking;
    if (details.status === 'confirmed' && (!confirmedBy || !details.emails.length || !phone)) {
      const previous = version > 0 && details.emails.length
        ? await bookings.findUnique({
            where: { itinerary_plan_id_group_type_route_id_hotel_key_check_in_check_out: scope },
            select: { details: true, version: true },
          })
        : null;
      if (previous && previous.version !== version) {
        throw new ConflictException('This stay was updated. Reopen Offline Booking to load the latest details.');
      }
      const savedDetails = plainToInstance(OfflineHotelBookingDetailsDto, previous?.details);
      if (savedDetails?.status !== 'confirmed' || (!confirmedBy && savedDetails.confirmedBy?.trim())
        || (!phone && savedDetails.phone?.trim())) {
        throw new BadRequestException('Enter the confirmer, email address and phone for a confirmed stay.');
      }
    }
    const rooms = details.rooms.map((room) => ({ ...room, category: room.category.trim() }));
    if (rooms.some((room) => !room.category)) {
      throw new BadRequestException('Enter a category for each room.');
    }

    const { hotelResponse, ...bookingDetails } = details;
    const data = {
      details: {
        ...bookingDetails,
        ...(hotelResponse ? { hotelResponse: { ...hotelResponse } } : {}),
        confirmedBy,
        phone,
        rooms,
        cancellationPolicies: details.cancellationPolicies.map((policy) => ({ ...policy })),
      },
      updated_by: Number(request.user?.userId || 0),
      version: version + 1,
    };
    try {
      const row = version === 0
        ? await bookings.create({ data: { ...scope, ...data } })
        : await bookings.update({
            where: {
              itinerary_plan_id_group_type_route_id_hotel_key_check_in_check_out: scope,
              version,
            },
            data,
          });
      return bookingResponse(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2025'].includes(error.code)) {
        throw new ConflictException('This stay was updated. Reopen Offline Booking to load the latest details.');
      }
      throw error;
    }
  }

  private assertScope(request: BookingRequest, planId: number, groupType: number) {
    const role = getRoleId(request.user);
    if (role !== SystemRole.ADMIN && role !== SystemRole.TRAVEL_EXPERT && !isLegacyTravelExpertUser(request.user)) {
      throw new ForbiddenException('Offline booking is available to Travel Experts and Super Admins.');
    }
    this.assertValidScope(planId, groupType);
  }

  private assertValidScope(planId: number, groupType: number) {
    if (![planId, groupType].every((id) => Number.isInteger(id) && id > 0 && id <= 2_147_483_647)) {
      throw new BadRequestException('Select a valid itinerary and hotel group.');
    }
  }
}

@ApiTags('Public hotel voucher confirmation')
@Controller('public/hotel-voucher-confirmation')
export class HotelVoucherConfirmationController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get(':token')
  @Header('Cache-Control', 'private, no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async get(@Param('token') token: string) {
    const { scope, booking, quote } = await this.load(token);
    return {
      quote,
      hotelName: scope.stay.hotelName,
      checkIn: scope.stay.checkIn,
      checkOut: scope.stay.checkOut,
      status: booking.status,
    };
  }

  @Public()
  @Post(':token/respond')
  @Header('Cache-Control', 'private, no-store')
  async respond(@Param('token') token: string, @Body() body: RespondToOfflineVoucherDto) {
    const { key, scope, booking } = await this.load(token);
    if (body.status === 'cancelled') await assertManualCancellationAllowed(this.prisma, key);
    const reservationNumber = body.reservationNumber.trim();
    if (body.status === 'confirmed' && !reservationNumber) {
      throw new BadRequestException('Enter the reservation number when confirming the stay.');
    }
    const hotelResponse = {
      ...body,
      reservationNumber,
      verifiedBy: body.verifiedBy.trim(),
      phone: body.phone.trim(),
      remarks: body.remarks.trim(),
      submittedAt: new Date().toISOString(),
    };
    const saved = await this.prisma.dvi_itinerary_offline_hotel_booking.updateMany({
      where: { ...key, version: scope.version },
      data: {
        details: { ...booking, status: body.status, hotelResponse } as Prisma.InputJsonObject,
        version: { increment: 1 },
      },
    });
    if (saved.count !== 1) throw new ConflictException('This voucher changed. Ask DVi for an updated link.');
    return { status: body.status };
  }

  private async load(token: string) {
    const unavailable = () => new NotFoundException('This voucher link is unavailable. Please reply to the voucher email.');
    const scope = readOfflineHotelVoucherScope(token);
    if (!scope) throw unavailable();
    const key = bookingScope(scope.planId, scope.groupType, scope.stay);
    const [row, plan, route] = await Promise.all([
      this.prisma.dvi_itinerary_offline_hotel_booking.findUnique({
        where: { itinerary_plan_id_group_type_route_id_hotel_key_check_in_check_out: key },
      }),
      this.prisma.dvi_itinerary_plan_details.findUnique({
        where: { itinerary_plan_ID: scope.planId, deleted: 0 },
        select: {
          itinerary_quote_ID: true,
          quote_revision: { select: { superseded_at: true, status: true } },
        },
      }),
      this.prisma.dvi_itinerary_route_details.findFirst({
        where: { itinerary_plan_ID: scope.planId, itinerary_route_ID: scope.stay.routeId, deleted: 0,
          itinerary_route_date: { gte: key.check_in, lt: key.check_out } },
        select: { itinerary_route_ID: true },
      }),
    ]);
    const booking = row?.details as (Prisma.InputJsonObject & { status: OfflineHotelBookingDetailsDto['status'] }) | undefined;
    if (!plan || !route || row?.version !== scope.version || !booking || booking.status === 'cancelled'
      || (plan.quote_revision && (plan.quote_revision.status !== 'READY' || plan.quote_revision.superseded_at))) {
      throw unavailable();
    }
    return { key, scope, booking, quote: plan.itinerary_quote_ID };
  }
}
