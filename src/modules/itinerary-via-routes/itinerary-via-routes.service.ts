// FILE: src/modules/itinerary-via-routes/itinerary-via-routes.service.ts

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { CheckDistanceLimitDto } from './dto/check-distance-limit.dto';
import { AddViaRouteDto } from './dto/add-via-route.dto';
import { previewViaRoadOrder, viaNameKey, viaPoint } from './via-road-order';

type DistanceCheckResponse =
  | {
      success: true;
      data: {
        total_km: number;
        rounded_total_km: number;
        limit_km: number | null;
        within_limit: true;
      };
    }
  | {
      success: false;
      code?: string;
      errors: { result_error: string };
      data?: {
        total_km: number;
        rounded_total_km: number;
        limit_km: number | null;
        within_limit: false;
      };
    };

type AddViaRouteResponse =
  | { success: true; i_result?: boolean; u_result?: boolean }
  | { success: false; errors: Record<string, any> };

@Injectable()
export class ItineraryViaRoutesService {
  constructor(private readonly prisma: PrismaService) {}

 // -------------------------------------------------------------------------
 // Helpers
 // -------------------------------------------------------------------------

  private toRad(value: number): number {
    return (value * Math.PI) / 180;
  }

 /**
   * Haversine distance between two lat/long pairs in KM.
 */
  private haversineDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
 const R = 6371; // Earth radius in km
    const dLat = this.toRad(lat2 - lat1);
 // FIX: use lon2 - lon1 (bug was lat2 - lon1)
    const dLon = this.toRad(lon2 - lon1);

    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(this.toRad(lat1)) *
        Math.cos(this.toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

private toCoords(latValue: any, lonValue: any) {
  if (latValue == null || lonValue == null) return null;

  const lat = Number(latValue);
  const lon = Number(lonValue);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return null;
  }

  return { lat, lon };
}

  private parseRequestedViaIds(viaRouteIds: (number | string)[]) {
    const requestedIds = (viaRouteIds || []).map((value) => {
      const text = String(value ?? '').trim();
      if (!/^\d+$/.test(text)) return null;
      const valueAsBigInt = BigInt(text);
      if (valueAsBigInt > 9223372036854775807n) return null;
      return { key: text, value: valueAsBigInt };
    });

    if (requestedIds.some((id) => id === null)) return null;
    return requestedIds as { key: string; value: bigint }[];
  }

  private async getItineraryDistanceLimit(): Promise<number | null> {
    const row = await this.prisma.dvi_global_settings.findFirst({
      where: {
        deleted: 0,
        status: 1,
      },
      select: {
        itinerary_distance_limit: true,
      },
    });

    if (!row || row.itinerary_distance_limit == null) return null;
    return Number(row.itinerary_distance_limit);
  }

 // -------------------------------------------------------------------------
 // 1) check_distance_limit
 // -------------------------------------------------------------------------

