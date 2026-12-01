import { BadRequestException } from '@nestjs/common';
import { isEmail } from 'class-validator';
import type { PrismaService } from '../../../prisma.service';
import type { OfflineHotelBookingDetailsDto } from '../dto/offline-hotel-booking.dto';
import type { HotelBlockingService } from './hotel-blocking.service';
import { supplierVoucherPublicOrigin } from './supplier-voucher-links';

export async function getAssignedTravelExpert(prisma: PrismaService, planId: number) {
  const plan = await prisma.dvi_itinerary_plan_details.findUnique({
    where: { itinerary_plan_ID: planId, deleted: 0 },
    select: { agent_id: true },
  });
  if (!plan?.agent_id) return null;

  const agent = await prisma.dvi_agent.findUnique({
    where: { agent_ID: plan.agent_id, deleted: 0 },
    select: { travel_expert_id: true },
  });
  if (!agent?.travel_expert_id) return null;

  return prisma.dvi_staff_details.findFirst({
    where: { staff_id: agent.travel_expert_id, deleted: 0 },
    select: { staff_name: true, staff_email: true, staff_mobile: true },
  });
}

// DVI SCRUM-466 hotel contact and voucher occupancy: count the itinerary passengers once, not once per room/night.
type VoucherPassengerCounts = {
  total_adult?: number | null;
  total_children?: number | null;
  total_infants?: number | null;
  total_child_with_bed?: number | null;
  total_child_without_bed?: number | null;
};
const occupancySelect = {
  total_adult: true, total_children: true, total_infants: true,
  total_child_with_bed: true, total_child_without_bed: true,
} as const;

export function formatOfflineVoucherOccupancy(counts?: VoucherPassengerCounts | null): string | undefined {
  if (!counts) return undefined;
  const entries: Array<[number | null | undefined, string, string]> = [
    [counts.total_adult, 'Adult', 'Adults'],
    [counts.total_children, 'Child', 'Children'],
    [counts.total_infants, 'Infant', 'Infants'],
    [counts.total_child_with_bed, 'Child with bed', 'Children with bed'],
    [counts.total_child_without_bed, 'Child without bed', 'Children without bed'],
  ];
  return entries.filter(([count]) => typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
    .map(([count, singular, plural]) => count + ' ' + (count === 1 ? singular : plural)).join(' · ') || undefined;
}

export async function loadOfflineHotelVoucherContext(
  prisma: PrismaService,
  hotelBlocking: Pick<HotelBlockingService, 'getLeadGuest'>,
  planId: number,
  validatedReference?: string,
) {
  const [plan, settings, confirmedPlan, expert] = await Promise.all([
    validatedReference ? undefined : prisma.dvi_itinerary_plan_details.findUnique({
      where: { itinerary_plan_ID: planId, deleted: 0 },
      select: { itinerary_quote_ID: true, ...occupancySelect },
    }),
    prisma.dvi_global_settings.findFirst({
      where: { status: 1, deleted: 0 },
      orderBy: { global_settings_ID: 'asc' },
      select: { site_title: true, company_logo: true },
    }),
    prisma.dvi_confirmed_itinerary_plan_details.findFirst({
      where: { itinerary_plan_ID: planId, deleted: 0 },
      orderBy: { confirmed_itinerary_plan_ID: 'desc' },
      select: { confirmed_itinerary_plan_ID: true, itinerary_quote_ID: true, ...occupancySelect },
    }),
    getAssignedTravelExpert(prisma, planId),
  ]);
  if (!plan && !validatedReference) throw new BadRequestException('The itinerary is no longer available.');
  const { name, salutation } = await hotelBlocking.getLeadGuest(planId, confirmedPlan?.confirmed_itinerary_plan_ID ?? null);
  const logo = settings?.company_logo?.trim();
  const logoPath = logo && /^[\w-][\w. -]*\.(png|jpe?g|gif|webp)$/i.test(logo)
    ? '/uploads/logo/' + encodeURIComponent(logo)
    : '/assets/img/DVi-Logo1-2048x1860.png';
  const origin = supplierVoucherPublicOrigin();
  const expertEmail = expert?.staff_email?.trim();
  return {
    quote: confirmedPlan?.itinerary_quote_ID?.trim() || plan?.itinerary_quote_ID?.trim() || validatedReference || String(planId),
    siteTitle: settings?.site_title?.trim() || 'DVi Travel',
    customerName: name,
    occupancy: formatOfflineVoucherOccupancy(confirmedPlan) ?? formatOfflineVoucherOccupancy(plan),
    customerSalutation: salutation,
    logoUrl: origin ? origin + logoPath : undefined,
    travelExpert: {
      name: expert?.staff_name?.trim(),
      phone: expert?.staff_mobile?.trim(),
      email: expertEmail && isEmail(expertEmail) ? expertEmail : undefined,
    },
  };
}

export type OfflineHotelVoucherContext = Omit<Awaited<ReturnType<typeof loadOfflineHotelVoucherContext>>, 'occupancy'> & { occupancy?: string };

export function offlineHotelVoucherPresentation(
  { siteTitle, logoUrl, travelExpert, customerName, customerSalutation }: OfflineHotelVoucherContext,
  details: OfflineHotelBookingDetailsDto,
  hotelAddress?: string,
) {
  const confirmedBy = details.confirmedBy?.trim();
  return {
    siteTitle,
    logoUrl,
    travelExpert,
    hotelAddress,
    guestName: customerName && (customerSalutation ? `${customerSalutation}. ${customerName}` : customerName),
    greeting: confirmedBy ? `Dear Mr/Ms ${confirmedBy}` : 'Dear Reservations Team,',
    welcome: 'Greetings from DVi Holidays!',
    introduction: details.status === 'pending'
      ? 'Thank you for your support. Please review the stay details below and confirm the reservation.'
      : 'Thank you for your support. Please review the stay details below.',
  };
}
