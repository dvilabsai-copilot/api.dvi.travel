// FILE: src/modules/hotspots/hotspots.service.ts

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, dvi_hotspot_place } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { HotspotListQueryDto } from './dto/hotspot-list.query.dto';
import { HotspotListResponseDto, HotspotListRow } from './dto/hotspot-list.response.dto';

import { HotspotCreateDto } from './dto/hotspot-create.dto';
import { HotspotFormPatchDto, HotspotUpdateDto } from './dto/hotspot-update.dto';

import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as crypto from 'crypto';

const DEFAULT_PAGE = 1;
const DEFAULT_SIZE = 5000;

// ----------------------------- helpers --------------------------------
function currencySymbol(): string {
  return process.env.CURRENCY_SYMBOL || '₹';
}
function baseUrl(): string | undefined {
  return process.env.BASE_URL || undefined;
}
function resolveBackendRoot(): string {
  const candidate = path.resolve(__dirname, '..', '..', '..', '..');
  return fs.existsSync(path.join(candidate, 'package.json')) ? candidate : process.cwd();
}
function hotspotImageExists(name?: string | null): boolean {
  const fileName = String(name || '').trim();
  if (!fileName) return false;
  const apiPath = path.join(resolveBackendRoot(), 'public', 'uploads', 'hotspot_gallery', fileName);
 // Keep a legacy fallback to avoid breaking previews if older files were stored under workspace root.
  const legacyPath = path.join(process.cwd(), 'public', 'uploads', 'hotspot_gallery', fileName);
  return fs.existsSync(apiPath) || fs.existsSync(legacyPath);
}
function buildImageUrl(name?: string | null): string {
  if (!name || !hotspotImageExists(name)) return '';
  const relative = `/uploads/hotspot_gallery/${name}`;
  const base = baseUrl();
  return base ? `${base.replace(/\/$/, '')}${relative}` : relative;
}
function htmlImg(url: string, alt?: string | null): string {
  if (!url) return '';
  const safeAlt = (alt ?? '').toString();
  return `<img src="${url}" alt="${safeAlt}" style="height:60px;width:auto;border-radius:6px;object-fit:cover;" />`;
}
function toNumber(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : 0;
}
function toBig(v: unknown): bigint {
  try {
    return BigInt((v as any) ?? 0);
  } catch {
    return BigInt(0);
  }
}
function fmtMoney(n?: number | null): string {
  if (n == null) return '0';
  const num = toNumber(n);
  return num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}
function locationsHtml(loc?: string | null): string {
  if (!loc) return '';
  return String(loc)
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('<br>');
}
function membersHtml(
  _prefix: string,
  adult?: number | null,
  child?: number | null,
  infant?: number | null,
): string {
  const sym = currencySymbol();
  const lines: string[] = [];
  lines.push(`Adult-${sym}${fmtMoney(adult)}`);
  lines.push(`Children-${sym}${fmtMoney(child)}`);
  lines.push(`Infants-${sym}${fmtMoney(infant)}`);
  return lines.join('<br>');
}
function normalizeLocationArrayToPipe(arr?: string[] | null): string {
  if (!arr || !Array.isArray(arr)) return '';
  return arr.map((s) => String(s ?? '').trim()).filter(Boolean).join('|');
}
function splitPipeToArray(pipe?: string | null): string[] {
  if (!pipe) return [];
  return String(pipe)
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}
function trimStr(v: any) {
  return (v ?? '').toString().trim();
}

// ---------- Time & weekday helpers (DB: 0=Mon 6=Sun) ----------
const DAY_NAME_TO_INT: Record<string, number> = {
  monday: 0,
  tuesday: 1,
  wednesday: 2,
  thursday: 3,
  friday: 4,
  saturday: 5,
  sunday: 6,
};
const INT_TO_DAY_NAME: Record<number, string> = {
  0: 'monday',
  1: 'tuesday',
  2: 'wednesday',
  3: 'thursday',
  4: 'friday',
  5: 'saturday',
  6: 'sunday',
};

function pad2(n: number) {
  return n.toString().padStart(2, '0');
}
// Prisma returns @db.Time as Date normalized to UTC. Use UTC getters to avoid TZ shift.
function timeToHHmmUTC(d?: Date | null): string {
  if (!d || !(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
// When saving, create a UTC date so DB gets the exact time with no offset bleed.
function hhmmToUTCDate(hhmm?: string | null): Date | null {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return new Date(Date.UTC(1970, 0, 1, h, mi, 0, 0));
}

function timeValueToMinutes(value: unknown): number | null {
  if (!value) return null;

  if (value instanceof Date) {
    const minutes = value.getUTCHours() * 60 + value.getUTCMinutes();
    return minutes > 0 ? minutes : null;
  }

  const raw = String(value).trim();
  const hms = raw.match(/^(\d{1,3}):(\d{2})(?::\d{2})?$/);
  if (hms) {
    const minutes = Number(hms[1]) * 60 + Number(hms[2]);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  const minutes = parsed.getUTCHours() * 60 + parsed.getUTCMinutes();
  return minutes > 0 ? minutes : null;
}

function addMinutesToTime(value: Date, minutes: number): Date {
  return new Date(value.getTime() + minutes * 60 * 1000);
}

function sameTime(a: unknown, b: unknown): boolean {
  if (!a || !b) return a === b;
  const aTime = a instanceof Date ? a.getTime() : new Date(String(a)).getTime();
  const bTime = b instanceof Date ? b.getTime() : new Date(String(b)).getTime();
  return Number.isFinite(aTime) && Number.isFinite(bTime) && aTime === bTime;
}

// Weekday ordering (Mon..Sun)
const WEEKDAY_ORDER = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
];
function getDayStringLoose(row: any): string {
  return (
    row?.day_key ??
    row?.day_of_week ??
    row?.day ??
    row?.dayname ??
    row?.weekday ??
    row?.day_name ??
    ''
  )
    .toString()
    .toLowerCase();
}

// ---------------- CSV helpers (robust quoted parsing) ----------------
function csvUnquote(s: string): string {
  if (s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1).replace(/""/g, '"');
  }
  return s.trim();
}
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (inQ) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === ',') {
        out.push(cur);
        cur = '';
      } else if (ch === '"') {
        inQ = true;
      } else {
        cur += ch;
      }
    }
  }

  out.push(cur);
  return out;
}

function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return `"${text.replace(/"/g, '""')}"`;
}

const PARKING_CSV_HEADER_ALIASES: Record<string, string> = {
  's.no': 'sno',
  's_no': 'sno',
  'sno': 'sno',

  'hotspot name': 'hotspot_name',
  'hotspot_name': 'hotspot_name',

  'hotspot location': 'hotspot_location',
  'hotspot_location': 'hotspot_location',

  'vehicle type': 'vehicle_type_title',
  'vehicle_type': 'vehicle_type_title',
  'vehicle type title': 'vehicle_type_title',
  'vehicle_type_title': 'vehicle_type_title',

  'parking charge': 'parking_charge',
  'parking_charge': 'parking_charge',
};