  /** Resolve both directions, retaining the requested direction for road measurements. */
  private async corridor(source: string, destination: string) {
    const select = { location_ID: true, source_city_id: true, destination_city_id: true,
      source_location_lattitude: true, source_location_longitude: true,
      destination_location_lattitude: true, destination_location_longitude: true } as const;
    const lookup = (from: string, to: string) => this.prisma.dvi_stored_locations.findMany({
      where: { source_location: from, destination_location: to, status: 1, deleted: 0 },
      orderBy: { location_ID: 'asc' }, select,
    });
    const directRows = await lookup(source, destination);
    const reverseRows = source === destination ? [] : await lookup(destination, source);
    type Route = (typeof directRows)[number];
    const orient = (row: Route): Route => ({ ...row,
      source_city_id: row.destination_city_id,
      destination_city_id: row.source_city_id,
      source_location_lattitude: row.destination_location_lattitude,
      source_location_longitude: row.destination_location_longitude,
      destination_location_lattitude: row.source_location_lattitude,
      destination_location_longitude: row.source_location_longitude });
    const direct = directRows[0] ?? null;
    const reverse = reverseRows[0] ?? null;
    const parent = direct ?? (reverse ? orient(reverse) : null);
    const compatible = (row: Route) => {
      if (!parent) return false;
      if (row.location_ID === parent.location_ID) return true;
      const coords = (r: Route) => [r.source_location_lattitude, r.source_location_longitude,
        r.destination_location_lattitude, r.destination_location_longitude];
      const base = coords(parent);
      return row.source_city_id === parent.source_city_id &&
        row.destination_city_id === parent.destination_city_id &&
        coords(row).every((v, i) => v.trim() !== '' && base[i].trim() !== '' &&
          Number.isFinite(Number(v)) && Number(v) === Number(base[i]));
    };
    const directIds = directRows.filter(compatible).map(row => row.location_ID);
    const reverseIds = reverseRows.filter(row => compatible(orient(row))).map(row => row.location_ID);
    return { parent, directIds, ids: [...directIds, ...reverseIds] };
  }

  /** Read-only optimization of selected stops for this exact master corridor. */
  async previewViaOrder(dto: CheckDistanceLimitDto) {
    try {
      const source = String(dto.source ?? '').trim();
      const destination = String(dto.destination ?? '').trim();
      const ids = this.parseRequestedViaIds(dto.via_routes);
      if (!source || !destination || !ids?.length || ids.length > 25 ||
          ids.some(id => id.value <= 0n || id.value > 2147483647n) ||
          new Set(ids.map(id => id.value.toString())).size !== ids.length) {
        throw new Error('Select unique, valid Via Routes (maximum 25).');
      }
      const { parent, ids: corridorIds } = await this.corridor(source, destination);
      if (!parent) throw new Error('The stored Source → Destination route is unavailable.');
      const records = await this.prisma.dvi_stored_location_via_routes.findMany({
        where: { location_id: { in: corridorIds }, via_route_location_ID: { in: ids.map(id => id.value) }, status: 1, deleted: 0 },
        select: { via_route_location_ID: true, via_route_location: true,
          via_route_location_lattitude: true, via_route_location_longitude: true },
      });
      const ordered = ids.map(id => records.find(row => row.via_route_location_ID === id.value));
      if (ordered.some(row => !row?.via_route_location?.trim())) throw new Error('A selected Via Route does not belong to this route.');
      const names = ordered.map(row => viaNameKey(row!.via_route_location));
      if (new Set(names).size !== names.length) throw new Error('Duplicate Via Routes are not allowed.');
      const result = await previewViaRoadOrder([
        viaPoint(parent.source_location_lattitude, parent.source_location_longitude),
        ...ordered.map(row => viaPoint(row!.via_route_location_lattitude, row!.via_route_location_longitude)),
        viaPoint(parent.destination_location_lattitude, parent.destination_location_longitude),
      ]);
      const configured = await this.getItineraryDistanceLimit();
      const limit = configured != null && Number.isFinite(configured) && configured > 0 ? Math.min(450, configured) : 450;
      if (result.totalKm > limit) return { success: false, errors: { result_error: `Selected Via Routes total ${result.totalKm.toFixed(1)} km, exceeding the ${limit} km daily limit.` } };
      return { success: true, data: {
        via_route_ids: result.order.map(i => ids[i - 1].value.toString()),
        total_km: result.totalKm, original_km: result.originalKm,
        exact_matrix: result.exactMatrix, distance_source: 'osrm',
      } };
    } catch (error) {
      // Avoid leaking database/provider internals into the popup.
      console.warn('[ViaRouteOrder] preview unavailable', error instanceof Error ? error.message : 'Unknown error');
      return { success: false, errors: { result_error: 'Verified road distance or Via Route selection is unavailable. Review the selected locations and retry.' } };
    }
  }

