import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { isEmail } from 'class-validator';
import nodemailer, { SendMailOptions, Transporter } from 'nodemailer';
import { withGlobalSettingsCc } from '../../../common/utils/default-email-cc.util';
import PDFDocument from 'pdfkit';
import { PrismaService } from '../../../prisma.service';
import { ItineraryPdfService } from '../itinerary-pdf.service';
import {
  isProviderHotelVoucher, linkedVoucherEmail, supplierVoucherLink, voucherEmailAddresses, voucherRecipientHash,
} from './supplier-voucher-links';
import { prepareVoucherEmail } from './voucher-email-delivery';

type VoucherInformation = {
  label: string;
  previewPath: string;
  opsEmails: string[];
};

type DailyMomentVisitDetail = {
  serialNo: number;
  name: string;
  time: string;
  status: number;
  statusText: string;
  reason: string;
};
type NotificationKind = 'booking confirmation' | 'Daily Moment';

@Injectable()
export class ItineraryBookingConfirmationEmailNotifierService {
  private readonly logger = new Logger(
    ItineraryBookingConfirmationEmailNotifierService.name,
  );

  private transporter: Transporter | null = null;
  private bookingRelayTransporter: Transporter | null = null;
  private warnedDisabled = false;
  private warnedMissingConfig = false;

constructor(
  private readonly prisma: PrismaService,
  private readonly moduleRef: ModuleRef,
) {}

  private isEnabled(kind: NotificationKind): boolean {
    const dailyMomentOverride = kind === 'Daily Moment' ? process.env.DAILY_MOMENT_MAIL_ENABLED : undefined;
    const value = String(
      dailyMomentOverride ?? process.env.BOOKING_CONFIRMATION_MAIL_ENABLED ??
        process.env.VEHICLE_VOUCHER_MAIL_ENABLED ??
        'false',
    )
      .trim()
      .toLowerCase();

    return (
      value === 'true' ||
      value === '1' ||
      value === 'yes'
    );
  }

  private async sendDailyMomentMail(transporter: Transporter, options: SendMailOptions) {
    const testInbox = process.env.BOOKING_CONFIRMATION_MAIL_TEST_RECIPIENT?.trim();
    if (testInbox) {
      if (!isEmail(testInbox)) throw new Error('Booking confirmation test inbox must be a single email address.');
      return transporter.sendMail({
        ...options,
        to: testInbox,
        cc: undefined,
        bcc: undefined,
        envelope: undefined,
        replyTo: undefined,
      });
    }
    return transporter.sendMail(await withGlobalSettingsCc(this.prisma, options));
  }

  private parseEmails(
    value?: string | null,
  ): string[] {
    return String(value || '')
      .split(/[;,]/)
      .map((email) =>
        email.trim().toLowerCase(),
      )
      .filter(Boolean);
  }

  private uniqueEmails(
    emails: string[],
  ): string[] {
    return Array.from(
      new Set(
        emails
          .map((email) =>
            email.trim().toLowerCase(),
          )
          .filter(Boolean),
      ),
    );
  }

  private escapeHtml(
    value: unknown,
  ): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  private formatDate(
  value?: Date | string | null,
): string {
  if (!value) {
    return '--';
  }

  const date =
    value instanceof Date
      ? value
      : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return '--';
  }

  return date.toLocaleDateString(
    'en-IN',
    {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    },
  );
}

/**
 * Resolve recipient emails only from successfully confirmed
 * live-supplier hotel rows.
 *
 * No hotel/vendor email is hardcoded.
 *
 * Confirmed hotel:
 *   dvi_confirmed_itinerary_plan_hotel_details.hotel_id
 *
 * Hotel master:
 *   dvi_hotel.hotel_email
 */