function normalizeParkingCsvHeader(value: string): string {
  const normalized = String(value ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

  return (
    PARKING_CSV_HEADER_ALIASES[normalized] ??
    normalized.replace(/\s+/g, '_')
  );
}

// ----------------------------- local shapes ----------------------------
export type HotspotOperatingSlotDto = { id?: number | bigint; start: string; end: string };
export type HotspotOperatingDayDto = { open24hrs?: boolean; closed24hrs?: boolean; slots: HotspotOperatingSlotDto[] };
export type HotspotParkingChargeDto = { id?: number | bigint; vehicleTypeId: number; charge: number };
export type HotspotGalleryItemDto = { id?: number | bigint; name: string; delete?: boolean };

// accept either create or update payload
export type HotspotFormSaveDto = HotspotCreateDto | HotspotUpdateDto;

function hotspotMasterData(input: Partial<HotspotCreateDto>) {
  const disclaimer = input.hotspot_disclaimer;
  if (disclaimer !== undefined && disclaimer !== null &&
      (typeof disclaimer !== 'string' || Array.from(disclaimer).length > 2000)) {
    throw new BadRequestException('Hotspot disclaimer must be text of at most 2000 characters');
  }
  return {
    hotspot_name: input.hotspot_name?.trim() ?? null,
    hotspot_type: input.hotspot_type ?? null,
    hotspot_rating: toNumber(input.hotspot_rating),
    hotspot_priority: toNumber(input.hotspot_priority),
    hotspot_latitude: input.hotspot_latitude ?? null,
    hotspot_longitude: input.hotspot_longitude ?? null,
    hotspot_address: input.hotspot_address ?? null,
    hotspot_landmark: input.hotspot_landmark ?? null,
    hotspot_description: input.hotspot_description ?? null,
    ...(disclaimer !== undefined ? { hotspot_disclaimer: disclaimer?.trim() || null } : {}),
    hotspot_video_url: input.hotspot_video_url ?? null,
    hotspot_duration: hhmmToUTCDate(input.hotspot_duration),
    hotspot_location: normalizeLocationArrayToPipe(input.hotspot_location_list),
    hotspot_to_location: normalizeLocationArrayToPipe(input.hotspot_to_location_list),
    hotspot_adult_entry_cost: toNumber(input.hotspot_adult_entry_cost),
    hotspot_child_entry_cost: toNumber(input.hotspot_child_entry_cost),
    hotspot_infant_entry_cost: toNumber(input.hotspot_infant_entry_cost),
    hotspot_foreign_adult_entry_cost: input.hotspot_foreign_adult_entry_cost ?? 0,
    hotspot_foreign_child_entry_cost: input.hotspot_foreign_child_entry_cost ?? 0,
    hotspot_foreign_infant_entry_cost: input.hotspot_foreign_infant_entry_cost ?? 0,
    status: input.status ?? 1,
    deleted: input.deleted ?? 0,
  } satisfies Prisma.dvi_hotspot_placeUncheckedCreateInput;
}

type OpeningHoursByDay = Record<string, {
  is24Hours: boolean;
  closed24Hours: boolean;
  timeSlots: { start: string; end: string }[];
}>;

// ------------------------------- service --------------------------------

function positionHotspots(
  rows: {
    hotspot_ID: number;
    hotspot_priority: number;
    hotspot_name: string | null;
  }[],
  id: number,
  position: number,
) {
  const ordered = [...rows].sort((a, b) => {
    const ap = a.hotspot_priority > 0 ? a.hotspot_priority : Infinity;
    const bp = b.hotspot_priority > 0 ? b.hotspot_priority : Infinity;
    if (ap !== bp) return ap < bp ? -1 : 1;
    return (a.hotspot_name || "").localeCompare(
      b.hotspot_name || "", "en", { sensitivity: "base" }
    ) || a.hotspot_ID - b.hotspot_ID;
  });

  const index = ordered.findIndex(row => row.hotspot_ID === id);
  if (index < 0) throw new Error("Active hotspot not found");
  if (!Number.isSafeInteger(position) ||
      position < 1 || position > ordered.length) {
    throw new Error("Invalid hotspot position");
  }

  const [selected] = ordered.splice(index, 1);
  ordered.splice(position - 1, 0, selected);

  return ordered.map((row, index) => ({
    id: row.hotspot_ID,
    previous: row.hotspot_priority,
    priority: index + 1,
  }));
}

function positionHotspotsInResults(
  rows: Parameters<typeof positionHotspots>[0],
  id: number,
  position: number,
  scope: unknown,
) {
  if (!Array.isArray(scope) || !scope.length || scope.length > rows.length) {
    throw new BadRequestException('Invalid search results. Reload hotspots.');
  }

  const expected = new Map<number, number>();
  for (const entry of scope) {
    if (!entry || !Number.isSafeInteger(entry.id) || entry.id < 1 ||
        !Number.isSafeInteger(entry.priority) || expected.has(entry.id)) {
      throw new BadRequestException('Invalid search results. Reload hotspots.');
    }
    expected.set(entry.id, entry.priority);
  }

  if (!expected.has(id) || !Number.isSafeInteger(position) ||
      position < 1 || position > expected.size) {
    throw new BadRequestException('Position must be between 1 and ' + expected.size);
  }

  const matching = rows.filter(row => expected.has(row.hotspot_ID));
  if (matching.length !== expected.size || matching.some(row =>
      row.hotspot_priority !== expected.get(row.hotspot_ID))) {
    throw new BadRequestException(
      'These results changed. Reload hotspots before saving again.'
    );
  }

  const slots = matching.map(row => row.hotspot_priority).sort((a, b) => a - b);
  if (slots.some(value => !Number.isSafeInteger(value) || value < 1) ||
      new Set(slots).size !== slots.length) {
    throw new BadRequestException(
      'These results contain duplicate or unassigned priorities. No priorities were changed.'
    );
  }

  // Reorder within this group's saved priority slots.
  return positionHotspots(matching, id, position).map((row, index) => ({
    ...row,
    priority: slots[index],
  }));
}

@Injectable()
export class HotspotsService {
  constructor(private readonly prisma: PrismaService) {}

  async saveOpeningHoursOnly(id: number, input: unknown) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid hotspot id');
    }
    const normalized = this.normalizeOpeningHours(input);
    await this.prisma.$transaction(async tx => {
      await this.lockHotspotForEdit(tx, id);
      await this.replaceOpeningHours(tx, id, normalized);
    }, { maxWait: 10000, timeout: 30000 });
    return { ok: true, openingHours: normalized };
  }

  private normalizeOpeningHours(input: unknown, allowClearedDay = false): OpeningHoursByDay {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('openingHours must be a day map');
    }

    const allowed = [
      'monday', 'tuesday', 'wednesday', 'thursday',
      'friday', 'saturday', 'sunday',
    ];
    const entries = Object.entries(input);
    if (!entries.length || entries.length > 7) {
      throw new BadRequestException('Provide between one and seven days');
    }

    const parseTime = (value: unknown): string => {
      if (typeof value !== 'string') {
        throw new BadRequestException('Opening and closing times are required');
      }
      const text = value.trim();
      const twelve = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(text);
      let hour: number;
      let minute: number;

      if (twelve) {
        const h = Number(twelve[1]);
        minute = Number(twelve[2]);
        if (h < 1 || h > 12 || minute > 59) {
          throw new BadRequestException('Invalid time: ' + text);
        }
        hour = h % 12 + (twelve[3].toUpperCase() === 'PM' ? 12 : 0);
      } else {
        const match = /^(\d{1,2}):(\d{2})(?::00)?$/.exec(text);
        if (!match) throw new BadRequestException('Invalid time: ' + text);
        hour = Number(match[1]);
        minute = Number(match[2]);
        if (hour > 23 || minute > 59) {
          throw new BadRequestException('Invalid time: ' + text);
        }
      }

      return String(hour).padStart(2, '0') + ':' +
        String(minute).padStart(2, '0');
    };

    const normalized: OpeningHoursByDay = {};

    for (const [day, raw] of entries) {
      if (!allowed.includes(day) ||
          !raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new BadRequestException('Invalid opening-hours day');
      }

      const def = raw as any;
      if (typeof def.is24Hours !== 'boolean' ||
          typeof def.closed24Hours !== 'boolean' ||
          !Array.isArray(def.timeSlots)) {
        throw new BadRequestException('Invalid schedule for ' + day);
      }
      if (def.is24Hours && def.closed24Hours) {
        throw new BadRequestException('A day cannot be both open and closed');
      }

      const slots = def.is24Hours || def.closed24Hours
        ? []
        : def.timeSlots.map((slot: any) => ({
            start: parseTime(slot?.start),
            end: parseTime(slot?.end),
          }));

      if (!allowClearedDay && !def.is24Hours && !def.closed24Hours && !slots.length) {
        throw new BadRequestException(
          'Enter time slots or select open/closed all day for ' + day
        );
      }

      normalized[day] = {
        is24Hours: def.is24Hours,
        closed24Hours: def.closed24Hours,
        timeSlots: slots,
      };
    }

    return normalized;
  }

  private async lockHotspotForEdit(tx: Prisma.TransactionClient, id: number) {
    const locked = await tx.$queryRaw<{ hotspot_ID: number }[]>(
      Prisma.sql`SELECT hotspot_ID FROM dvi_hotspot_place WHERE hotspot_ID = ${id} AND deleted = 0 FOR UPDATE`
    );
    if (!locked.length) throw new NotFoundException('Hotspot not found');
  }

  private async replaceOpeningHours(tx: Prisma.TransactionClient, id: number, days: OpeningHoursByDay) {
    for (const [day, def] of Object.entries(days)) {
      const dayInt = DAY_NAME_TO_INT[day];
      await tx.dvi_hotspot_timing.deleteMany({
        where: { hotspot_ID: id, hotspot_timing_day: dayInt },
      });
      const slots = def.is24Hours || def.closed24Hours
        ? [{ start: '00:00', end: '23:59' }]
        : def.timeSlots;
      for (const slot of slots) {
        const start = hhmmToUTCDate(slot.start);
        const end = hhmmToUTCDate(slot.end);
        if (!start || !end) throw new BadRequestException('Invalid opening or closing time');
        await tx.dvi_hotspot_timing.create({
          data: {
            hotspot_ID: id,
            hotspot_timing_day: dayInt,
            hotspot_start_time: start,
            hotspot_end_time: end,
            hotspot_open_all_time: def.is24Hours ? 1 : 0,
            hotspot_closed: def.closed24Hours ? 1 : 0,
            status: 1,
            deleted: 0,
          },
        });
      }
    }
  }

  async patchForm(id: number, input: HotspotFormPatchDto) {
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
      throw new BadRequestException('Invalid hotspot id');
    }
    if (input.hotspot_name !== undefined && !input.hotspot_name?.trim()) {
      throw new BadRequestException('hotspot_name is required');
    }
    const days = input.openingHours === undefined ? {} : this.normalizeOpeningHours(input.openingHours, true);
    const { status, deleted, ...mapped } = hotspotMasterData(input);
    const data: Prisma.dvi_hotspot_placeUncheckedUpdateInput = Object.fromEntries(
      Object.entries(mapped).filter(([column]) => {
        const field = column === 'hotspot_location' || column === 'hotspot_to_location'
          ? column + '_list' : column;
        return input[field as keyof HotspotFormPatchDto] !== undefined;
      }),
    );
    if (data.hotspot_location === '') throw new BadRequestException('Hotspot Location is required');

    await this.prisma.$transaction(async tx => {
      await this.lockHotspotForEdit(tx, id);
      if (Object.keys(data).length) {
        await tx.dvi_hotspot_place.update({ where: { hotspot_ID: id }, data });
      }
      const durationMinutes = timeValueToMinutes(data.hotspot_duration);
      if (durationMinutes) await this.synchronizeEditableItineraryHotspotDuration(tx, id, durationMinutes);
      await this.replaceOpeningHours(tx, id, days);
      for (const row of input.parkingCharges ?? []) {
        const key = { hotspot_id: toBig(id), vehicle_type_id: row.vehicleTypeId };
        const updated = await tx.dvi_hotspot_vehicle_parking_charges.updateMany({
          where: { ...key, status: 1, deleted: 0 },
          data: { parking_charge: row.charge },
        });
        if (!updated.count) {
          await tx.dvi_hotspot_vehicle_parking_charges.create({
            data: { ...key, parking_charge: row.charge, status: 1, deleted: 0 },
          });
        }
      }
    }, { maxWait: 10000, timeout: 30000 });
    return { id };
  }



 // --------------------------- List ------------------------------
  async list(q: HotspotListQueryDto): Promise<HotspotListResponseDto> {
    const page = q.page ?? DEFAULT_PAGE;
    const size = q.size ?? DEFAULT_SIZE;
    const skip = (page - 1) * size;
    const take = size;

    const where: Prisma.dvi_hotspot_placeWhereInput = {
      deleted: 0,
      status: 1,
    };

    if (q.q && q.q.trim()) {
      const text = q.q.trim();
      // A via-route hotspot (for example, Valara Water Falls) is searchable
      // by its own name only. Its source/destination locations are route
      // metadata, not the hotspot's city, and must not make it appear in the
      // hotspot master list for searches such as "Cochin" or "Munnar".
      // The database stores normal city hotspots with identical location and
      // to-location values, so this comparison belongs in SQL rather than in
      // a Prisma field filter (Prisma cannot compare two columns in a where).
      const matchingRows = await this.prisma.$queryRaw<Array<{ hotspot_ID: number }>>(
        Prisma.sql`
          SELECT hotspot_ID
          FROM dvi_hotspot_place
          WHERE deleted = 0
            AND status = 1
            AND (
              LOWER(COALESCE(hotspot_name, '')) LIKE CONCAT('%', LOWER(${text}), '%')
              OR (
                (
                  NULLIF(TRIM(COALESCE(hotspot_to_location, '')), '') IS NULL
                  OR TRIM(hotspot_to_location) = TRIM(COALESCE(hotspot_location, ''))
                )
                AND (
                  LOWER(COALESCE(hotspot_address, '')) LIKE CONCAT('%', LOWER(${text}), '%')
                  OR LOWER(COALESCE(hotspot_landmark, '')) LIKE CONCAT('%', LOWER(${text}), '%')
                  OR LOWER(COALESCE(hotspot_location, '')) LIKE CONCAT('%', LOWER(${text}), '%')
                )
              )
            )
        `,
      );
      where.hotspot_ID = { in: matchingRows.map((row) => Number(row.hotspot_ID)) };
    }

    const rows = await this.prisma.dvi_hotspot_place.findMany({
      where,
      orderBy: [{ hotspot_priority: 'asc' }, { hotspot_name: 'asc' }],
      skip,
      take,
      select: {
        hotspot_ID: true,
        hotspot_name: true,
        hotspot_priority: true,
        hotspot_location: true,
        hotspot_to_location: true,
        hotspot_adult_entry_cost: true,
        hotspot_child_entry_cost: true,
        hotspot_infant_entry_cost: true,
        hotspot_foreign_adult_entry_cost: true,
        hotspot_foreign_child_entry_cost: true,
        hotspot_foreign_infant_entry_cost: true,
      },
    });

    const ids = rows.map((r) => r.hotspot_ID);
    const galleries = ids.length
      ? await this.prisma.dvi_hotspot_gallery_details.findMany({
          where: { hotspot_ID: { in: ids } as any, deleted: 0 as any, status: 1 as any },
          orderBy: [{ hotspot_gallery_details_id: 'asc' }],
          select: {
            hotspot_gallery_details_id: true,
            hotspot_gallery_name: true,
            hotspot_ID: true,
          },
        })
      : [];

    const firstImageByHotspot = new Map<number, string>();
    for (const g of galleries) {
      const hotspotId = g.hotspot_ID as unknown as number;
      const fileName = (g.hotspot_gallery_name ?? '').toString();
      if (!firstImageByHotspot.has(hotspotId) && hotspotImageExists(fileName)) {
        firstImageByHotspot.set(hotspotId, fileName);
      }
    }

    const data: HotspotListRow[] = rows.map((r, idx) => {
      const imgName = firstImageByHotspot.get(r.hotspot_ID as unknown as number) || '';
      const url = buildImageUrl(imgName);
      const name = r.hotspot_name ?? '';
      return {
        counter: skip + idx + 1,
        modify: r.hotspot_ID,
        hotspot_photo_url: htmlImg(url, name),
        hotspot_name: name,
        hotspot_priority: r.hotspot_priority ?? 0,
        hotspot_locations: locationsHtml(r.hotspot_location ?? ''),
        hotspot_to_locations: locationsHtml(r.hotspot_to_location ?? ''),
        local_members: membersHtml(
          'Local',
          toNumber(r.hotspot_adult_entry_cost),
          toNumber(r.hotspot_child_entry_cost),
          toNumber(r.hotspot_infant_entry_cost),
        ),
        foreign_members: membersHtml(
          'Foreign',
          toNumber(r.hotspot_foreign_adult_entry_cost),
          toNumber(r.hotspot_foreign_child_entry_cost),
          toNumber(r.hotspot_foreign_infant_entry_cost),
        ),
      };
    });

    return { data };
  }

 // --------------------- Dynamic dropdowns / options ------------------------
  private formOptionsCache?: {
    expiresAt: number;
    data: Awaited<ReturnType<HotspotsService['loadFormOptions']>>;
  };

  private formOptionsPending?: ReturnType<HotspotsService['loadFormOptions']>;

  async formOptions() {
    if (this.formOptionsCache &&
        this.formOptionsCache.expiresAt > Date.now()) {
      return this.formOptionsCache.data;
    }

    if (this.formOptionsPending) {
      return this.formOptionsPending;
    }

    this.formOptionsPending = this.loadFormOptions();

    try {
      const data = await this.formOptionsPending;

      this.formOptionsCache = {
        data,
        expiresAt: Date.now() + 30_000,
      };

      return data;
    } finally {
      this.formOptionsPending = undefined;
    }
  }

  private async loadFormOptions() {
   const [typesRaw, locationsRaw, storedLocationsRaw, vehicleTypesRaw] =
  await Promise.all([
    this.prisma.dvi_hotspot_place.findMany({
      where: { deleted: 0 },
      select: { hotspot_type: true },
      distinct: ['hotspot_type'],
      orderBy: { hotspot_type: 'asc' },
    }),

    this.prisma.dvi_hotspot_place.findMany({
      where: { deleted: 0, hotspot_location: { not: null } },
      select: { hotspot_location: true },
    }),

    this.prisma.$queryRaw<Array<{ location_name: string }>>`
      SELECT DISTINCT BINARY source_location AS location_name
      FROM dvi_stored_locations
      WHERE deleted = 0
      UNION
      SELECT DISTINCT BINARY destination_location AS location_name
      FROM dvi_stored_locations
      WHERE deleted = 0
    `.then(rows => rows.map(row => ({
      location_name: Buffer.isBuffer(row.location_name)
        ? row.location_name.toString('utf8')
        : String(row.location_name ?? ''),
    }))),

    this.prisma.dvi_vehicle_type.findMany({
      where: { deleted: 0, status: 1 },
      orderBy: { vehicle_type_id: 'asc' },
      select: { vehicle_type_id: true, vehicle_type_title: true },
    }),
  ]);

    const hotspotTypes = Array.from(
      new Set(
        typesRaw
          .map((r) => (r.hotspot_type ?? '').toString().trim())
          .filter(Boolean),
      ),
    ).sort((a, b) => a.localeCompare(b));

const locMap = new Map<string, string>();

const addLocation = (value: string | null | undefined) => {
  const name = String(value ?? '').trim();
  if (name && !locMap.has(name.toLowerCase())) {
    locMap.set(name.toLowerCase(), name);
  }
};

for (const row of locationsRaw) {
  splitPipeToArray(row.hotspot_location).forEach(addLocation);
}

for (const row of storedLocationsRaw) {
  addLocation(row.location_name);
}

const locations = Array.from(locMap.values()).sort(
  (a, b) => a.localeCompare(b),
);

    const vehicleTypes = vehicleTypesRaw.map((v) => ({
      id: Number(v.vehicle_type_id),
      name: v.vehicle_type_title ?? '',
    }));

    return {
  hotspotTypes,
  locations,
  toLocations: locations,
  vehicleTypes,
};
  }

 // --------------------------- Form: Get (edit) -----------------------------
  async getForm(id: number, includeOptions = true) {

    const hotspot = await this.prisma.dvi_hotspot_place.findUnique({
      where: { hotspot_ID: id },
    });
    if (!hotspot || hotspot.deleted === 1) {
      throw new NotFoundException('Hotspot not found');
    }

    const [gallery, timingsRaw, parking, options] = await Promise.all([
      this.prisma.dvi_hotspot_gallery_details.findMany({
        where: { hotspot_ID: id as any, status: 1 as any, deleted: 0 as any },
        orderBy: { hotspot_gallery_details_id: 'asc' },
      }),
      this.prisma.dvi_hotspot_timing.findMany({
        where: {
          AND: [
            { hotspot_ID: id as any },
            { status: 1 as any },
            { deleted: 0 as any },
          ] as any,
        },
        orderBy: [
          { hotspot_timing_day: 'asc' },
          { hotspot_start_time: 'asc' },
          { hotspot_timing_ID: 'asc' },
        ],
      }),
      this.prisma.dvi_hotspot_vehicle_parking_charges.findMany({
        where: {
          AND: [
            { hotspot_id: id as any },
            { status: 1 as any },
            { deleted: 0 as any },
          ] as any,
        },
        orderBy: { vehicle_parking_charge_ID: 'asc' },
      }),
      includeOptions ? this.formOptions() : Promise.resolve(undefined),
    ]);

 // Build operatingHours map: day-name keys with slots (UTC-safe times)
    const operatingHours: Record<string, HotspotOperatingDayDto> = {};
    for (const t of timingsRaw as any[]) {
      const dayInt: number = Number(t.hotspot_timing_day ?? -1);
      const dayKey = INT_TO_DAY_NAME[dayInt] ?? '';
      if (!dayKey) continue;

      if (!operatingHours[dayKey]) {
        operatingHours[dayKey] = {
          open24hrs: Number(t.hotspot_open_all_time ?? 0) === 1,
          closed24hrs: Number(t.hotspot_closed ?? 0) === 1,
          slots: [],
        };
      }

      const start = timeToHHmmUTC(t.hotspot_start_time);
      const end = timeToHHmmUTC(t.hotspot_end_time);
      if (start && end) {
        operatingHours[dayKey].slots.push({
          id: t.hotspot_timing_ID,
          start,
          end,
        });
      }

      operatingHours[dayKey].open24hrs =
        operatingHours[dayKey].open24hrs || Number(t.hotspot_open_all_time ?? 0) === 1;
      operatingHours[dayKey].closed24hrs =
        operatingHours[dayKey].closed24hrs || Number(t.hotspot_closed ?? 0) === 1;
    }

    const payload = {
      id: hotspot.hotspot_ID,
      hotspot_name: hotspot.hotspot_name ?? '',
      hotspot_type: (hotspot as any).hotspot_type ?? null,
      hotspot_rating: (hotspot as any).hotspot_rating ?? null,
      hotspot_priority: hotspot.hotspot_priority ?? null,
      hotspot_latitude: (hotspot as any).hotspot_latitude ?? null,
      hotspot_longitude: (hotspot as any).hotspot_longitude ?? null,
      hotspot_address: (hotspot as any).hotspot_address ?? null,
      hotspot_landmark: (hotspot as any).hotspot_landmark ?? null,
      hotspot_description: (hotspot as any).hotspot_description ?? null,
      hotspot_disclaimer: hotspot.hotspot_disclaimer ?? null,
      hotspot_video_url: (hotspot as any).hotspot_video_url ?? null,
      hotspot_duration: timeToHHmmUTC((hotspot as any).hotspot_duration) || null,
      status: hotspot.status ?? 1,
      deleted: hotspot.deleted ?? 0,

      hotspot_adult_entry_cost: (hotspot as any).hotspot_adult_entry_cost ?? null,
      hotspot_child_entry_cost: (hotspot as any).hotspot_child_entry_cost ?? null,
      hotspot_infant_entry_cost: (hotspot as any).hotspot_infant_entry_cost ?? null,
      hotspot_foreign_adult_entry_cost: (hotspot as any).hotspot_foreign_adult_entry_cost ?? null,
      hotspot_foreign_child_entry_cost: (hotspot as any).hotspot_foreign_child_entry_cost ?? null,
      hotspot_foreign_infant_entry_cost: (hotspot as any).hotspot_foreign_infant_entry_cost ?? null,

      hotspot_location_list: splitPipeToArray(hotspot.hotspot_location),
      hotspot_to_location_list: splitPipeToArray((hotspot as any).hotspot_to_location),

      parkingCharges: (parking as any[]).map((p) => ({
        id: p.vehicle_parking_charge_ID,
        vehicleTypeId: p.vehicle_type_id ?? p.vehicleTypeId ?? p.vehicle_type_ID,
        charge: Number(p.parking_charge ?? p.charge ?? 0),
      })),

      operatingHours,

      gallery: (gallery as any[])
        .filter((g) => hotspotImageExists(g.hotspot_gallery_name))
        .map((g) => ({
          id: g.hotspot_gallery_details_id,
          name: g.hotspot_gallery_name,
        })),
    };


    return { payload, options };
  }

  /**
   * Keep editable itinerary timelines aligned with the hotspot master stay
   * duration. Confirmed plans are intentionally excluded because they contain
   * a historical, customer-facing copy of the itinerary.
   */
  private async synchronizeEditableItineraryHotspotDuration(
    tx: any,
    hotspotId: number,
    durationMinutes: number,
  ): Promise<void> {
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return;

    const affectedRows = await tx.dvi_itinerary_route_hotspot_details.findMany({
      where: {
        hotspot_ID: hotspotId,
        item_type: 4,
        deleted: 0,
        status: 1,
      },
      select: {
        itinerary_plan_ID: true,
        itinerary_route_ID: true,
      },
    });

    const routeKeys: string[] = Array.from(new Set<string>(
      affectedRows
        .map((row: any) => `${Number(row.itinerary_plan_ID || 0)}:${Number(row.itinerary_route_ID || 0)}`)
        .filter((key: string) => key !== '0:0'),
    ));
    if (routeKeys.length === 0) return;

    const planIds = Array.from(new Set(
      routeKeys.map((key) => Number(key.split(':')[0])).filter((id) => id > 0),
    ));
    const editablePlans = await tx.dvi_itinerary_plan_details.findMany({
      where: {
        itinerary_plan_ID: { in: planIds },
        quotation_status: 0,
        deleted: 0,
        status: 1,
      },
      select: { itinerary_plan_ID: true },
    });
    const editablePlanIds = new Set(
      editablePlans.map((plan: any) => Number(plan.itinerary_plan_ID || 0)),
    );

    for (const key of routeKeys) {
      const [planId, routeId] = key.split(':').map(Number);
      if (!editablePlanIds.has(planId)) continue;

      const rows = await tx.dvi_itinerary_route_hotspot_details.findMany({
        where: {
          itinerary_plan_ID: planId,
          itinerary_route_ID: routeId,
          deleted: 0,
          status: 1,
        },
        orderBy: [
          { hotspot_start_time: 'asc' },
          { hotspot_order: 'asc' },
          { route_hotspot_ID: 'asc' },
        ],
      });

      let cumulativeShiftMinutes = 0;
      for (const row of rows) {
        if (!row.hotspot_start_time || !row.hotspot_end_time) continue;

        const originalStart = new Date(row.hotspot_start_time);
        const originalEnd = new Date(row.hotspot_end_time);
        if (Number.isNaN(originalStart.getTime()) || Number.isNaN(originalEnd.getTime())) continue;

        const shiftedStart = addMinutesToTime(originalStart, cumulativeShiftMinutes);
        let shiftedEnd = addMinutesToTime(originalEnd, cumulativeShiftMinutes);
        const isTargetHotspot =
          Number(row.hotspot_ID) === hotspotId && Number(row.item_type) === 4;

        if (isTargetHotspot) {
          const targetEnd = addMinutesToTime(shiftedStart, durationMinutes);
          cumulativeShiftMinutes += Math.round(
            (targetEnd.getTime() - shiftedEnd.getTime()) / 60000,
          );
          shiftedEnd = targetEnd;
        }

        const updateData: Record<string, unknown> = {};
        if (!sameTime(row.hotspot_start_time, shiftedStart)) {
          updateData.hotspot_start_time = shiftedStart;
        }
        if (!sameTime(row.hotspot_end_time, shiftedEnd)) {
          updateData.hotspot_end_time = shiftedEnd;
        }
        if (isTargetHotspot) {
          const durationValue = hhmmToUTCDate(
            `${String(Math.floor(durationMinutes / 60)).padStart(2, '0')}:${String(durationMinutes % 60).padStart(2, '0')}`,
          );
          if (durationValue && !sameTime(row.hotspot_traveling_time, durationValue)) {
            updateData.hotspot_traveling_time = durationValue;
          }
        }

        if (Object.keys(updateData).length === 0) continue;
        updateData.updatedon = new Date();
        await tx.dvi_itinerary_route_hotspot_details.update({
          where: { route_hotspot_ID: row.route_hotspot_ID },
          data: updateData,
        });
      }
    }
  }

 // -------------------------- Form: Save (add/update) -----------------------
  async saveForm(input: HotspotFormSaveDto, actorId?: number) {
    if (!input.hotspot_name?.trim()) {
      throw new BadRequestException('hotspot_name is required');
    }

    const masterData = hotspotMasterData(input);

    const createdOrUpdated = await this.prisma.$transaction(async (tx) => {
      let hotspot: dvi_hotspot_place;

      if ((input as any).id && (input as any).id > 0) {
        hotspot = await tx.dvi_hotspot_place.update({
          where: { hotspot_ID: (input as any).id },
          data: masterData as any,
        });
      } else {
        const createdby = Number(actorId);
        hotspot = await tx.dvi_hotspot_place.create({
          data: {
            ...masterData,
            ...(Number.isInteger(createdby) && createdby > 0 && createdby <= 2147483647
              ? { createdby, createdon: new Date() }
              : {}),
          },
        });
      }

      const hotspotIdNumber = hotspot.hotspot_ID as unknown as number;
      const hotspotIdBig = toBig(hotspotIdNumber);

      if ((input as any).id && Number((input as any).id) > 0) {
        const durationMinutes = timeValueToMinutes(masterData.hotspot_duration);
        if (durationMinutes) {
          await this.synchronizeEditableItineraryHotspotDuration(
            tx,
            hotspotIdNumber,
            durationMinutes,
          );
        }
      }

 // --------------------- Parking Charges upsert ----------------------
      const incomingParking = ((input as any).parkingCharges ?? []) as HotspotParkingChargeDto[];
      const keptParkingIds = new Set<bigint>();

      for (const row of incomingParking) {
        const vehicleTypeId = Number(row.vehicleTypeId);
        const charge = toNumber(row.charge);
        if (!vehicleTypeId || charge < 0) continue;

        if (row.id != null) {
          await tx.dvi_hotspot_vehicle_parking_charges.update({
            where: { vehicle_parking_charge_ID: toBig(row.id) },
            data: {
              hotspot_id: hotspotIdBig as any,
              vehicle_type_id: vehicleTypeId as any,
              parking_charge: charge as any,
            } as any,
          });
          keptParkingIds.add(toBig(row.id));
        } else {
          const created = await tx.dvi_hotspot_vehicle_parking_charges.create({
            data: {
              hotspot_id: hotspotIdBig as any,
              vehicle_type_id: vehicleTypeId as any,
              parking_charge: charge as any,
              status: 1 as any,
              deleted: 0 as any,
            } as any,
          });
          keptParkingIds.add(created.vehicle_parking_charge_ID as unknown as bigint);
        }
      }

      const allExistingParking = await tx.dvi_hotspot_vehicle_parking_charges.findMany({
        where: { hotspot_id: hotspotIdBig as any },
        select: { vehicle_parking_charge_ID: true },
      });
      for (const p of allExistingParking) {
        const pid = p.vehicle_parking_charge_ID as unknown as bigint;
        if (!keptParkingIds.has(pid)) {
          await tx.dvi_hotspot_vehicle_parking_charges.delete({
            where: { vehicle_parking_charge_ID: pid },
          });
        }
      }

 // --------------------- Operating Hours upsert ----------------------
      const incomingOH = ((input as any).operatingHours ?? {}) as Record<string, HotspotOperatingDayDto>;
      const keepTimingIds = new Set<number | bigint>();

      for (const [dayKeyRaw, def] of Object.entries(incomingOH)) {
        const dayKey = dayKeyRaw.toLowerCase().trim();
        const dayInt = DAY_NAME_TO_INT[dayKey] ?? -1;
        if (dayInt < 0) continue;

        const open24 = !!def.open24hrs;
        const closed = !!def.closed24hrs;
        const rawSlots = Array.isArray(def.slots) ? def.slots : [];
 // Persist a day row even when there are no explicit slots for open-24/closed-24.
        const slots =
          (open24 || closed) && rawSlots.length === 0
            ? [{ start: '00:00', end: '23:59' }]
            : rawSlots;

        for (const s of slots) {
          const start = hhmmToUTCDate(s.start);
          const end = hhmmToUTCDate(s.end);
          if (!start || !end) continue;

          if (s.id != null) {
            await tx.dvi_hotspot_timing.update({
              where: { hotspot_timing_ID: s.id as any },
              data: {
                hotspot_ID: hotspotIdNumber as any,
                hotspot_timing_day: dayInt as any,
                hotspot_start_time: start as any,
                hotspot_end_time: end as any,
                hotspot_open_all_time: (open24 ? 1 : 0) as any,
                hotspot_closed: (closed ? 1 : 0) as any,
              } as any,
            });
            keepTimingIds.add(s.id as any);
          } else {
            const created = await tx.dvi_hotspot_timing.create({
              data: {
                hotspot_ID: hotspotIdNumber as any,
                hotspot_timing_day: dayInt as any,
                hotspot_start_time: start as any,
                hotspot_end_time: end as any,
                hotspot_open_all_time: (open24 ? 1 : 0) as any,
                hotspot_closed: (closed ? 1 : 0) as any,
                status: 1 as any,
                deleted: 0 as any,
              } as any,
            });
            keepTimingIds.add((created as any).hotspot_timing_ID);
          }
        }
      }

      const existingTimings = await tx.dvi_hotspot_timing.findMany({
        where: { hotspot_ID: hotspotIdNumber as any },
        select: { hotspot_timing_ID: true },
      });
      for (const t of existingTimings) {
        const tid = (t as any).hotspot_timing_ID as number | bigint;
        if (!keepTimingIds.has(tid)) {
          await tx.dvi_hotspot_timing.delete({
            where: { hotspot_timing_ID: tid as any },
          });
        }
      }

 // --------------------- Gallery upsert (by filenames) ---------------
      const incomingGallery = ((input as any).gallery ?? []) as HotspotGalleryItemDto[];
      const keepGalleryIds = new Set<number | bigint>();

      for (const g of incomingGallery) {
        if (g.id != null && g.delete) {
          await tx.dvi_hotspot_gallery_details.delete({
            where: { hotspot_gallery_details_id: g.id as any },
          });
          continue;
        }
        if (g.id != null) {
          await tx.dvi_hotspot_gallery_details.update({
            where: { hotspot_gallery_details_id: g.id as any },
            data: {
              hotspot_ID: hotspotIdNumber as any,
              hotspot_gallery_name: g.name,
            } as any,
          });
          keepGalleryIds.add(g.id as any);
        } else {
          const created = await tx.dvi_hotspot_gallery_details.create({
            data: {
              hotspot_ID: hotspotIdNumber as any,
              hotspot_gallery_name: g.name,
              status: 1 as any,
              deleted: 0 as any,
            } as any,
          });
          keepGalleryIds.add((created as any).hotspot_gallery_details_id);
        }
      }

      const existingGallery = await tx.dvi_hotspot_gallery_details.findMany({
        where: { hotspot_ID: hotspotIdNumber as any },
        select: { hotspot_gallery_details_id: true },
      });
      for (const g of existingGallery) {
        const gid = (g as any).hotspot_gallery_details_id as number | bigint;
        if (!keepGalleryIds.has(gid)) {
          await tx.dvi_hotspot_gallery_details.delete({
            where: { hotspot_gallery_details_id: gid as any },
          });
        }
      }

      return hotspot;
    });

    return { id: createdOrUpdated.hotspot_ID };
  }

 // ---------------------- Create gallery row (upload helper) ----------------
  async createGalleryRow(hotspotId: number, filename: string, requiredCreatorId?: number) {
    const hp = await this.prisma.dvi_hotspot_place.findUnique({
      where: { hotspot_ID: hotspotId },
      select: { hotspot_ID: true, createdby: true },
    });
    if (!hp) throw new NotFoundException('Hotspot not found');
    if (requiredCreatorId !== undefined && hp.createdby !== requiredCreatorId) {
      throw new ForbiddenException('Hotspot editing permission is required to add photos to another creator’s hotspot.');
    }

    return this.prisma.dvi_hotspot_gallery_details.create({
      data: {
        hotspot_ID: hotspotId as any,
        hotspot_gallery_name: filename,
        status: 1 as any,
        deleted: 0 as any,
      } as any,
    });
  }

 // --------------------------- Inline priority ------------------------------
  async updatePriorityValue(id: number, priority: number): Promise<{ ok: true }> {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid hotspot id');
    }
    if (!Number.isSafeInteger(priority) || priority < 1 || priority > 2147483647) {
      throw new BadRequestException('Priority must be a whole number from 1 to 2147483647');
    }

    const result = await this.prisma.dvi_hotspot_place.updateMany({
      where: { hotspot_ID: id, deleted: 0, status: 1 },
      data: { hotspot_priority: priority },
    });
    if (result.count !== 1) {
      throw new NotFoundException('Active hotspot not found');
    }
    return { ok: true };
  }

  async updatePriority(id: number, priority: number, scope?: unknown): Promise<{ ok: true }> {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid hotspot id');
    }
    if (!Number.isSafeInteger(priority) || priority < 1) {
      throw new BadRequestException(
        'Position must be a whole number starting from 1'
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{
        hotspot_ID: number;
        hotspot_priority: number;
        hotspot_name: string | null;
      }[]>(Prisma.sql`
        SELECT hotspot_ID, hotspot_priority, hotspot_name
        FROM dvi_hotspot_place
        WHERE deleted = 0 AND status = 1
        ORDER BY hotspot_ID ASC
        FOR UPDATE
      `);

      if (!rows.some(row => row.hotspot_ID === id)) {
        throw new NotFoundException('Active hotspot not found');
      }
      if (priority > rows.length) {
        throw new BadRequestException(
          'Position must be between 1 and ' + rows.length
        );
      }

      const changes = (scope === undefined
        ? positionHotspots(rows, id, priority)
        : positionHotspotsInResults(rows, id, priority, scope))
        .filter(row => row.previous !== row.priority);

      for (let offset = 0; offset < changes.length; offset += 200) {
        const batch = changes.slice(offset, offset + 200);
        const cases = batch.map(row =>
          Prisma.sql`WHEN ${row.id} THEN ${row.priority}`
        );

        await tx.$executeRaw(Prisma.sql`
          UPDATE dvi_hotspot_place
          SET hotspot_priority = CASE hotspot_ID
            ${Prisma.join(cases, ' ')}
            ELSE hotspot_priority
          END
          WHERE deleted = 0 AND status = 1
            AND hotspot_ID IN (${Prisma.join(batch.map(row => row.id))})
        `);
      }
    }, { maxWait: 20000, timeout: 120000 });

    return { ok: true };
  }


 // --------------------------- Soft delete ----------------------------------
  async softDelete(id: number): Promise<{ ok: true }> {
    const exists = await this.prisma.dvi_hotspot_place.findUnique({
      where: { hotspot_ID: id },
      select: { hotspot_ID: true },
    });
    if (!exists) throw new NotFoundException('Hotspot not found');

    await this.prisma.dvi_hotspot_place.update({
      where: { hotspot_ID: id },
      data: { deleted: 1 },
    });

    return { ok: true };
  }

 // --------------------------- Basic getOne ---------------------------------
  async getOne(id: number) {
    const row = await this.prisma.dvi_hotspot_place.findUnique({
      where: { hotspot_ID: id },
    });
    if (!row || row.deleted === 1) throw new NotFoundException('Hotspot not found');
    return row;
  }

 // ======================================================================
 // ============ NEW: Parking Charge CSV Import Flow (PHP parity) =========
 // ======================================================================

 /**
   * Step 1: Parse CSV and stage rows into dvi_tempcsv with csvtype=4, status=1.
   * CSV Columns (two supported layouts):
   *   A) hotspot_name, hotspot_location, vehicle_type_title, parking_charge
   *   B) S.NO, hotspot_name, hotspot_location, vehicle_type_title, parking_charge  ← (your React export)
   * Returns a sessionId to reference in subsequent steps.
   *
   * IMPORTANT: dvi_tempcsv.field1..field4 are STRINGS in DB. We must insert strings.
 */