  async checkDistanceLimit(
    dto: CheckDistanceLimitDto,
  ): Promise<DistanceCheckResponse> {
    const source = String(dto.source || '').trim();
    const destination = String(dto.destination || '').trim();
    const requestedViaIds = this.parseRequestedViaIds(dto.via_routes);

    if (!source || !destination || !requestedViaIds?.length) {
      return {
        success: false,
        code: 'INVALID_VIA_ROUTE',
        errors: {
          result_error: 'One or more selected via routes are invalid for this route.',
        },
      };
    }

    const { parent: parentRoute, directIds, ids: corridorIds } = await this.corridor(source, destination);

    const sourceCoords = this.toCoords(
      parentRoute?.source_location_lattitude,
      parentRoute?.source_location_longitude,
    );
    const destinationCoords = this.toCoords(
      parentRoute?.destination_location_lattitude,
      parentRoute?.destination_location_longitude,
    );

    if (!parentRoute || !sourceCoords || !destinationCoords) {
      return {
        success: false,
        code: 'INVALID_ROUTE',
        errors: {
          result_error: 'Unable to resolve source / destination coordinates',
        },
      };
    }

    const viaRows = await this.prisma.dvi_stored_location_via_routes.findMany({
      where: {
        via_route_location_ID: {
          in: requestedViaIds.map((id) => id.value),
        },
        location_id: { in: corridorIds },
        status: 1,
        deleted: 0,
      },
      select: {
        via_route_location_ID: true,
        location_id: true,
        via_route_location: true,
        via_route_location_lattitude: true,
        via_route_location_longitude: true,
      },
    });

    const viaById = new Map(
      viaRows.map((row) => [row.via_route_location_ID.toString(), row]),
    );
    const orderedViaRows = requestedViaIds.map((id) => viaById.get(id.key));

    if (orderedViaRows.some((row) => !row)) {
      return {
        success: false,
        code: 'INVALID_VIA_ROUTE',
        errors: {
          result_error: 'One or more selected via routes are invalid for this route.',
        },
      };
    }

    const viaCoords = orderedViaRows.map((row) =>
      this.toCoords(
        row!.via_route_location_lattitude,
        row!.via_route_location_longitude,
      ),
    );

    if (viaCoords.some((coords) => !coords)) {
      return {
        success: false,
        code: 'INVALID_VIA_ROUTE',
        errors: {
          result_error: 'One or more selected via routes have invalid coordinates.',
        },
      };
    }

    let cumulative = 0;

 // 1) Source -> first via
    if (viaCoords.length > 0) {
      const first = viaCoords[0]!;
      cumulative += this.haversineDistance(
        sourceCoords.lat,
        sourceCoords.lon,
        first.lat,
        first.lon,
      );
    }

 // 2) Via[i] -> Via[i+1]
    for (let i = 0; i < viaCoords.length - 1; i++) {
      const curr = viaCoords[i]!;
      const next = viaCoords[i + 1]!;
      cumulative += this.haversineDistance(
        curr.lat,
        curr.lon,
        next.lat,
        next.lon,
      );
    }

 // 3) Last via -> destination
    if (viaCoords.length > 0) {
      const last = viaCoords[viaCoords.length - 1]!;
      cumulative += this.haversineDistance(
        last.lat,
        last.lon,
        destinationCoords.lat,
        destinationCoords.lon,
      );
    }

    let rawTotalKm = cumulative;
    const usesReverse = orderedViaRows.some(row => !directIds.includes(row!.location_id));
    if (usesReverse) {
      try {
        const measured = await previewViaRoadOrder([
          viaPoint(sourceCoords.lat, sourceCoords.lon),
          ...viaCoords.map(point => viaPoint(point!.lat, point!.lon)),
          viaPoint(destinationCoords.lat, destinationCoords.lon),
        ]);
        rawTotalKm = measured.originalKm;
      } catch {
        return { success: false, code: 'INVALID_ROUTE', errors: {
          result_error: 'Verified road distance for the reverse Via Route is unavailable.' } };
      }
    }
    const roundedTotalKm = Math.round(rawTotalKm);

    const configured = await this.getItineraryDistanceLimit();
    const limit = usesReverse ? Math.min(450, configured != null && configured > 0 ? configured : 450) : configured;
    const data = {
      total_km: Number(rawTotalKm.toFixed(2)),
      rounded_total_km: roundedTotalKm,
      limit_km: limit,
    };

    if (limit == null) {
 // If no limit is configured, consider it a success.
      return { success: true, data: { ...data, within_limit: true } };
    }

    if (rawTotalKm < 0) {
      return {
        success: false,
        errors: { result_error: 'Unable to Add Via Route !!!' },
        data: { ...data, within_limit: false },
      };
    }

    if ((usesReverse ? rawTotalKm : roundedTotalKm) > limit) {
      return {
        success: false,
        code: 'DISTANCE_LIMIT_EXCEEDED',
        errors: { result_error: 'Distance KM Limit Exceeded !!!' },
        data: { ...data, within_limit: false },
      };
    }

    return { success: true, data: { ...data, within_limit: true } };
  }

