import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { approvalHash, approvalSmartAddEnabled } from './itinerary-approval-state';
import { destinationJson } from './destination-intelligence.service';

export const globalDefaults = { create: true, edit: true, showPreview: true, recordReasons: true,
  flexibleLunch: true, earliestLunch: 720, latestLunch: 900 };
export const placeDefaults = { importance: 0, preferredDay: 'any', preferredTime: 'any',
  lastEntry: null as number | null, bookingRequired: false, approach: false };
export type TripSettings = typeof globalDefaults;
export type PlaceSettings = typeof placeDefaults;
const kind = 'trip-setting';
const key = (id?: number) => id ? 'hotspot-' + id : 'global';
const integer = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
export function parseSettings(body: unknown, id?: number) {
  const defaults = id ? placeDefaults : globalDefaults;
  const reject = () => { throw new BadRequestException('Check the planning settings and time range.'); };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return reject();
  const data = body as Record<string, unknown>;
  if (Object.keys(data).length !== Object.keys(defaults).length ||
      Object.entries(defaults).some(([k,v]) => !Object.prototype.hasOwnProperty.call(data,k) || (v !== null && typeof data[k] !== typeof v))) return reject();
  if (id) {
    if (!integer(data.importance,0,100) || !['any','arrival','local','departure'].includes(String(data.preferredDay)) ||
      !['any','morning','evening'].includes(String(data.preferredTime)) ||
      (data.lastEntry !== null && !integer(data.lastEntry,0,1439))) return reject();
  } else if (!integer(data.earliestLunch,720,900) || !integer(data.latestLunch,720,900) ||
      Number(data.earliestLunch) > Number(data.latestLunch)) return reject();
  return data;
}

// Versioned configuration uses the same append-only audit trail as destination reviews.
export async function tripSettings(db: Prisma.TransactionClient, actor?: number, id?: number, body?: unknown) {
  if (!approvalSmartAddEnabled()) throw new NotFoundException();
  if (id !== undefined && !integer(id,1,2147483647)) throw new BadRequestException('Invalid hotspot.');
  const scope = key(id);
  if (actor !== undefined) {
    if (!actor) throw new ForbiddenException();
    const value = parseSettings(body,id);
    if (id && !await db.dvi_hotspot_place.count({ where: { hotspot_ID: id, deleted: 0 } })) throw new NotFoundException();
    await db.dvi_destination_planning_runs.create({ data: { kind, scope, actor_id: actor,
      context_hash: approvalHash(value), result: destinationJson(value) } });
    return value;
  }
  const row = await db.dvi_destination_planning_runs.findFirst({ where: { kind, scope }, orderBy: { id: 'desc' }, select: { result:true } });
  return row?.result ?? (id ? placeDefaults : globalDefaults);
}

export async function loadSettings(db: Prisma.TransactionClient) {
  const rows = await db.dvi_destination_planning_runs.findMany({ where: { kind }, orderBy: { id:'desc' },
    distinct: ['scope'], select: { scope:true, result:true } });
  const places = new Map<number,PlaceSettings>();
  let settings = globalDefaults;
  for (const row of rows) {
    if (row.scope === 'global') settings = row.result as unknown as TripSettings;
    else places.set(Number(row.scope.slice(8)),row.result as unknown as PlaceSettings);
  }
  return { places, settings };
}