private async resolveSupplierHotelVouchers(itineraryPlanId: number) {
  const rows = await this.prisma.dvi_confirmed_itinerary_plan_hotel_details.findMany({
    where: {
      itinerary_plan_id: itineraryPlanId, status: 1, deleted: 0, hotel_cancellation_status: 0,
    },
    select: { hotel_id: true, confirmed_itinerary_plan_hotel_details_ID: true, hotel_provider: true },
  });
  const staysByHotel = new Map<number, number[]>();
  for (const row of rows) {
    if (!row.hotel_id || !isProviderHotelVoucher(row.hotel_provider)) continue;
    const ids = staysByHotel.get(row.hotel_id) ?? [];
    ids.push(row.confirmed_itinerary_plan_hotel_details_ID);
    staysByHotel.set(row.hotel_id, ids);
  }
  if (!staysByHotel.size) return [];
  const hotels = await this.prisma.dvi_hotel.findMany({
    where: { hotel_id: { in: [...staysByHotel.keys()] } },
    select: { hotel_id: true, hotel_name: true, hotel_email: true },
  });
  return hotels.flatMap((hotel) => voucherEmailAddresses(hotel.hotel_email).map((email) => ({
    email, hotelId: hotel.hotel_id, name: hotel.hotel_name || 'Hotel',
    stayIds: staysByHotel.get(hotel.hotel_id)!.sort((a, b) => a - b),
  })));
}

  private smtpSetting(suffix: string, useBookingRelay: boolean): string {
    const shared = process.env[`SMTP_${suffix}`];
    if (useBookingRelay) return shared ?? '';
    return process.env[`BOOKING_CONFIRMATION_MAIL_${suffix}`] ||
      process.env[`VEHICLE_VOUCHER_MAIL_${suffix}`] || shared || '';
  }

  private getTransporter(kind: NotificationKind): Transporter | null {
    if (!this.isEnabled(kind)) {
      if (!this.warnedDisabled) {
        this.logger.warn(
          `Email is disabled for ${kind}.`,
        );

        this.warnedDisabled = true;
      }

      return null;
    }

    const relayPort = kind === 'booking confirmation' ? process.env.BOOKING_CONFIRMATION_MAIL_RELAY_PORT?.trim() : undefined;
    const useBookingRelay = Boolean(relayPort);
    const existing = useBookingRelay ? this.bookingRelayTransporter : this.transporter;
    if (existing) return existing;

    const host = this.smtpSetting('HOST', useBookingRelay).trim();
    const port = Number(relayPort || this.smtpSetting('PORT', useBookingRelay) || 587);
    const user = this.smtpSetting('USER', useBookingRelay).trim();
    const pass = this.smtpSetting('PASS', useBookingRelay).trim();

    if (!host) {
      if (!this.warnedMissingConfig) {
        this.logger.warn(
          'Booking confirmation SMTP host is not configured.',
        );

        this.warnedMissingConfig = true;
      }

      return null;
    }

    if (relayPort && (
      !/^\d+$/.test(relayPort) || port < 1 || port > 65535 || !user || !pass || !this.smtpSetting('FROM', true).trim()
    )) {
      this.logger.warn('Booking confirmation SMTP relay requires a valid port, shared SMTP credentials, and a sender.');
      return null;
    }

    const connection = useBookingRelay
      ? { host: '127.0.0.1', port, secure: false, requireTLS: true, tls: { servername: host } }
      : { host, port, secure: this.smtpSetting('SECURE', false).trim().toLowerCase() === 'true' };
    const transporter = nodemailer.createTransport({ ...connection, auth: user && pass ? { user, pass } : undefined });
    if (useBookingRelay) this.bookingRelayTransporter = transporter;
    else this.transporter = transporter;
    return transporter;
  }

  private resolveVoucherInformation(
    itineraryPreference: number,
    itineraryPlanId: number,
    settings: {
      default_hotel_voucher_email_id?:
        | string
        | null;
      default_vehicle_voucher_email_id?:
        | string
        | null;
    } | null,
  ): VoucherInformation | null {
    // 1 = Hotel Only
    if (itineraryPreference === 1) {
      return {
        label: 'Hotel Voucher',
        previewPath:
          `/pdf-preview/hotel-voucher/${itineraryPlanId}`,
        opsEmails: this.parseEmails(
          settings
            ?.default_hotel_voucher_email_id,
        ),
      };
    }

    // 2 = Transportation Only
    if (itineraryPreference === 2) {
      return {
        label: 'Transport Voucher',
        previewPath:
          `/pdf-preview/travel-voucher/${itineraryPlanId}`,
        opsEmails: this.parseEmails(
          settings
            ?.default_vehicle_voucher_email_id,
        ),
      };
    }

    // 3 = Transportation + Hotel
    if (itineraryPreference === 3) {
      return {
        label:
          'Hotel and Transport Detailed Voucher',
        previewPath:
          `/pdf-preview/voucher/${itineraryPlanId}`,
        opsEmails: this.uniqueEmails([
          ...this.parseEmails(
            settings
              ?.default_hotel_voucher_email_id,
          ),
          ...this.parseEmails(
            settings
              ?.default_vehicle_voucher_email_id,
          ),
        ]),
      };
    }

    return null;
  }

  private async createDailyMomentPdfBuffer(params: {
  quotationNumber: string;
  dayNumber: number;
  routeDate: string;
  fromLocation: string;
  toLocation: string;
  visitDetails: DailyMomentVisitDetail[];
}): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 40,
    });

    const chunks: Buffer[] = [];

    doc.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk));
    });

    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });

    doc.on('error', reject);

    const {
      quotationNumber,
      dayNumber,
      routeDate,
      fromLocation,
      toLocation,
      visitDetails,
    } = params;

    doc
      .fontSize(20)
      .font('Helvetica-Bold')
      .text('DVI Holidays - Trip Update', {
        align: 'center',
      });

    doc.moveDown(1);

    doc
      .fontSize(11)
      .font('Helvetica-Bold')
      .text(`Quotation Number: ${quotationNumber}`);

    doc
      .font('Helvetica')
      .text(`Day: Day ${dayNumber}`)
      .text(`Date: ${routeDate}`)
      .text(`Route: ${fromLocation} to ${toLocation}`);

    doc.moveDown(1.2);

    doc
      .fontSize(14)
      .font('Helvetica-Bold')
      .text('Visit Details');

    doc.moveDown(0.5);

    if (visitDetails.length === 0) {
      doc
        .fontSize(10)
        .font('Helvetica')
        .text('No visit details available.');
    } else {
      visitDetails.forEach((visit) => {
        doc
          .fontSize(11)
          .font('Helvetica-Bold')
          .text(`${visit.serialNo}. ${visit.name}`);

        doc
          .fontSize(10)
          .font('Helvetica')
          .text(`Time: ${visit.time}`)
          .text(`Status: ${visit.statusText}`);

        if (visit.status === 2) {
          doc.text(
            `Reason: ${visit.reason || '--'}`,
          );
        }

        doc.moveDown(0.7);
      });
    }

    doc.moveDown(1);

    doc
      .fontSize(9)
      .font('Helvetica')
      .text(
        'This PDF was generated automatically when the Daily Moment trip was completed.',
        {
          align: 'center',
        },
      );

    doc.end();
  });
}

async sendDailyMomentTripCompletedNotification(
  itineraryPlanId: number,
  itineraryRouteId: number,
): Promise<void> {
  try {
    if (
      !Number.isInteger(itineraryPlanId) ||
      itineraryPlanId <= 0 ||
      !Number.isInteger(itineraryRouteId) ||
      itineraryRouteId <= 0
    ) {
      this.logger.warn(
        `Invalid Daily Moment trip completion IDs. Plan: ${itineraryPlanId}, Route: ${itineraryRouteId}`,
      );

      return;
    }

    const transporter = this.getTransporter('Daily Moment');

    if (!transporter) {
      return;
    }

const [confirmedPlan, originalPlan, route, settings] =
  await Promise.all([
    this.prisma.dvi_confirmed_itinerary_plan_details.findFirst({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_plan_ID: true,
        itinerary_quote_ID: true,
        agent_id: true,
        staff_id: true,
        arrival_location: true,
        departure_location: true,
      },
    }),

    this.prisma.dvi_itinerary_plan_details.findFirst({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        status: 1,
        deleted: 0,
      },
      select: {
        createdby: true,
      },
    }),

    this.prisma.dvi_confirmed_itinerary_route_details.findFirst({
      where: {
        itinerary_plan_ID: itineraryPlanId,
        itinerary_route_ID: itineraryRouteId,
        status: 1,
        deleted: 0,
      },
      select: {
        itinerary_route_ID: true,
        itinerary_route_date: true,
        no_of_days: true,
        location_name: true,
        next_visiting_location: true,
        driver_trip_completed: true,
      },
    }),

    this.prisma.dvi_global_settings.findFirst({
      where: {
        status: 1,
        deleted: 0,
      },
      select: {
        site_title: true,
        company_name: true,
        company_email_id: true,
        cc_email_id: true,
      },
    }),
  ]);

    if (!confirmedPlan || !route) {
      this.logger.warn(
        `Daily Moment trip completion email data not found. Plan: ${itineraryPlanId}, Route: ${itineraryRouteId}`,
      );

      return;
    }

    if (route.driver_trip_completed !== 1) {
      return;
    }