 // -------------------------------------------------------------------------
 // 2) add_via_route
 // -------------------------------------------------------------------------

  private parseRouteDate(input: string): Date | null {
 // expects dd/mm/yyyy
    if (!input) return null;
    const parts = input.split('/');
    if (parts.length !== 3) return null;
    const [dStr, mStr, yStr] = parts;
    const d = Number(dStr);
    const m = Number(mStr);
    const y = Number(yStr);
    if (!d || !m || !y) return null;
    return new Date(y, m - 1, d);
  }

// REPLACE the whole addViaRoute method in itinerary-via-routes.service.ts
async addViaRoute(dto: AddViaRouteDto): Promise<AddViaRouteResponse> {
  const routeDate = this.parseRouteDate(dto.hidden_route_date);

 // These are Int in Prisma model, so use number (NOT BigInt)
  const itineraryRouteId =
    dto.itinerary_route_ID != null && dto.itinerary_route_ID !== ''
      ? Number(dto.itinerary_route_ID)
      : null;
  const itineraryPlanId =
    dto.itinerary_plan_ID != null && dto.itinerary_plan_ID !== ''
      ? Number(dto.itinerary_plan_ID)
      : null;

 // 1) Build a "segment" filter for this leg (plan+route OR session+source+dest)
  const segmentWhere: any = {
    deleted: 0,
    status: 1,
  };

  if (itineraryPlanId != null) {
    segmentWhere.itinerary_plan_ID = itineraryPlanId;
  }
  if (itineraryRouteId != null) {
    segmentWhere.itinerary_route_ID = itineraryRouteId;
  }

 // New / unsaved itinerary we only have session + locations
  if (itineraryPlanId == null && itineraryRouteId == null) {
    if (dto.itinerary_session_id) {
      segmentWhere.itinerary_session_id = dto.itinerary_session_id;
    }
    if (dto.hidden_source_location) {
      segmentWhere.source_location = dto.hidden_source_location;
    }
    if (dto.hidden_destination_location) {
      segmentWhere.destination_location = dto.hidden_destination_location;
    }
  }

  const hasSegmentKey =
    Object.keys(segmentWhere).filter(
      (k) => k !== 'deleted' && k !== 'status',
    ).length > 0;

 // 2) Soft-delete ALL existing via routes for this leg
 // This makes the API behave like "replace the set" (same as PHP UI).
  if (hasSegmentKey) {
    await this.prisma.dvi_itinerary_via_route_details.updateMany({
      where: segmentWhere,
      data: { deleted: 1 },
    });
  }

 // 3) If user cleared all via routes, we're done after delete.
  if (!dto.via_route_location || dto.via_route_location.length === 0) {
    return {
      success: true,
    };
  }

  let anyInsert = false;

 // 4) Insert the current selection as fresh rows
  for (let index = 0; index < dto.via_route_location.length; index++) {
    const viaLocationIdRaw = dto.via_route_location[index];

 // For dvi_itinerary_via_route_details (Int)
    const viaLocationId = Number(viaLocationIdRaw);

 // For dvi_stored_location_via_routes (BigInt)
    const viaLocationIdBigInt = BigInt(viaLocationIdRaw);

 // Look up human-readable location name from via-routes table
    const viaRow =
      await this.prisma.dvi_stored_location_via_routes.findUnique({
        where: {
 // this model's PK is BigInt, so we use the BigInt version
          via_route_location_ID: viaLocationIdBigInt,
        },
        select: {
          via_route_location: true,
        },
      });

    const viaLocationName = viaRow?.via_route_location ?? '';

    const baseData: any = {
      itinerary_route_date: routeDate,
      source_location: dto.hidden_source_location,
      destination_location: dto.hidden_destination_location,
 // Int field use number
      itinerary_via_location_ID: viaLocationId,
      itinerary_via_location_name: viaLocationName,
      itinerary_session_id: dto.itinerary_session_id ?? null,
      createdby:
        dto.createdby != null && dto.createdby !== ''
 ? Number(dto.createdby) // Int in model
          : null,
      status: 1,
      deleted: 0,
    };

    if (itineraryRouteId != null) {
      baseData.itinerary_route_ID = itineraryRouteId;
    }
    if (itineraryPlanId != null) {
      baseData.itinerary_plan_ID = itineraryPlanId;
    }

    await this.prisma.dvi_itinerary_via_route_details.create({
      data: baseData,
    });
    anyInsert = true;
  }

  return {
    success: true,
    i_result: anyInsert || undefined,
  };
}