/**
 * Generate the same parking-charge sample structure used by B2B.
 * One CSV row represents one hotspot + one vehicle type.
 */
async buildParkingChargeSampleCsv(options: { includeActualLocation?: boolean } = {}): Promise<string> {
  const [hotspots, vehicleTypes, parkingCharges] = await Promise.all([
    this.prisma.dvi_hotspot_place.findMany({
      where: {
        status: 1 as any,
        deleted: 0 as any,
      },
      orderBy: {
        hotspot_ID: 'asc',
      },
      select: {
        hotspot_ID: true,
        hotspot_name: true,
        hotspot_location: true,
        hotspot_address: true,
      },
    }),

    this.prisma.dvi_vehicle_type.findMany({
      where: {
        status: 1 as any,
        deleted: 0 as any,
      },
      orderBy: {
        vehicle_type_id: 'asc',
      },
      select: {
        vehicle_type_id: true,
        vehicle_type_title: true,
      },
    }),

    this.prisma.dvi_hotspot_vehicle_parking_charges.findMany({
      where: {
        status: 1 as any,
        deleted: 0 as any,
      },
      orderBy: {
        vehicle_parking_charge_ID: 'asc',
      },
      select: {
        hotspot_id: true,
        vehicle_type_id: true,
        parking_charge: true,
      },
    }),
  ]);

  const chargeByHotspotAndVehicle = new Map<string, string>();

  for (const parking of parkingCharges) {
    const key = `${String(parking.hotspot_id)}:${String(
      parking.vehicle_type_id,
    )}`;

    // Keep the first active record if old duplicate rows already exist.
    if (!chargeByHotspotAndVehicle.has(key)) {
      chargeByHotspotAndVehicle.set(
        key,
        String(parking.parking_charge ?? 0),
      );
    }
  }

  const lines: string[] = [
    [
      'S.NO',
      'Hotspot Name',
      'Hotspot Location',
      'Vehicle Type',
      'Parking Charge',
      ...(options.includeActualLocation ? ['Hotspot Address', 'Hotspot ID'] : []),
    ]
      .map(csvCell)
      .join(','),
  ];

  let serialNumber = 1;

  for (const hotspot of hotspots) {
    for (const vehicleType of vehicleTypes) {
      const key = `${String(hotspot.hotspot_ID)}:${String(
        vehicleType.vehicle_type_id,
      )}`;

      const parkingCharge =
        chargeByHotspotAndVehicle.get(key) ?? '0';

      lines.push(
        [
          serialNumber,
          hotspot.hotspot_name ?? '',
          hotspot.hotspot_location ?? '',
          vehicleType.vehicle_type_title ?? '',
          parkingCharge,
          ...(options.includeActualLocation ? [hotspot.hotspot_address ?? '', hotspot.hotspot_ID] : []),
        ]
          .map(csvCell)
          .join(','),
      );

      serialNumber++;
    }
  }

  return `${lines.join('\r\n')}\r\n`;
}

  async importParkingCsv(csvFilePath: string) {
    const sessionId = crypto.randomBytes(8).toString('hex');

 // Keep values as strings (field4 numeric value stored as string)
    const rows: Array<{
      hotspot_name: string;
      hotspot_location: string;
      vehicle_type_title: string;
      parking_charge: string;
    }> = [];
    const rejectedRows: Array<{
      hotspot_name: string;
      hotspot_location: string;
      vehicle_type_title: string;
      parking_charge: string;
      reason: string;
    }> = [];

    const rl = readline.createInterface({
      input: fs.createReadStream(csvFilePath),
      crlfDelay: Infinity,
    });

    let lineNo = 0;
    let expectedLayout: '4col' | '5col-sno' | null = null;
    for await (const rawLine of rl) {
      let line = (rawLine ?? '').trim();
      if (!line) continue;
 if (line.charCodeAt(0) === 0xfeff) line = line.slice(1); // strip BOM
      lineNo++;

      const cols = parseCsvLine(line).map(csvUnquote);

// Accept both the B2B display headers and the existing snake-case headers.
if (lineNo === 1) {
  const h = cols.map(normalizeParkingCsvHeader);

  const is4 =
    h.length === 4 &&
    h[0] === 'hotspot_name' &&
    h[1] === 'hotspot_location' &&
    h[2] === 'vehicle_type_title' &&
    h[3] === 'parking_charge';

  const is5 =
    h.length === 5 &&
    h[0] === 'sno' &&
    h[1] === 'hotspot_name' &&
    h[2] === 'hotspot_location' &&
    h[3] === 'vehicle_type_title' &&
    h[4] === 'parking_charge';

  if (!is4 && !is5) {
    throw new BadRequestException(
      'Invalid CSV header. Expected S.NO,Hotspot Name,Hotspot Location,Vehicle Type,Parking Charge.',
    );
  }

  expectedLayout = is5 ? '5col-sno' : '4col';
  continue;
}

      if (cols.length < 4) {
        rejectedRows.push({
          hotspot_name: '',
          hotspot_location: '',
          vehicle_type_title: '',
          parking_charge: '',
          reason: `Row ${lineNo}: insufficient columns`,
        });
        continue;
      }

      let idxName = 0, idxLoc = 1, idxType = 2, idxCharge = 3;
      if (expectedLayout === '5col-sno') {
        idxName = 1; idxLoc = 2; idxType = 3; idxCharge = 4;
      }

      const hotspot_name = (cols[idxName] ?? '').trim();
      const hotspot_location = (cols[idxLoc] ?? '').trim();
      const vehicle_type_title = (cols[idxType] ?? '').trim();
      const parking_charge = (cols[idxCharge] ?? '').trim();

      if (!hotspot_name || !hotspot_location || !vehicle_type_title || parking_charge === '') {
        const missing: string[] = [];
        if (!hotspot_name) missing.push('hotspot_name');
        if (!hotspot_location) missing.push('hotspot_location');
        if (!vehicle_type_title) missing.push('vehicle_type_title');
        if (parking_charge === '') missing.push('parking_charge');
        rejectedRows.push({
          hotspot_name,
          hotspot_location,
          vehicle_type_title,
          parking_charge,
          reason: `Row ${lineNo}: missing ${missing.join(', ')}`,
        });
        continue;
      }

      rows.push({
        hotspot_name,
        hotspot_location,
        vehicle_type_title,
        parking_charge,
      });
    }

    for (const r of rows) {
      await this.prisma.dvi_tempcsv.create({
        data: {
 csvtype: 4 as any, // parking charge import
          sessionID: sessionId as any,
 field1: String(r.hotspot_name), // TEXT Hotspot Name
 field2: String(r.hotspot_location), // TEXT Hotspot Location
 field3: String(r.vehicle_type_title), // TEXT Vehicle Type
 field4: String(r.parking_charge), // TEXT Parking Charge
 status: 1 as any, // staged
        } as Prisma.dvi_tempcsvCreateInput,
      });
    }

    for (const r of rejectedRows) {
      await this.prisma.dvi_tempcsv.create({
        data: {
          csvtype: 4 as any,
          sessionID: sessionId as any,
          field1: String(r.hotspot_name || ''),
          field2: String(r.hotspot_location || ''),
          field3: String(r.vehicle_type_title || ''),
          field4: String(r.parking_charge || ''),
          field5: String(r.reason || 'Rejected'),
 status: 3 as any, // rejected
        } as Prisma.dvi_tempcsvCreateInput,
      });
    }

    try { fs.unlinkSync(csvFilePath); } catch {}

    return { sessionId, stagedCount: rows.length, rejectedCount: rejectedRows.length };
  }

 /**
   * Step 2: Read staged rows for preview (status=1, csvtype=4, by sessionId)
 */
  async getParkingTemplist(sessionId: string) {
    const data = await this.prisma.dvi_tempcsv.findMany({
      where: {
        csvtype: 4 as any,
        sessionID: sessionId as any,
        status: { in: [1, 2, 3] as any },
      },
      orderBy: { temp_id: 'asc' },
      select: {
        temp_id: true,
 field1: true, // hotspot_name
 field2: true, // hotspot_location
 field3: true, // vehicle_type_title
 field4: true, // parking_charge (stored as STRING)
 field5: true, // reject reason
        status: true,
      },
    });

    return {
      sessionId,
      rows: data.map((r) => ({
        ...(Number(r.status) === 2
          ? { row_status: 'imported' }
          : Number(r.status) === 1
          ? { row_status: 'staged' }
          : { row_status: 'rejected' }),
        id: Number(r.temp_id),
        hotspot_name: r.field1 ?? '',
        hotspot_location: r.field2 ?? '',
        vehicle_type_title: r.field3 ?? '',
        parking_charge: Number(r.field4 ?? 0), // convert to number for UI
        reason: r.field5 ?? '',
      })),
    };
  }

 /**
   * Step 3: Confirm import
   * - Resolve hotspot (by name + optional location token) and vehicle_type (by title)
   * - Upsert into dvi_hotspot_vehicle_parking_charges (update if exists, else insert)
   * - Mark dvi_tempcsv.status = 2 for imported rows
 */
  async confirmParkingImport(sessionId: string, onlyTempIds?: number[]) {
    const whereTemp: Prisma.dvi_tempcsvWhereInput = {
      csvtype: 4 as any,
      sessionID: sessionId as any,
      status: 1 as any,
    };
    if (onlyTempIds && onlyTempIds.length) {
      whereTemp.temp_id = { in: onlyTempIds as any };
    }

    const temps = await this.prisma.dvi_tempcsv.findMany({
      where: whereTemp,
      orderBy: { temp_id: 'asc' },
    });

    let imported = 0;
    let failed = 0;

    for (const t of temps) {
      const hotspotName = trimStr((t as any).field1);
      const hotspotLocToken = trimStr((t as any).field2);
      const vehTypeTitle = trimStr((t as any).field3);
 const charge = toNumber((t as any).field4); // from STRING

      try {
 // Resolve hotspot
        const hotspot = await this.prisma.dvi_hotspot_place.findFirst({
          where: {
            AND: [
              { hotspot_name: { equals: hotspotName } as any },
              ...(hotspotLocToken
                ? [{ hotspot_location: { contains: hotspotLocToken } as any }]
                : []),
              { status: 1 as any },
              { deleted: 0 as any },
            ] as any,
          },
          select: { hotspot_ID: true },
        });
        if (!hotspot) {
          failed++;
          await this.prisma.dvi_tempcsv.update({
            where: { temp_id: (t as any).temp_id as any },
            data: { status: 3 as any, field5: 'Hotspot not found for name/location' as any },
          });
          continue;
        }

 // Resolve vehicle type
        const vtype = await this.prisma.dvi_vehicle_type.findFirst({
          where: {
            vehicle_type_title: { equals: vehTypeTitle } as any,
            status: 1 as any,
            deleted: 0 as any,
          },
          select: { vehicle_type_id: true },
        });
        if (!vtype) {
          failed++;
          await this.prisma.dvi_tempcsv.update({
            where: { temp_id: (t as any).temp_id as any },
            data: { status: 3 as any, field5: 'Vehicle type not found' as any },
          });
          continue;
        }

 // If a record exists for (hotspot_id, vehicle_type_id) -> UPDATE else INSERT
        const existing = await this.prisma.dvi_hotspot_vehicle_parking_charges.findFirst({
          where: {
            AND: [
              { hotspot_id: hotspot.hotspot_ID as any },
              { vehicle_type_id: vtype.vehicle_type_id as any },
              { status: 1 as any },
              { deleted: 0 as any },
            ] as any,
          },
          select: { vehicle_parking_charge_ID: true },
        });

        if (existing) {
          await this.prisma.dvi_hotspot_vehicle_parking_charges.update({
            where: { vehicle_parking_charge_ID: existing.vehicle_parking_charge_ID as any },
            data: {
              hotspot_id: hotspot.hotspot_ID as any,
              vehicle_type_id: vtype.vehicle_type_id as any,
              parking_charge: charge as any,
            } as any,
          });
        } else {
          await this.prisma.dvi_hotspot_vehicle_parking_charges.create({
            data: {
              hotspot_id: hotspot.hotspot_ID as any,
              vehicle_type_id: vtype.vehicle_type_id as any,
              parking_charge: charge as any,
              status: 1 as any,
              deleted: 0 as any,
            } as any,
          });
        }

 // Mark temp row as imported (status=2)
        await this.prisma.dvi_tempcsv.update({
          where: { temp_id: (t as any).temp_id as any },
          data: { status: 2 as any },
        });

        imported++;
      } catch {
        failed++;
        try {
          await this.prisma.dvi_tempcsv.update({
            where: { temp_id: (t as any).temp_id as any },
            data: { status: 3 as any, field5: 'Unexpected import error' as any },
          });
        } catch {
 // ignore secondary update failure
        }
      }
    }

    const total = temps.length;
    return { sessionId, total, imported, failed };
  }

 // ======================================================================
 // Parking Charge Records: list, update/insert and soft delete
 // ======================================================================
  async getParkingChargeRecords(params: {
    page?: number;
    pageSize?: number;
    hotspotId?: number;
    vehicleTypeId?: number;
    hotspotIds?: number[];
    vehicleTypeIds?: number[];
  }) {
    const requestedPage = Math.max(1, Number(params.page || 1));
    const pageSize = Math.max(1, Math.min(100, Number(params.pageSize || 25)));
    const normalizeIds = (
      plural: number[] | undefined,
      singular: number | undefined,
      label: string,
    ): number[] => {
      const values = plural ?? (singular === undefined ? [] : [singular]);
      if (
        !Array.isArray(values) ||
        values.length > 5 ||
        values.some((id) => !Number.isSafeInteger(id) || id <= 0)
      ) {
        throw new BadRequestException(label + ' allows up to five positive integer IDs');
      }
      return [...new Set(values)];
    };
    const hotspotIds = normalizeIds(params.hotspotIds, params.hotspotId, 'hotspotIds');
    const vehicleTypeIds = normalizeIds(
      params.vehicleTypeIds, params.vehicleTypeId, 'vehicleTypeIds',
    );

    const [allHotspots, allVehicleTypes] = await Promise.all([
      this.prisma.dvi_hotspot_place.findMany({
        where: { status: 1 as any, deleted: 0 as any },
        orderBy: [{ hotspot_name: 'asc' }, { hotspot_ID: 'asc' }],
        select: {
          hotspot_ID: true,
          hotspot_name: true,
          hotspot_location: true,
        },
      }),
      this.prisma.dvi_vehicle_type.findMany({
        where: { status: 1 as any, deleted: 0 as any },
        orderBy: [{ vehicle_type_title: 'asc' }, { vehicle_type_id: 'asc' }],
        select: {
          vehicle_type_id: true,
          vehicle_type_title: true,
        },
      }),
    ]);

    const hotspots = hotspotIds.length
      ? allHotspots.filter((row) => hotspotIds.includes(Number(row.hotspot_ID)))
      : allHotspots;
    const vehicleTypes = vehicleTypeIds.length
      ? allVehicleTypes.filter((row) =>
          vehicleTypeIds.includes(Number(row.vehicle_type_id)),
        )
      : allVehicleTypes;

    const total = hotspots.length * vehicleTypes.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(requestedPage, totalPages);
    const start = (page - 1) * pageSize;
    const end = Math.min(total, start + pageSize);

    const combinations: Array<{
      hotspotId: number;
      hotspotName: string;
      location: string;
      vehicleTypeId: number;
      vehicleType: string;
    }> = [];

    if (vehicleTypes.length > 0) {
      for (let index = start; index < end; index++) {
        const hotspotIndex = Math.floor(index / vehicleTypes.length);
        const vehicleIndex = index % vehicleTypes.length;
        const hotspot = hotspots[hotspotIndex];
        const vehicleType = vehicleTypes[vehicleIndex];
        if (!hotspot || !vehicleType) continue;

        combinations.push({
          hotspotId: Number(hotspot.hotspot_ID),
          hotspotName: String(hotspot.hotspot_name || ''),
          location: splitPipeToArray(hotspot.hotspot_location).join(', '),
          vehicleTypeId: Number(vehicleType.vehicle_type_id),
          vehicleType: String(vehicleType.vehicle_type_title || ''),
        });
      }
    }

    const combinationHotspotIds = Array.from(
      new Set(combinations.map((row) => row.hotspotId)),
    );
    const combinationVehicleTypeIds = Array.from(
      new Set(combinations.map((row) => row.vehicleTypeId)),
    );

    const existingRows = combinations.length
      ? await this.prisma.dvi_hotspot_vehicle_parking_charges.findMany({
          where: {
            hotspot_id: { in: combinationHotspotIds as any },
            vehicle_type_id: { in: combinationVehicleTypeIds as any },
            status: 1 as any,
            deleted: 0 as any,
          },
          orderBy: { vehicle_parking_charge_ID: 'asc' },
          select: {
            vehicle_parking_charge_ID: true,
            hotspot_id: true,
            vehicle_type_id: true,
            parking_charge: true,
          },
        })
      : [];

    const existingByPair = new Map<string, (typeof existingRows)[number]>();
    for (const row of existingRows) {
      const key = `${Number(row.hotspot_id)}:${Number(row.vehicle_type_id)}`;
      if (!existingByPair.has(key)) existingByPair.set(key, row);
    }

    return {
      page,
      pageSize,
      total,
      totalPages,
      rows: combinations.map((combination) => {
        const existing = existingByPair.get(
          `${combination.hotspotId}:${combination.vehicleTypeId}`,
        );
        return {
          id: existing ? Number(existing.vehicle_parking_charge_ID) : null,
          hotspotId: combination.hotspotId,
          hotspotName: combination.hotspotName,
          location: combination.location,
          vehicleTypeId: combination.vehicleTypeId,
          vehicleType: combination.vehicleType,
          parkingCharge: existing ? Number(existing.parking_charge ?? 0) : 0,
        };
      }),
      options: {
        hotspots: allHotspots.map((row) => ({
          id: Number(row.hotspot_ID),
          name: String(row.hotspot_name || ''),
        })),
        vehicleTypes: allVehicleTypes.map((row) => ({
          id: Number(row.vehicle_type_id),
          name: String(row.vehicle_type_title || ''),
        })),
      },
    };
  }

  async updateParkingChargeRecords(
    inputRows: Array<{
      hotspotId: number;
      vehicleTypeId: number;
      parkingCharge: number;
    }>,
  ) {
    if (!Array.isArray(inputRows) || inputRows.length === 0) {
      throw new BadRequestException('At least one parking charge row is required');
    }

    const rowsByPair = new Map<
      string,
      { hotspotId: number; vehicleTypeId: number; parkingCharge: number }
    >();

    for (const input of inputRows) {
      const hotspotId = Number(input?.hotspotId);
      const vehicleTypeId = Number(input?.vehicleTypeId);
      const parkingCharge = Number(input?.parkingCharge);
      if (
        !Number.isInteger(hotspotId) ||
        hotspotId <= 0 ||
        !Number.isInteger(vehicleTypeId) ||
        vehicleTypeId <= 0 ||
        !Number.isFinite(parkingCharge) ||
        parkingCharge < 0
      ) {
        throw new BadRequestException('Invalid parking charge row');
      }
      rowsByPair.set(`${hotspotId}:${vehicleTypeId}`, {
        hotspotId,
        vehicleTypeId,
        parkingCharge,
      });
    }

    const rows = Array.from(rowsByPair.values());
    const hotspotIds = Array.from(new Set(rows.map((row) => row.hotspotId)));
    const vehicleTypeIds = Array.from(
      new Set(rows.map((row) => row.vehicleTypeId)),
    );

    const [hotspots, vehicleTypes] = await Promise.all([
      this.prisma.dvi_hotspot_place.findMany({
        where: {
          hotspot_ID: { in: hotspotIds as any },
          status: 1 as any,
          deleted: 0 as any,
        },
        select: { hotspot_ID: true },
      }),
      this.prisma.dvi_vehicle_type.findMany({
        where: {
          vehicle_type_id: { in: vehicleTypeIds as any },
          status: 1 as any,
          deleted: 0 as any,
        },
        select: { vehicle_type_id: true },
      }),
    ]);

    if (hotspots.length !== hotspotIds.length) {
      throw new BadRequestException('One or more hotspots are invalid');
    }
    if (vehicleTypes.length !== vehicleTypeIds.length) {
      throw new BadRequestException('One or more vehicle types are invalid');
    }

    await this.prisma.$transaction(async (tx) => {
      for (const row of rows) {
        const existing = await tx.dvi_hotspot_vehicle_parking_charges.findFirst({
          where: {
            hotspot_id: row.hotspotId as any,
            vehicle_type_id: row.vehicleTypeId as any,
          },
          orderBy: { vehicle_parking_charge_ID: 'asc' },
          select: { vehicle_parking_charge_ID: true },
        });

        if (existing) {
          await tx.dvi_hotspot_vehicle_parking_charges.update({
            where: {
              vehicle_parking_charge_ID:
                existing.vehicle_parking_charge_ID as any,
            },
            data: {
              parking_charge: row.parkingCharge as any,
              status: 1 as any,
              deleted: 0 as any,
            },
          });
        } else {
          await tx.dvi_hotspot_vehicle_parking_charges.create({
            data: {
              hotspot_id: row.hotspotId as any,
              vehicle_type_id: row.vehicleTypeId as any,
              parking_charge: row.parkingCharge as any,
              status: 1 as any,
              deleted: 0 as any,
            } as any,
          });
        }
      }
    });

    return { ok: true, updated: rows.length };
  }

  async deleteParkingChargeRecord(id: number) {
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('Invalid parking charge id');
    }

    const existing = await this.prisma.dvi_hotspot_vehicle_parking_charges.findUnique({
      where: { vehicle_parking_charge_ID: id as any },
      select: { vehicle_parking_charge_ID: true },
    });
    if (!existing) throw new NotFoundException('Parking charge record not found');

    await this.prisma.dvi_hotspot_vehicle_parking_charges.update({
      where: { vehicle_parking_charge_ID: id as any },
      data: { status: 0 as any, deleted: 1 as any },
    });

    return { ok: true };
  }

 // ======================================================================
 // NEW: Availability helper find hotspots open at a given day/time/location
 // ======================================================================
 /**
   * Find hotspots that are OPEN at a specific time and (optionally) location.
   *
   * @param params.location  Optional location keyword; matches inside hotspot_location pipe list
   * @param params.datetime  ISO string like "2025-06-30T14:00:00+05:30" (preferred)
   * @param params.day       Optional: 0..6 (Mon..Sun) or "monday".."sunday"
   * @param params.time      Optional: "HH:mm" (24h). If datetime is given, time is derived from it.
   * @param params.limit     Optional: max results (default 100)
   * @param params.includeGallery Optional: include first gallery image url
 */
  async findOpenAt(params: {
    location?: string;
    datetime?: string;
    day?: number | string;
    time?: string;
    limit?: number;
    includeGallery?: boolean;
  }) {
    const limit = Math.max(1, Math.min(500, params.limit ?? 100));

 // Resolve day/time
    let dayInt: number | null = null;
    let hhmm: string | null = null;

    if (params.datetime) {
      const dt = new Date(params.datetime);
      if (!Number.isFinite(dt.getTime())) {
        throw new BadRequestException('Invalid datetime');
      }
 // JS: 0=Sun..6=Sat -> DB: 0=Mon..6=Sun
 const js = dt.getDay(); // 0..6
      dayInt = js === 0 ? 6 : js - 1;
      hhmm = `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
    }

    if (params.day != null) {
      if (typeof params.day === 'number') {
        if (params.day < 0 || params.day > 6) throw new BadRequestException('day must be 0..6 (Mon..Sun)');
        dayInt = params.day;
      } else {
        const d = DAY_NAME_TO_INT[String(params.day).toLowerCase().trim()];
        if (d == null) throw new BadRequestException('day must be 0..6 or weekday name');
        dayInt = d;
      }
    }

    if (params.time) {
      if (!/^\d{1,2}:\d{2}$/.test(params.time)) throw new BadRequestException('time must be HH:mm');
      hhmm = params.time;
    }

    if (dayInt == null || !hhmm) {
      throw new BadRequestException('Provide either a valid datetime OR both day and time');
    }

    const tAsUtc = hhmmToUTCDate(hhmm);
    if (!tAsUtc) throw new BadRequestException('Invalid HH:mm');

 // Step 1: find timing rows matching "open at this time" for that day
    const timingRows = await this.prisma.dvi_hotspot_timing.findMany({
      where: {
        hotspot_timing_day: dayInt as any,
        status: 1 as any,
        deleted: 0 as any,
        OR: [
          { hotspot_open_all_time: 1 as any },
          {
            AND: [
              { hotspot_closed: 0 as any },
              { hotspot_start_time: { lte: tAsUtc as any } as any },
              { hotspot_end_time: { gte: tAsUtc as any } as any },
            ] as any,
          },
        ],
      },
      select: {
        hotspot_ID: true,
      },
    });

    const ids = Array.from(new Set((timingRows as any[]).map((r) => Number(r.hotspot_ID)).filter(Boolean)));
    if (ids.length === 0) return { data: [] };

 // Step 2: optional location filter (pipe-separated field contains token)
    const locationToken = (params.location ?? '').trim();
    const placeWhere: Prisma.dvi_hotspot_placeWhereInput = {
      hotspot_ID: { in: ids } as any,
      status: 1,
      deleted: 0,
    };
    if (locationToken) {
 // Keep it simple: contains() over the pipe field.
      placeWhere.hotspot_location = { contains: locationToken } as any;
    }

    const places = await this.prisma.dvi_hotspot_place.findMany({
      where: placeWhere,
      orderBy: [{ hotspot_priority: 'asc' }, { hotspot_name: 'asc' }],
      take: limit,
      select: {
        hotspot_ID: true,
        hotspot_name: true,
        hotspot_priority: true,
        hotspot_location: true,
        hotspot_address: true,
        hotspot_landmark: true,
        hotspot_latitude: true,
        hotspot_longitude: true,
      },
    });

    if (places.length === 0) return { data: [] };

 // Optional: include first gallery image URL
    let firstImgById: Record<number, string> = {};
    if (params.includeGallery) {
      const g = await this.prisma.dvi_hotspot_gallery_details.findMany({
        where: { hotspot_ID: { in: places.map((p) => p.hotspot_ID) } as any, status: 1 as any, deleted: 0 as any },
        orderBy: [{ hotspot_gallery_details_id: 'asc' }],
        select: { hotspot_ID: true, hotspot_gallery_name: true },
      });
      firstImgById = {};
      for (const row of g) {
        const id = row.hotspot_ID as unknown as number;
        const fileName = (row.hotspot_gallery_name ?? '').toString();
        const url = buildImageUrl(fileName);
        if (!firstImgById[id] && url) firstImgById[id] = url;
      }
    }

    const data = places.map((p) => ({
      id: p.hotspot_ID,
      name: p.hotspot_name ?? '',
      priority: p.hotspot_priority ?? 0,
      locations: splitPipeToArray(p.hotspot_location ?? ''),
      address: (p as any).hotspot_address ?? null,
      landmark: (p as any).hotspot_landmark ?? null,
      lat: (p as any).hotspot_latitude ?? null,
      lng: (p as any).hotspot_longitude ?? null,
      photo_url: firstImgById[p.hotspot_ID as unknown as number] ?? '',
    }));

    return { data, at: { day: dayInt, time: hhmm } };
  }
}