/*
 * Senior requirement:
 *
 * 1. Travel Agent who booked the itinerary
 *    -> confirmedPlan.agent_id
 *
 * 2. Travel Expert who created the itinerary
 *    -> originalPlan.createdby
 *    -> dvi_users.userID
 *    -> roleID = 3
 *
 * sales@dvi.co.in remains an additional
 * operational recipient.
 */
    const [agent, travelExpert, hotspotRows] =
      await Promise.all([
        Number(confirmedPlan.agent_id || 0) > 0
          ? this.prisma.dvi_agent.findFirst({
              where: {
                agent_ID: Number(confirmedPlan.agent_id),
                status: 1,
                deleted: 0,
              },
              select: {
                agent_email_id: true,
                travel_expert_id: true,
              },
            })
          : Promise.resolve(null),

      Number(originalPlan?.createdby || 0) > 0
  ? this.prisma.dvi_users.findFirst({
      where: {
        userID: BigInt(
          Number(originalPlan?.createdby || 0),
        ),
        roleID: 3,
        status: 1,
        deleted: 0,
      },
      select: {
        useremail: true,
      },
    })
  : Promise.resolve(null),

        this.prisma.dvi_confirmed_itinerary_route_hotspot_details.findMany({
          where: {
            itinerary_plan_ID: itineraryPlanId,
            itinerary_route_ID: itineraryRouteId,
            item_type: {
              in: [4, 6, 7],
            },
            status: 1,
            deleted: 0,
          },
          orderBy: {
            hotspot_order: 'asc',
          },
          select: {
            hotspot_ID: true,
            hotspot_order: true,
            item_type: true,
            hotspot_start_time: true,
            hotspot_end_time: true,
            driver_hotspot_status: true,
            driver_not_visited_description: true,
          },
        }),
      ]);

    /*
 * Daily Moment recipients:
 * - Travel Agent who booked the itinerary
 * - Travel Expert who created the itinerary
 * - sales@dvi.co.in operational copy
 */
    const agentEmails =
      this.parseEmails(
        agent?.agent_email_id,
      );

   let travelExpertEmails =
      this.parseEmails(
        travelExpert?.useremail,
      );

    if (
      travelExpertEmails.length === 0
    ) {
      const fallbackTravelExpertId =
        Number(
          confirmedPlan.staff_id ||
            agent?.travel_expert_id ||
            0,
        );

      if (
        fallbackTravelExpertId > 0
      ) {
        const fallbackTravelExpert =
          await this.prisma
            .dvi_staff_details
            .findFirst({
              where: {
                staff_id:
                  fallbackTravelExpertId,

                status: 1,
                deleted: 0,
              },

              select: {
                staff_email: true,
              },
            });

        travelExpertEmails =
          this.parseEmails(
            fallbackTravelExpert
              ?.staff_email,
          );
      }
    }

 const recipientEmails =
  this.uniqueEmails([
    ...agentEmails,
    ...travelExpertEmails,
    'sales@dvi.co.in',
  ]);

    if (recipientEmails.length === 0) {
      this.logger.warn(
        `No Agent or Travel Expert email found for Daily Moment. Plan: ${itineraryPlanId}`,
      );

      return;
    }

    /*
     * Same duplicate handling as Daily Moment day view.
     */
    const visitRows =
      hotspotRows.filter(
        (row, index, rows) =>
          rows.findIndex(
            (candidate) =>
              candidate.hotspot_ID === row.hotspot_ID &&
              candidate.item_type === row.item_type,
          ) === index,
      );

    const hotspotIds =
      Array.from(
        new Set(
          visitRows
            .map((row) =>
              Number(row.hotspot_ID || 0),
            )
            .filter((id) => id > 0),
        ),
      );

    const hotspotMasters =
      hotspotIds.length > 0
        ? await this.prisma.dvi_hotspot_place.findMany({
            where: {
              hotspot_ID: {
                in: hotspotIds,
              },
              status: 1,
              deleted: 0,
            },
            select: {
              hotspot_ID: true,
              hotspot_name: true,
            },
          })
        : [];

    const hotspotNameById =
      new Map<number, string>();

  hotspotMasters.forEach((hotspot) => {
  hotspotNameById.set(
    hotspot.hotspot_ID,
    String(
      hotspot.hotspot_name || '',
    ).trim(),
  );
});

    const formatVisitTime = (
      value?: Date | null,
    ): string => {
      if (!value) {
        return '--';
      }

      const date = new Date(value);

      if (Number.isNaN(date.getTime())) {
        return '--';
      }

      let hours = date.getHours();

      const minutes =
        date.getMinutes();

      const amPm =
        hours >= 12
          ? 'PM'
          : 'AM';

      hours = hours % 12;

      if (hours === 0) {
        hours = 12;
      }

      return `${String(hours).padStart(
        2,
        '0',
      )}:${String(minutes).padStart(
        2,
        '0',
      )} ${amPm}`;
    };