 // -------------------------------------------------------------------------
 // 3) FORM DATA (equivalent of ajax_latest_itineary_via_route_form.php?type=show_form)
 // -------------------------------------------------------------------------

 /**
   * Returns the data required for the React ViaRouteDialog:
   *  - dropdown options (via routes **for this source/destination pair**)
   *  - existing via routes for this segment (if any)
   *
   * This mimics PHP getSTOREDLOCATION_VIAROUTE_DROPDOWN by:
   *   1) finding `location_ID` in dvi_stored_locations
   *   2) filtering dvi_stored_location_via_routes by that `location_id`
 */
// -------------------------------------------------------------------------
// 3) FORM DATA (equivalent of ajax_latest_itineary_via_route_form.php?type=show_form)
// -------------------------------------------------------------------------
async getForm(query: any) {
  const source = (query.source || query.selected_source_location || '').trim();
  const destination = (
    query.destination ||
    query.selected_next_visiting_location ||
    ''
  ).trim();

 // "0" should behave as "no id" (same as PHP)
  const itinerary_plan_ID =
    query.itinerary_plan_ID && query.itinerary_plan_ID !== '0'
      ? Number(query.itinerary_plan_ID)
      : null;

  const itinerary_route_ID =
    query.itinerary_route_ID && query.itinerary_route_ID !== '0'
      ? Number(query.itinerary_route_ID)
      : null;

 // React-side session id (react_xxx), same as PHP session_id()
  const itinerary_session_id =
    typeof query.itinerary_session_id === 'string' &&
    query.itinerary_session_id.trim() !== ''
      ? query.itinerary_session_id.trim()
      : null;

 // DD/MM/YYYY coming from React (or PHP-style param)
  const routeDateStr = (
    query.itinerary_route_date ||
    query.date ||
    ''
  ).toString().trim();
  const routeDate = routeDateStr ? this.parseRouteDate(routeDateStr) : null;

 console.log('VIA ROUTE FORM REQUEST:', {
    source,
    destination,
    itinerary_plan_ID,
    itinerary_route_ID,
    itinerary_session_id,
    routeDateStr,
  });

 // -------- 3.1 Find base location row in dvi_stored_locations ----------
 // CRITICAL: This must match EXACTLY how PHP does it
  const corridor = source && destination ? await this.corridor(source, destination) : null;

 // -------- 3.2 Existing via-route rows for this itinerary -------------
  let viaRowsForSegment:
    | {
        itinerary_via_route_ID: number;
        itinerary_via_location_ID: number | null;
        itinerary_via_location_name: string | null;
      }[] = [];

  if (itinerary_plan_ID && itinerary_route_ID) {
 // EDIT mode saved itinerary (same as PHP plan+route filter)
    viaRowsForSegment =
      await this.prisma.dvi_itinerary_via_route_details.findMany({
        where: {
          deleted: 0,
          status: 1,
          itinerary_plan_ID,
          itinerary_route_ID,
        },
        orderBy: { itinerary_via_route_ID: 'asc' },
        select: {
          itinerary_via_route_ID: true,
          itinerary_via_location_ID: true,
          itinerary_via_location_name: true,
        },
      });
  } else if (itinerary_session_id) {
 // NEW itinerary React session (PHP: date + session).
 // To avoid DATE vs DateTime issues we rely on session + source + destination.
    const where: any = {
      deleted: 0,
      status: 1,
      itinerary_session_id,
    };

    if (source) {
      where.source_location = source;
    }
    if (destination) {
      where.destination_location = destination;
    }

 // routeDate is NOT used in the filter that is the key change.
 // It avoids mismatches caused by timezone / DateTime vs DATE.
 console.log('WHERE for via routes fetch (session mode):', where);

    viaRowsForSegment =
      await this.prisma.dvi_itinerary_via_route_details.findMany({
        where,
        orderBy: { itinerary_via_route_ID: 'asc' },
        select: {
          itinerary_via_route_ID: true,
          itinerary_via_location_ID: true,
          itinerary_via_location_name: true,
        },
      });
  }

  const existing = viaRowsForSegment.map((row) => ({
    id: row.itinerary_via_route_ID,
    viaLocationId: row.itinerary_via_location_ID ?? 0,
    viaLocationName: row.itinerary_via_location_name ?? '',
  }));

  // Include compatible master routes in both directions. Keep saved IDs.
  const optionsRows = corridor?.ids.length
    ? await this.prisma.dvi_stored_location_via_routes.findMany({
        where: { location_id: { in: corridor.ids }, status: 1, deleted: 0 },
        orderBy: [{ via_route_location: 'asc' }, { via_route_location_ID: 'asc' }],
        select: { via_route_location_ID: true, via_route_location: true, location_id: true },
      })
    : [];
  const savedIds = new Set(existing.map(item => String(item.viaLocationId)));
  const priority = (row: (typeof optionsRows)[number]) =>
    savedIds.has(String(row.via_route_location_ID)) ? 0 :
    corridor?.directIds.includes(row.location_id) ? 1 : 2;
  optionsRows.sort((a, b) => priority(a) - priority(b));
  const seenNames = new Set<string>();
  const uniqueRows = optionsRows.filter(row => {
    const name = viaNameKey(row.via_route_location);
    if (!name) return false;
    if (seenNames.has(name) && !savedIds.has(String(row.via_route_location_ID))) return false;
    seenNames.add(name);
    return true;
  });
  uniqueRows.sort((a, b) => (a.via_route_location ?? '').localeCompare(b.via_route_location ?? ''));

  const options = uniqueRows
    .filter((r) => !!r.via_route_location)
    .map((r) => ({
      id: r.via_route_location_ID.toString(),
      label: r.via_route_location as string,
    }));

 console.log('FINAL RESPONSE:', {
    existingCount: existing.length,
    optionsCount: options.length,
  });

  return {
    success: true,
    data: {
      existing,
      options,
    },
  };
}

}