const visitDetails: DailyMomentVisitDetail[] =
  visitRows.map((row, index) => {
    const status =
      Number(
        row.driver_hotspot_status || 0,
      );

    const statusText =
      status === 1
        ? 'Visited'
        : status === 2
          ? 'Not Visited'
          : 'Pending';

    const reason =
      status === 2
        ? String(
            row.driver_not_visited_description ||
              '--',
          ).trim() || '--'
        : '--';

    const fallbackDestination =
      [6, 7].includes(Number(row.item_type))
        ? String(
            route.next_visiting_location || '',
          ).trim()
        : '';

    const masterVisitName =
  String(
    hotspotNameById.get(
      Number(row.hotspot_ID),
    ) || '',
  ).trim();

const resolvedVisitName =
  masterVisitName ||
  fallbackDestination ||
  'N/A';

    return {
      serialNo: index + 1,

      name: resolvedVisitName,

      time:
        `${formatVisitTime(
          row.hotspot_start_time,
        )} - ${formatVisitTime(
          row.hotspot_end_time,
        )}`,

      status,

      statusText,

      reason,
    };
  });
    const frontendBaseUrl =
      String(
        process.env.FRONTEND_URL ||
          process.env.DVI_FRONTEND_URL ||
          'https://dvi.travel',
      ).replace(/\/+$/, '');

    const dailyMomentUrl =
      `${frontendBaseUrl}/daily-moment/public/${itineraryPlanId}`;

    const quotationNumber =
      String(
        confirmedPlan.itinerary_quote_ID ||
          itineraryPlanId,
      ).trim();

    const dayNumber =
      Number(route.no_of_days || 0);

    const routeDate =
      this.formatDate(
        route.itinerary_route_date,
      );

    const fromLocation =
      String(
        route.location_name || '--',
      ).trim();

    const toLocation =
      String(
        route.next_visiting_location || '--',
      ).trim();

    const companyName =
      String(
        settings?.company_name ||
          settings?.site_title ||
          'DVI Travel',
      ).trim() || 'DVI Travel';


    /*
     * DAILY MOMENT DAY EVIDENCE + FINAL TRIP SUMMARY
     */

    const [
      currentKmRow,
      currentDayImages,
      tripRoutes,
    ] =
      await Promise.all([
        this.prisma
          .dvi_confirmed_itinerary_plan_vendor_vehicle_details
          .findFirst({
            where: {
              itinerary_plan_id:
                itineraryPlanId,

              itinerary_route_id:
                itineraryRouteId,

              status: 1,
              deleted: 0,
            },

            select: {
              driver_opening_km: true,
              driver_closing_km: true,
              opening_speedmeter_image:
                true,
              closing_speedmeter_image:
                true,
            },
          }),

        this.prisma
          .dvi_confirmed_driver_uploadimage
          .findMany({
            where: {
              itinerary_plan_ID:
                itineraryPlanId,

              itinerary_route_ID:
                itineraryRouteId,

              status: 1,
              deleted: 0,
            },

            select: {
              driver_upload_image:
                true,
            },
          }),

        this.prisma
          .dvi_confirmed_itinerary_route_details
          .findMany({
            where: {
              itinerary_plan_ID:
                itineraryPlanId,

              status: 1,
              deleted: 0,
            },

            orderBy: [
              {
                no_of_days: 'asc',
              },
              {
                itinerary_route_ID:
                  'asc',
              },
            ],

            select: {
              itinerary_route_ID:
                true,

              no_of_days: true,

              itinerary_route_date:
                true,

              location_name:
                true,

              next_visiting_location:
                true,

              driver_trip_completed:
                true,
            },
          }),
      ]);

    const tripRouteIds =
      tripRoutes
        .map(
          (tripRoute) =>
            Number(
              tripRoute
                .itinerary_route_ID ||
                0,
            ),
        )
        .filter(
          (routeId) =>
            routeId > 0,
        );

    const tripKmRows =
      tripRouteIds.length > 0
        ? await this.prisma
            .dvi_confirmed_itinerary_plan_vendor_vehicle_details
            .findMany({
              where: {
                itinerary_plan_id:
                  itineraryPlanId,

                itinerary_route_id: {
                  in: tripRouteIds,
                },

                status: 1,
                deleted: 0,
              },

              select: {
                itinerary_route_id:
                  true,

                driver_opening_km:
                  true,

                driver_closing_km:
                  true,

                opening_speedmeter_image:
                  true,

                closing_speedmeter_image:
                  true,
              },
            })
        : [];

    const tripKmByRoute =
      new Map<
        number,
        (typeof tripKmRows)[number]
      >();

    for (
      const kmRow of tripKmRows
    ) {
      const routeId =
        Number(
          kmRow.itinerary_route_id ||
            0,
        );

      if (
        routeId > 0 &&
        !tripKmByRoute.has(
          routeId,
        )
      ) {
        tripKmByRoute.set(
          routeId,
          kmRow,
        );
      }
    }

    const finalTripRoute =
      tripRoutes.length > 0
        ? tripRoutes[
            tripRoutes.length - 1
          ]
        : null;

    const isFinalTripDay =
      Number(
        finalTripRoute
          ?.itinerary_route_ID ||
          0,
      ) ===
      Number(
        itineraryRouteId,
      );

    const currentImageNames =
      currentDayImages
        .map(
          (imageRow) =>
            String(
              imageRow
                .driver_upload_image ||
                '',
            ).trim(),
        )
        .filter(Boolean);

    const hasDriverPhoto =
      currentImageNames.some(
        (name) =>
          name.startsWith(
            'attendance-daily-',
          ),
      );

    const hasCarPhoto =
      currentImageNames.some(
        (name) =>
          name.startsWith(
            'attendance-car-',
          ),
      );

    const hasFinalDriverPhoto =
      currentImageNames.some(
        (name) =>
          name.startsWith(
            'attendance-final-',
          ),
      );

    const sightseeingPhotoCount =
      currentImageNames.filter(
        (name) =>
          name.startsWith(
            'hotspot-',
          ),
      ).length;

    const openingKm =
      String(
        currentKmRow
          ?.driver_opening_km ||
          '--',
      ).trim() || '--';

    const closingKm =
      String(
        currentKmRow
          ?.driver_closing_km ||
          '--',
      ).trim() || '--';

    const openingKmPhotoUploaded =
      Boolean(
        currentKmRow
          ?.opening_speedmeter_image,
      );

    const closingKmPhotoUploaded =
      Boolean(
        currentKmRow
          ?.closing_speedmeter_image,
      );

    const evidenceYesNo =
      (value: boolean) =>
        value
          ? 'Uploaded'
          : 'Not Uploaded';

    const dayEvidenceText =
      [
        `Opening KM: ${openingKm}`,
        `Closing KM: ${closingKm}`,
        `Driver Photo: ${evidenceYesNo(
          hasDriverPhoto,
        )}`,
        `Car Photo: ${evidenceYesNo(
          hasCarPhoto,
        )}`,
        `Opening KM Photo: ${evidenceYesNo(
          openingKmPhotoUploaded,
        )}`,
        `Closing KM Photo: ${evidenceYesNo(
          closingKmPhotoUploaded,
        )}`,
        `Sightseeing Photos: ${sightseeingPhotoCount}`,
        ...(isFinalTripDay
          ? [
              `Final Driver Photo: ${evidenceYesNo(
                hasFinalDriverPhoto,
              )}`,
            ]
          : []),
      ].join('\n');

    const dayEvidenceHtml =
      `
        <div
          style="
            margin:0 0 22px;
            padding:16px;
            border:1px solid #d7eadf;
            border-radius:10px;
            background:#f1fbf5;
          "
        >
          <div
            style="
              margin-bottom:10px;
              font-size:16px;
              font-weight:700;
              color:#177245;
            "
          >
            Day ${this.escapeHtml(
              dayNumber,
            )} Driver Evidence
          </div>

          <table
            cellpadding="0"
            cellspacing="0"
            style="
              width:100%;
              border-collapse:collapse;
              font-size:14px;
            "
          >
            <tr>
              <td style="padding:5px 0;"><b>Opening KM</b></td>
              <td style="padding:5px 0;">${this.escapeHtml(openingKm)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Closing KM</b></td>
              <td style="padding:5px 0;">${this.escapeHtml(closingKm)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Driver Photo</b></td>
              <td style="padding:5px 0;">${evidenceYesNo(hasDriverPhoto)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Car Photo</b></td>
              <td style="padding:5px 0;">${evidenceYesNo(hasCarPhoto)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Opening KM Photo</b></td>
              <td style="padding:5px 0;">${evidenceYesNo(openingKmPhotoUploaded)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Closing KM Photo</b></td>
              <td style="padding:5px 0;">${evidenceYesNo(closingKmPhotoUploaded)}</td>
            </tr>
            <tr>
              <td style="padding:5px 0;"><b>Sightseeing Photos</b></td>
              <td style="padding:5px 0;">${sightseeingPhotoCount}</td>
            </tr>

            ${
              isFinalTripDay
                ? `
                  <tr>
                    <td style="padding:5px 0;"><b>Final Driver Photo</b></td>
                    <td style="padding:5px 0;">${evidenceYesNo(hasFinalDriverPhoto)}</td>
                  </tr>
                `
                : ''
            }
          </table>
        </div>
      `;

    const tripSummaryRows =
      tripRoutes.map(
        (tripRoute) => {
          const routeId =
            Number(
              tripRoute
                .itinerary_route_ID ||
                0,
            );

          const routeKm =
            tripKmByRoute.get(
              routeId,
            );

          const routeOpeningKm =
            String(
              routeKm
                ?.driver_opening_km ||
                '--',
            ).trim() || '--';

          const routeClosingKm =
            String(
              routeKm
                ?.driver_closing_km ||
                '--',
            ).trim() || '--';

          const completed =
            Number(
              tripRoute
                .driver_trip_completed ||
                0,
            ) === 1;

          return {
            day:
              Number(
                tripRoute.no_of_days ||
                  0,
              ),

            date:
              this.formatDate(
                tripRoute
                  .itinerary_route_date,
              ),

            from:
              String(
                tripRoute
                  .location_name ||
                  '--',
              ).trim(),

            to:
              String(
                tripRoute
                  .next_visiting_location ||
                  '--',
              ).trim(),

            openingKm:
              routeOpeningKm,

            closingKm:
              routeClosingKm,

            completed,
          };
        },
      );

    const tripSummaryText =
      tripSummaryRows
        .map(
          (tripDay) =>
            `Day ${tripDay.day}: ${tripDay.date} | ${tripDay.from} -> ${tripDay.to} | Opening KM: ${tripDay.openingKm} | Closing KM: ${tripDay.closingKm} | ${tripDay.completed ? 'Completed' : 'Pending'}`,
        )
        .join('\n');

    const tripSummaryHtml =
      isFinalTripDay
        ? `
          <div
            style="
              margin:0 0 22px;
            "
          >
            <h3
              style="
                margin:0 0 10px;
                color:#4a4260;
              "
            >
              Final Trip Summary
            </h3>

            <table
              cellpadding="0"
              cellspacing="0"
              style="
                width:100%;
                border-collapse:collapse;
                font-size:13px;
              "
            >
              <thead>
                <tr style="background:#f4ecff;">
                  <th style="padding:8px;border:1px solid #eadcfb;">Day</th>
                  <th style="padding:8px;border:1px solid #eadcfb;">Date</th>
                  <th style="padding:8px;border:1px solid #eadcfb;">Route</th>
                  <th style="padding:8px;border:1px solid #eadcfb;">Opening KM</th>
                  <th style="padding:8px;border:1px solid #eadcfb;">Closing KM</th>
                  <th style="padding:8px;border:1px solid #eadcfb;">Status</th>
                </tr>
              </thead>

              <tbody>
                ${tripSummaryRows
                  .map(
                    (tripDay) => `
                      <tr>
                        <td style="padding:8px;border:1px solid #eadcfb;text-align:center;">
                          ${this.escapeHtml(tripDay.day)}
                        </td>
                        <td style="padding:8px;border:1px solid #eadcfb;">
                          ${this.escapeHtml(tripDay.date)}
                        </td>
                        <td style="padding:8px;border:1px solid #eadcfb;">
                          ${this.escapeHtml(tripDay.from)}
                          &rarr;
                          ${this.escapeHtml(tripDay.to)}
                        </td>
                        <td style="padding:8px;border:1px solid #eadcfb;text-align:center;">
                          ${this.escapeHtml(tripDay.openingKm)}
                        </td>
                        <td style="padding:8px;border:1px solid #eadcfb;text-align:center;">
                          ${this.escapeHtml(tripDay.closingKm)}
                        </td>
                        <td style="padding:8px;border:1px solid #eadcfb;text-align:center;font-weight:600;color:${tripDay.completed ? '#198754' : '#dc3545'};">
                          ${tripDay.completed ? 'Completed' : 'Pending'}
                        </td>
                      </tr>
                    `,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `
        : '';

    /* FINAL TRIP SUMMARY */

    const subject =
      isFinalTripDay
        ? `DVI Holidays - Trip Completed - #${quotationNumber}`
        : `DVI Holidays - Day ${dayNumber} Completed - #${quotationNumber}`;

    const visitText =
      visitDetails
        .map((visit) => {
          const reasonText =
            visit.status === 2
              ? ` | Reason: ${visit.reason}`
              : '';

          return (
            `${visit.serialNo}. ${visit.name} | ` +
            `${visit.time} | ` +
            `${visit.statusText}${reasonText}`
          );
        })
        .join('\n');

    let text = [
      'Trip Update!',
      '',
      `Day ${dayNumber} of Itinerary #${quotationNumber} has been successfully completed.`,
      '',
      'Visit Details:',
      visitText || 'No visit details available.',
      '',
      `View Your Trip: ${dailyMomentUrl}`,
    ].join('\n');

    text +=
      '\n\nDriver Evidence:\n' +
      dayEvidenceText;

    if (isFinalTripDay) {
      text +=
        '\n\nFINAL TRIP SUMMARY:\n' +
        (tripSummaryText ||
          'No trip day details available.');
    }

    const visitDetailsHtml =
      visitDetails.length > 0
        ? visitDetails
            .map((visit) => {
              const statusColor =
                visit.status === 1
                  ? '#198754'
                  : visit.status === 2
                    ? '#dc3545'
                    : '#6c757d';

              const statusIcon =
                visit.status === 1
                  ? '&#10003;'
                  : visit.status === 2
                    ? '&#10005;'
                    : '';

              return `
                <tr>
                  <td
                    style="
                      padding:10px;
                      border:1px solid #eadcfb;
                      text-align:center;
                    "
                  >
                    ${this.escapeHtml(
                      visit.serialNo,
                    )}
                  </td>

                  <td
                    style="
                      padding:10px;
                      border:1px solid #eadcfb;
                    "
                  >
                    ${this.escapeHtml(
                      visit.name,
                    )}
                  </td>

                  <td
                    style="
                      padding:10px;
                      border:1px solid #eadcfb;
                    "
                  >
                    ${this.escapeHtml(
                      visit.time,
                    )}
                  </td>

                  <td
                    style="
                      padding:10px;
                      border:1px solid #eadcfb;
                      font-weight:600;
                      color:${statusColor};
                      white-space:nowrap;
                    "
                  >
                    ${statusIcon}
                    ${this.escapeHtml(
                      visit.statusText,
                    )}
                  </td>

                  <td
                    style="
                      padding:10px;
                      border:1px solid #eadcfb;
                    "
                  >
                    ${this.escapeHtml(
                      visit.reason,
                    )}
                  </td>
                </tr>
              `;
            })
            .join('')
        : `
            <tr>
              <td
                colspan="5"
                style="
                  padding:12px;
                  border:1px solid #eadcfb;
                  text-align:center;
                  color:#777777;
                "
              >
                No visit details available.
              </td>
            </tr>
          `;

    const html = `
      <div
        style="
          font-family:Arial,sans-serif;
          max-width:760px;
          margin:0 auto;
          color:#342d42;
        "
      >
        <div
          style="
            padding:24px;
            border:1px solid #eadcfb;
            border-radius:14px;
            background:#ffffff;
          "
        >
          <h2
            style="
              margin:0 0 18px;
              color:#4a4260;
            "
          >
            ${
              isFinalTripDay
                ? 'Trip Completed'
                : `Day ${dayNumber} Completed`
            }
          </h2>

          ${dayEvidenceHtml}

          ${tripSummaryHtml}

          <table
            cellpadding="0"
            cellspacing="0"
            style="
              width:100%;
              border-collapse:collapse;
              margin-bottom:22px;
            "
          >
            <tr>
              <th
                align="left"
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                  background:#faf7ff;
                "
              >
                Quotation Number
              </th>

              <td
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                "
              >
                ${this.escapeHtml(
                  quotationNumber,
                )}
              </td>
            </tr>

            <tr>
              <th
                align="left"
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                  background:#faf7ff;
                "
              >
                Day
              </th>

              <td
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                "
              >
                Day ${this.escapeHtml(
                  dayNumber,
                )}
              </td>
            </tr>

            <tr>
              <th
                align="left"
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                  background:#faf7ff;
                "
              >
                Date
              </th>

              <td
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                "
              >
                ${this.escapeHtml(
                  routeDate,
                )}
              </td>
            </tr>

            <tr>
              <th
                align="left"
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                  background:#faf7ff;
                "
              >
                Route
              </th>

              <td
                style="
                  padding:9px;
                  border:1px solid #eadcfb;
                "
              >
                ${this.escapeHtml(
                  fromLocation,
                )}
                to
                ${this.escapeHtml(
                  toLocation,
                )}
              </td>
            </tr>
          </table>

          <h3
            style="
              margin:0 0 12px;
              color:#4a4260;
            "
          >
            Visit Details
          </h3>

          <table
            cellpadding="0"
            cellspacing="0"
            style="
              width:100%;
              border-collapse:collapse;
              margin-bottom:22px;
            "
          >
            <thead>
              <tr
                style="
                  background:#faf7ff;
                "
              >
                <th
                  style="
                    padding:10px;
                    border:1px solid #eadcfb;
                  "
                >
                  #
                </th>

                <th
                  align="left"
                  style="
                    padding:10px;
                    border:1px solid #eadcfb;
                  "
                >
                  Visit
                </th>

                <th
                  align="left"
                  style="
                    padding:10px;
                    border:1px solid #eadcfb;
                  "
                >
                  Time
                </th>

                <th
                  align="left"
                  style="
                    padding:10px;
                    border:1px solid #eadcfb;
                  "
                >
                  Status
                </th>

                <th
                  align="left"
                  style="
                    padding:10px;
                    border:1px solid #eadcfb;
                  "
                >
                  Reason
                </th>
              </tr>
            </thead>

            <tbody>
              ${visitDetailsHtml}
            </tbody>
          </table>

          <a
            href="${this.escapeHtml(
              dailyMomentUrl,
            )}"
            style="
              display:inline-block;
              padding:12px 20px;
              border-radius:7px;
              background:#28a745;
              color:#ffffff;
              text-decoration:none;
              font-weight:600;
            "
          >
            View Your Trip
          </a>
        </div>
      </div>
    `;

    const smtpUser =
      String(
        process.env.BOOKING_CONFIRMATION_MAIL_USER ||
          process.env.VEHICLE_VOUCHER_MAIL_USER ||
          process.env.SMTP_USER ||
          '',
      ).trim();

    const fromAddress =
      String(
        process.env.BOOKING_CONFIRMATION_MAIL_FROM ||
          process.env.VEHICLE_VOUCHER_MAIL_FROM ||
          process.env.SMTP_FROM ||
          smtpUser ||
          settings?.company_email_id ||
          '',
      ).trim();

    if (!fromAddress) {
      this.logger.warn(
        'Daily Moment sender email is not configured.',
      );

      return;
    }

    const fromName =
      String(
        process.env.SMTP_FROM_NAME ||
          companyName,
      ).trim();
const dailyMomentPdfFilename =
  `Daily-Moment-${quotationNumber}-Day-${dayNumber}.pdf`;

let dailyMomentAttachments:
  | Array<{
      filename: string;
      content: Buffer;
      contentType: string;
    }>
  | undefined;

try {
  const dailyMomentPdf =
    await this.createDailyMomentPdfBuffer({
      quotationNumber,
      dayNumber,
      routeDate,
      fromLocation,
      toLocation,
      visitDetails,
    });

  dailyMomentAttachments = [
    {
      filename: dailyMomentPdfFilename,
      content: dailyMomentPdf,
      contentType: 'application/pdf',
    },
  ];

  this.logger.log(
    `Daily Moment PDF generated: ${dailyMomentPdfFilename}`,
  );
} catch (pdfError: any) {
  /*
   * PDF generation must not block the already-working
   * detailed HTML Trip Completed email.
   */
  this.logger.error(
    `Daily Moment PDF generation failed for plan ${itineraryPlanId}, route ${itineraryRouteId}: ${
      pdfError?.message || pdfError
    }`,
  );
}

const info = await this.sendDailyMomentMail(transporter, {
  from: {
    name: fromName,
    address: fromAddress,
  },

  to: recipientEmails,

  subject,
  text,
  html,

  attachments: dailyMomentAttachments,
});

this.logger.log(
  `Daily Moment recipients: ${recipientEmails.join(', ')}`,
);

this.logger.log(
  `Daily Moment accepted: ${
    info.accepted?.join(', ') || 'none'
  }`,
);

this.logger.log(
  `Daily Moment rejected: ${
    info.rejected?.join(', ') || 'none'
  }`,
);

this.logger.log(
  `Daily Moment Message ID: ${info.messageId || 'none'}`,
);

this.logger.log(
  `Daily Moment SMTP response: ${info.response || 'none'}`,
);

this.logger.log(
  `Daily Moment Trip Completed email sent. Plan: ${itineraryPlanId}, Route: ${itineraryRouteId}, Day: ${dayNumber}`,
);
  } catch (error: any) {
    /*
     * Email failure must never undo
     * driver_trip_completed = 1.
     */
    this.logger.error(
      `Daily Moment Trip Completed email failed for plan ${itineraryPlanId}, route ${itineraryRouteId}: ${
        error?.message || error
      }`,
    );
  }
}

async sendBookingConfirmationNotifications(
  itineraryPlanId: number,
): Promise<void> {
    try {
      if (
        !Number.isInteger(itineraryPlanId) ||
        itineraryPlanId <= 0
      ) {
        this.logger.warn(
          `Invalid itinerary plan ID: ${itineraryPlanId}`,
        );

        return;
      }

      const transporter =
        this.getTransporter('booking confirmation');

      if (!transporter) {
        return;
      }

      const confirmedPlan =
        await this.prisma
          .dvi_confirmed_itinerary_plan_details
          .findFirst({
            where: {
              itinerary_plan_ID:
                itineraryPlanId,
              status: 1,
              deleted: 0,
            },
            orderBy: {
              confirmed_itinerary_plan_ID:
                'desc',
            },
            select: {
              itinerary_plan_ID: true,
              itinerary_quote_ID: true,
              itinerary_preference: true,
              agent_id: true,
              arrival_location: true,
              departure_location: true,
              trip_start_date_and_time: true,
              trip_end_date_and_time: true,
              no_of_days: true,
              no_of_nights: true,
            },
          });

      if (!confirmedPlan) {
        this.logger.warn(
          `Active confirmed itinerary was not found for plan ${itineraryPlanId}`,
        );

        return;
      }

      const [agent, settings] =
        await Promise.all([
          this.prisma.dvi_agent.findFirst({
            where: {
              agent_ID: Number(
                confirmedPlan.agent_id || 0,
              ),
              deleted: 0,
            },
            select: {
              agent_name: true,
              agent_lastname: true,
              agent_email_id: true,
              travel_expert_id: true,
            },
          }),

          this.prisma
            .dvi_global_settings
            .findFirst({
              where: {
                status: 1,
                deleted: 0,
              },
              select: {
                site_title: true,
                company_name: true,
                company_email_id: true,
                cc_email_id: true,
                default_hotel_voucher_email_id:
                  true,
                default_vehicle_voucher_email_id:
                  true,
              },
            }),
        ]);

      const itineraryPreference = Number(
        confirmedPlan
          .itinerary_preference || 0,
      );

      const voucher =
        this.resolveVoucherInformation(
          itineraryPreference,
          itineraryPlanId,
          settings,
        );

if (!voucher) {
  this.logger.warn(
    `Unsupported itinerary preference ${itineraryPreference}. Plan: ${itineraryPlanId}`,
  );

  return;
}

/*
 * Supplier hotel recipient comes only from
 * successfully confirmed hotel rows.
 *
 * Hotel Only = 1
 * Transportation + Hotel = 3
 */
const supplierVouchers =
  [1, 3].includes(itineraryPreference)
    ? await this.resolveSupplierHotelVouchers(itineraryPlanId)
    : [];

/*
 * Travel Expert recipient comes from
 * dvi_staff_details.staff_email via
 * dvi_agent.travel_expert_id.
 */
      const travelExpertId = Number(
        agent?.travel_expert_id || 0,
      );

      let travelExpertEmails: string[] = [];

      if (travelExpertId > 0) {
        const travelExpert =
          await this.prisma.dvi_staff_details
            .findFirst({
              where: {
                staff_id: travelExpertId,
                deleted: 0,
              },
              select: {
                staff_email: true,
              },
            });

        travelExpertEmails =
          this.parseEmails(
            travelExpert?.staff_email,
          );
      }

      /*
       * Travel Expert recipient comes from
       * dvi_staff_details.staff_email via
       * dvi_agent.travel_expert_id.
       */
      const travelExpertId = Number(
        agent?.travel_expert_id || 0,
      );

      let travelExpertEmails: string[] = [];

      if (travelExpertId > 0) {
        const travelExpert =
          await this.prisma.dvi_staff_details
            .findFirst({
              where: {
                staff_id: travelExpertId,
                deleted: 0,
              },
              select: {
                staff_email: true,
              },
            });

        travelExpertEmails =
          this.parseEmails(
            travelExpert?.staff_email,
          );
      }

      /*
       * Agent recipient comes from
       * dvi_agent.agent_email_id.
       */
      const agentEmails =
        this.parseEmails(
          agent?.agent_email_id,
        );

      /*
       * Admin:
       * - Environment setting
       * - Global Settings CC address
       */
      const adminEmails =
        this.uniqueEmails([
          ...this.parseEmails(
            process.env
              .BOOKING_CONFIRMATION_ADMIN_EMAILS ||
              'admin@dvi.co.in',
          ),
          ...this.parseEmails(
            settings?.cc_email_id,
          ),
        ]);

      /*
       * OPS:
       * - Relevant voucher email from
       *   Global Settings
       * - Optional environment override
       */
      const opsEmails =
        this.uniqueEmails([
          ...voucher.opsEmails,
          ...this.parseEmails(
            process.env
              .BOOKING_CONFIRMATION_OPS_EMAILS,
          ),
        ]);

      const internalEmails =
        this.uniqueEmails([
          ...adminEmails,
          ...opsEmails,
          ...travelExpertEmails,
        ]);

const toEmails = agentEmails.length > 0 ? agentEmails : internalEmails;
const ccEmails = agentEmails.length > 0 ? internalEmails.filter((email) => !agentEmails.includes(email)) : [];

if (toEmails.length === 0 && supplierVouchers.length === 0) {
  this.logger.warn('No booking confirmation recipients for itinerary ' + itineraryPlanId);
  return;
}
      const frontendBaseUrl = String(
        process.env.PUBLIC_ITINERARY_BASE_URL?.trim() ||
          process.env.FRONTEND_URL ||
          process.env.DVI_FRONTEND_URL ||
          'https://dvi.travel',
      ).replace(/\/+$/, '');

      const voucherUrl =
        `${frontendBaseUrl}${voucher.previewPath}`;

      const quotationNumber =
        String(
          confirmedPlan.itinerary_quote_ID ||
            itineraryPlanId,
        ).trim();

      const agentName = [
        agent?.agent_name,
        agent?.agent_lastname,
      ]
        .map((value) =>
          String(value || '').trim(),
        )
        .filter(Boolean)
        .join(' ');

      const companyName =
        String(
          settings?.company_name ||
            settings?.site_title ||
            'DVI Travel',
        ).trim() || 'DVI Travel';

      const routeText =
        `${String(
          confirmedPlan.arrival_location ||
            '--',
        )} to ${String(
          confirmedPlan.departure_location ||
            '--',
        )}`;

      const startDate =
        this.formatDate(
          confirmedPlan
            .trip_start_date_and_time,
        );

      const endDate =
        this.formatDate(
          confirmedPlan
            .trip_end_date_and_time,
        );

      const durationText =
        `${Number(
          confirmedPlan.no_of_nights || 0,
        )} Nights / ${Number(
          confirmedPlan.no_of_days || 0,
        )} Days`;

      const subject =
        `${companyName} - Booking Confirmed - ${quotationNumber}`;

      const text = [
        'Booking Confirmed',
        '',
        'The itinerary booking has been confirmed successfully.',
        '',
        `Quotation Number: ${quotationNumber}`,
        `Agent: ${agentName || '--'}`,
        `Voucher Type: ${voucher.label}`,
        `Route: ${routeText}`,
        `Travel Dates: ${startDate} to ${endDate}`,
        `Duration: ${durationText}`,
        '',
        `Download Detailed Voucher: ${voucherUrl}`,
      ].join('\n');

      const html = `
        <div
          style="
            font-family:Arial,sans-serif;
            max-width:720px;
            margin:0 auto;
            color:#342d42;
          "
        >
          <div
            style="
              padding:24px;
              border:1px solid #eadcfb;
              border-radius:16px;
              background:#ffffff;
            "
          >
            <h2
              style="
                margin:0 0 8px;
                color:#4a4260;
              "
            >
              Booking Confirmed
            </h2>

            <p
              style="
                margin:0 0 20px;
                line-height:1.6;
                color:#6c6c6c;
              "
            >
              The itinerary booking has been
              confirmed successfully. The detailed
              voucher is ready.
            </p>

            <table
              cellpadding="0"
              cellspacing="0"
              style="
                width:100%;
                border-collapse:collapse;
                margin-bottom:22px;
              "
            >
              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Quotation Number
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    quotationNumber,
                  )}
                </td>
              </tr>

              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Agent
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    agentName || '--',
                  )}
                </td>
              </tr>

              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Voucher
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    voucher.label,
                  )}
                </td>
              </tr>

              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Route
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    routeText,
                  )}
                </td>
              </tr>

              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Travel Dates
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    startDate,
                  )}
                  to
                  ${this.escapeHtml(
                    endDate,
                  )}
                </td>
              </tr>

              <tr>
                <th
                  align="left"
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                    background:#faf7ff;
                  "
                >
                  Duration
                </th>

                <td
                  style="
                    padding:9px;
                    border:1px solid #eadcfb;
                  "
                >
                  ${this.escapeHtml(
                    durationText,
                  )}
                </td>
              </tr>
            </table>

            <a
              href="${this.escapeHtml(
                voucherUrl,
              )}"
              style="
                display:inline-block;
                padding:12px 20px;
                border-radius:8px;
                background:#28a745;
                color:#ffffff;
                text-decoration:none;
                font-weight:600;
              "
            >
              Download Detailed Voucher
            </a>

            <p
              style="
                margin:22px 0 0;
                font-size:12px;
                color:#888888;
              "
            >
              Sign in to the DVI portal to open the voucher.
            </p>
          </div>
        </div>
      `;

      const useBookingRelay = Boolean(process.env.BOOKING_CONFIRMATION_MAIL_RELAY_PORT?.trim());
      const smtpUser = this.smtpSetting('USER', useBookingRelay).trim();
      const fromAddress = String(this.smtpSetting('FROM', useBookingRelay) || smtpUser || settings?.company_email_id || '').trim();

      if (!fromAddress) {
        this.logger.warn(
          'Booking confirmation sender email is not configured.',
        );

        return;
      }

      const fromName = String(
        process.env.SMTP_FROM_NAME ||
          companyName,
      ).trim();
      const routing = process.env.BOOKING_CONFIRMATION_MAIL_USE_INTENDED_RECIPIENTS?.trim().toLowerCase() === 'true'
        ? 'intended-recipients'
        : 'configured';

      for (const supplier of supplierVouchers) {
        try {
          const url = supplierVoucherLink({
            kind: 'provider-hotel', planId: itineraryPlanId, hotelId: supplier.hotelId,
            stayIds: supplier.stayIds, recipientHash: voucherRecipientHash(supplier.email),
          });
          const delivery = prepareVoucherEmail({
            from: { address: fromAddress, name: fromName }, to: supplier.email,
            ...linkedVoucherEmail('DVi Travel | Hotel Voucher | ' + quotationNumber,
              supplier.name + ' · Booking ' + quotationNumber, url, 'View Voucher'),
          }, routing);
          await transporter.sendMail(delivery.options);
        } catch (error) {
          this.logger.error('Supplier voucher delivery failed for itinerary ' + itineraryPlanId + ', hotel ' + supplier.hotelId);
        }
      }

      if (toEmails.length === 0) return;
      const voucherAttachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
      try {
        const itineraryPdfService = this.moduleRef.get(ItineraryPdfService, { strict: false });
        const voucherPdf = itineraryPreference === 2
          ? await itineraryPdfService.createVehicleVoucherPdfBuffer(itineraryPlanId)
          : await itineraryPdfService.createVoucherPdfBuffer(itineraryPlanId, itineraryPreference === 1 ? 'hotel' : 'all');
        voucherAttachments.push({
          filename: 'voucher-' + quotationNumber + '.pdf',
          content: voucherPdf,
          contentType: 'application/pdf',
        });
      } catch (error: any) {
        this.logger.error(
          'Booking voucher PDF attachment failed for itinerary ' + itineraryPlanId + ': ' + (error?.message || error),
        );
      }

      const delivery = prepareVoucherEmail(await withGlobalSettingsCc(this.prisma, {
        from: { name: fromName, address: fromAddress },
        to: toEmails,
        cc: ccEmails.length ? ccEmails : undefined,
        subject, text, html,
        attachments: voucherAttachments.length ? voucherAttachments : undefined,
      }), routing);
      await transporter.sendMail(delivery.options);
      this.logger.log('Booking confirmation email sent for itinerary ' + itineraryPlanId);
    } catch (error: any) {
      /*
       * Email failure must never cancel or
       * roll back an already confirmed booking.
       */
      this.logger.error(
        `Booking confirmation email failed for itinerary ${itineraryPlanId}: ${
          error?.message || error
        }`,
      );
    }
  }
}
