import { readTransportTripType } from '../transport-trip-type';
// REPLACE-WHOLE-FILE
// FILE: src/modules/itineraries/engines/itinerary-vehicles.engine.ts

import {
  allocateTransportServiceDays,
  vehicleAmountsWithDviMargin,
} from './helpers/approved-route-parking';

import {
  DEFAULT_SERVICE_MARGIN_CONFIG,
  validateServiceMarginConfig,
} from '../../settings/global-settings/service-margin-config';
import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../../prisma.service";
import {
  VehicleCalculationContext,
  VehicleCalcRunCache,
  RouteData,
  calculateRouteVehicleDetails,
  ExplicitTransportPricingError,
  getVehicleLocationDetails,
  getLocationIdFromSourceDest,
  getStoredLocationCity,
  getEffectiveTimeLimitKm,
} from "./vehicle-calculation.helpers";
import { timeStringToPrismaTime } from "../utils/itinerary.utils";
import { filterActiveVendorCandidateRows } from "../utils/active-vendor-candidate.util";
import { getVehicleRateAvailability } from "../utils/vehicle-rate-availability.util";
import { resolveVehicleOriginCoordinates } from "../utils/vehicle-origin-coordinates.util";
import { withVehicleRebuildLock } from '../utils/vehicle-rebuild-lock.util';
import { hasActiveVehicleInPreferredBranch, selectVehicleBranchIds } from "../utils/vehicle-branch-preference.util";

type VehicleRebuildArgs = {
  planId: number;
  createdBy: number;
  selectedTimeLimitByEligible?: Record<string, number>;

  // Optional shared Prisma transaction client.
  tx?: any;

  // Rebuild only these vehicle types when supplied.
  affectedVehicleTypeIds?: number[];

  beforeVehicleDetailsBuild?: (data: {
    tx: any;
    planId: number;
    createdBy: number;
    routeCount: number;
    eligibleVehicleCount: number;
  }) => Promise<void>;
};
function toNum(v: any) {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isFinite(n) ? n : 0;
}

function monthName(d: Date) {
 return d.toLocaleString("en-US", { month: "long" }); // PHP date('F')
}

function safeDate(v: any): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function hhmmFromMs(ms: number) {
  const total = Math.max(0, ms);
  const hh = Math.floor(total / 3600000);
  const mm = Math.floor((total % 3600000) / 60000);
 return `${hh}.${String(mm).padStart(2, "0")}`; // PHP-like "H.i"
}

function normalizeCityToken(value: string): string {
  const base = String(value || '').toLowerCase().trim();
  if (!base) return '';
  const firstPart = base.split(',')[0] || base;
  const normalized = firstPart
    .replace(/\b(international|domestic|airport|railway|station|bus|stand|hotel|lodge|temple|mall|palace|park|garden|museum|planetarium|aquarium)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const cityAliases: Record<string, string> = {
    bengaluru: "bangalore",
    bangaluru: "bangalore",
    bengalore: "bangalore",
  };

  return cityAliases[normalized] || normalized;
}

// ---------------------------------------------------------------------------
// PHP SUM(CASE WHEN total_vehicle_qty=0 THEN 1 ELSE total_vehicle_qty END)
// = SUM(total_vehicle_qty) + COUNT(total_vehicle_qty=0)
// ---------------------------------------------------------------------------
async function getPhpTotalVehicleQty(tx: any, whereBase: any): Promise<number> {
  const runOnce = async () => {
 // Use sequential calls on the same tx client for connection stability.
    const sumAgg = await tx.dvi_itinerary_plan_vendor_eligible_list.aggregate({
      where: whereBase,
      _sum: { total_vehicle_qty: true },
    });

    const zeroCount = await tx.dvi_itinerary_plan_vendor_eligible_list.count({
      where: { ...whereBase, total_vehicle_qty: 0 },
    });

    return { sumAgg, zeroCount };
  };

  let sumAgg: any;
  let zeroCount: number;

  try {
    const result = await runOnce();
    sumAgg = result.sumAgg;
    zeroCount = result.zeroCount;
  } catch (err: any) {
    const code = String(err?.code || "");
    const message = String(err?.message || "").toLowerCase();
    const isTransientDisconnect =
      code === "P1017" ||
      message.includes("server has closed the connection") ||
      message.includes("connection") && message.includes("closed");

    if (!isTransientDisconnect) {
      throw err;
    }

    const retry = await runOnce();
    sumAgg = retry.sumAgg;
    zeroCount = retry.zeroCount;
  }

  const sumVal = Number(sumAgg?._sum?.total_vehicle_qty ?? 0);
  return sumVal + Number(zeroCount ?? 0);
}

@Injectable()
export class ItineraryVehiclesEngine {
  constructor(private readonly prisma: PrismaService) {}

 // ---------------------------------------------------------------------------
 // LOGGING
 // ---------------------------------------------------------------------------
  private writeLog(_line: string) {}

private async applyFinalVehicleAssignments(
  tx: any,
  planId: number,
  requiredCountByType: Map<number, number>,
  createdBy: number,
): Promise<void> {
  const persistedSelections = await (
    tx as any
  ).dvi_itinerary_plan_vehicle_vendor_selection.findMany({
    where: {
      itinerary_plan_id: planId,
      status: 1,
      deleted: 0,
    },
  });

  const persistedSelectionByType = new Map<number, any>();

  for (const selection of persistedSelections) {
    persistedSelectionByType.set(
      Number(selection.vehicle_type_id || 0),
      selection,
    );
  }

 for (const [
  vehicleTypeId,
] of requiredCountByType.entries()) {
    await (
      tx as any
    ).dvi_itinerary_plan_vendor_eligible_list.updateMany({
      where: {
        itinerary_plan_id: planId,
        vehicle_type_id: vehicleTypeId,
        status: 1,
        deleted: 0,
      },
      data: {
        itineary_plan_assigned_status: 0,
      },
    });

    const candidateRows = await (
      tx as any
    ).dvi_itinerary_plan_vendor_eligible_list.findMany({
      where: {
        itinerary_plan_id: planId,
        vehicle_type_id: vehicleTypeId,
        vehicle_grand_total: { gt: 0 },
        status: 1,
        deleted: 0,
      },
      orderBy: [
        { vehicle_grand_total: "asc" },
        { itinerary_plan_vendor_eligible_ID: "asc" },
      ],
    });

    if (!candidateRows.length) {
      continue;
    }

    const candidateIds = candidateRows
      .map((row: any) =>
        Number(row.itinerary_plan_vendor_eligible_ID || 0),
      )
      .filter((id: number) => id > 0);

    const detailRows = candidateIds.length
      ? await tx.$queryRawUnsafe(`
          SELECT
            itinerary_plan_vendor_eligible_ID,
            travel_type,
            total_pickup_km,
            total_running_km,
            total_siteseeing_km,
            total_drop_km,
            vehicle_rental_charges
          FROM dvi_itinerary_plan_vendor_vehicle_details
          WHERE itinerary_plan_id = ${Number(planId)}
            AND deleted = 0
            AND itinerary_plan_vendor_eligible_ID IN (
              ${candidateIds.join(",")}
            )
        `)
      : [];

    const detailRowsByEligibleId = new Map<number, any[]>();

    for (const detail of detailRows as any[]) {
      const eligibleId = Number(
        detail.itinerary_plan_vendor_eligible_ID || 0,
      );

      const rows =
        detailRowsByEligibleId.get(eligibleId) || [];

      rows.push(detail);
      detailRowsByEligibleId.set(eligibleId, rows);
    }

    const validCandidates = candidateRows.filter(
      (candidate: any) => {
        const eligibleId = Number(
          candidate.itinerary_plan_vendor_eligible_ID || 0,
        );

        return getVehicleRateAvailability(
          detailRowsByEligibleId.get(eligibleId) || [],
        ).available;
      },
    );

    if (!validCandidates.length) {
      continue;
    }

    const persistedSelection =
      persistedSelectionByType.get(vehicleTypeId);

    const hasManualSelection =
      String(
        persistedSelection?.selection_source || "",
      ).toLowerCase() === "manual";

  const isPersistedManualVendor = (candidate: any) =>
  hasManualSelection &&
  Number(candidate.vendor_id || 0) ===
    Number(persistedSelection.vendor_id || 0) &&
  Number(candidate.vendor_branch_id || 0) ===
    Number(persistedSelection.vendor_branch_id || 0) &&
  Number(candidate.vendor_vehicle_type_id || 0) ===
    Number(
      persistedSelection.vendor_vehicle_type_id || 0,
    );

const isPersistedManualVehicle = (candidate: any) =>
  isPersistedManualVendor(candidate) &&
  Number(candidate.vehicle_id || 0) ===
    Number(persistedSelection.vehicle_id || 0);

const exactManualCandidate = validCandidates.find(
  isPersistedManualVehicle,
);

const sameVendorCandidates = validCandidates
  .filter((candidate: any) => {
    if (!isPersistedManualVendor(candidate)) {
      return false;
    }

    if (!exactManualCandidate) {
      return true;
    }

    return (
      Number(candidate.itinerary_plan_vendor_eligible_ID || 0) !==
      Number(
        exactManualCandidate.itinerary_plan_vendor_eligible_ID || 0,
      )
    );
  })
  .sort(
    (a: any, b: any) =>
      Number(a.vehicle_grand_total || 0) -
        Number(b.vehicle_grand_total || 0) ||
      Number(a.itinerary_plan_vendor_eligible_ID || 0) -
        Number(b.itinerary_plan_vendor_eligible_ID || 0),
  );

const manualVendorCandidates = exactManualCandidate
  ? [exactManualCandidate, ...sameVendorCandidates]
  : sameVendorCandidates;

    const otherCandidates = validCandidates
      .filter(
        (candidate: any) =>
          !manualVendorCandidates.some(
            (manualCandidate: any) =>
              Number(
                manualCandidate.itinerary_plan_vendor_eligible_ID ||
                  0,
              ) ===
              Number(
                candidate.itinerary_plan_vendor_eligible_ID || 0,
              ),
          ),
      )
      .sort(
        (a: any, b: any) =>
          Number(a.vehicle_grand_total || 0) -
            Number(b.vehicle_grand_total || 0) ||
          Number(a.itinerary_plan_vendor_eligible_ID || 0) -
            Number(b.itinerary_plan_vendor_eligible_ID || 0),
      );

    const orderedCandidates =
      manualVendorCandidates.length > 0
        ? [...manualVendorCandidates, ...otherCandidates]
        : [...otherCandidates];

const assignedRows = orderedCandidates.slice(0, 1);

const assignedIds = assignedRows
  .map((row: any) =>
    Number(row.itinerary_plan_vendor_eligible_ID || 0),
  )
  .filter((id: number) => id > 0);

    if (!assignedIds.length) {
      continue;
    }

    await (
      tx as any
    ).dvi_itinerary_plan_vendor_eligible_list.updateMany({
      where: {
        itinerary_plan_vendor_eligible_ID: {
          in: assignedIds,
        },
      },
      data: {
        itineary_plan_assigned_status: 1,
      },
    });

    const primarySelection = assignedRows[0];
    const primaryEligibleId = Number(
      primarySelection.itinerary_plan_vendor_eligible_ID || 0,
    );

    if (manualVendorCandidates.length > 0) {
      await (
        tx as any
      ).dvi_itinerary_plan_vehicle_vendor_selection.update({
        where: {
          itinerary_plan_id_vehicle_type_id: {
            itinerary_plan_id: planId,
            vehicle_type_id: vehicleTypeId,
          },
        },
        data: {
          selected_vendor_eligible_id: primaryEligibleId,
          vehicle_id: Number(primarySelection.vehicle_id || 0),
          updatedon: new Date(),
        },
      });

      continue;
    }

    if (hasManualSelection) {
      // Keep the stable manual preference for a future rebuild,
      // but do not claim that it is the current assignment.
      await (
        tx as any
      ).dvi_itinerary_plan_vehicle_vendor_selection.update({
        where: {
          itinerary_plan_id_vehicle_type_id: {
            itinerary_plan_id: planId,
            vehicle_type_id: vehicleTypeId,
          },
        },
        data: {
          selected_vendor_eligible_id: null,
          updatedon: new Date(),
        },
      });

      continue;
    }

    const selectionWhere = {
      itinerary_plan_id_vehicle_type_id: {
        itinerary_plan_id: planId,
        vehicle_type_id: vehicleTypeId,
      },
    };
    const selectionUpdateData = {
      selected_vendor_eligible_id: primaryEligibleId,
      vendor_id: Number(primarySelection.vendor_id || 0),
      vendor_branch_id: Number(primarySelection.vendor_branch_id || 0),
      vendor_vehicle_type_id: Number(
        primarySelection.vendor_vehicle_type_id || 0,
      ),
      vehicle_id: Number(primarySelection.vehicle_id || 0),
      selection_source: "auto",
      updatedon: new Date(),
      status: 1,
      deleted: 0,
    };

    try {
      await (
        tx as any
      ).dvi_itinerary_plan_vehicle_vendor_selection.upsert({
        where: selectionWhere,
        create: {
          itinerary_plan_id: planId,
          vehicle_type_id: vehicleTypeId,
          ...selectionUpdateData,
          createdby: createdBy,
          createdon: new Date(),
        },
        update: selectionUpdateData,
      });
    } catch (error: any) {
      // Two itinerary-details requests can rebuild the same plan concurrently.
      // If both try to create the auto row, MySQL can report a duplicate-key
      // error even though the desired row already exists. Recover by updating
      // the winner, while never overwriting a manual selection.
      if (error?.code !== "P2002") throw error;

      await (
        tx as any
      ).dvi_itinerary_plan_vehicle_vendor_selection.updateMany({
        where: {
          itinerary_plan_id: planId,
          vehicle_type_id: vehicleTypeId,
          selection_source: { not: "manual" },
        },
        data: selectionUpdateData,
      });
    }
  }
}

  private escapeString(value: string): string {
    return value.replace(/'/g, "''");
  }

  private sqlLiteral(value: any): string {
    if (value === null || value === undefined) return "NULL";
    if (value instanceof Date) {
      const iso = value.toISOString().slice(0, 19).replace("T", " ");
      return `'${iso}'`;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return "NULL";
      return String(value);
    }
    if (typeof value === "boolean") {
      return value ? "1" : "0";
    }
    return `'${this.escapeString(String(value))}'`;
  }

  private sqlList(values: any[]): string {
    if (!values || !values.length) return "(NULL)";
    return "(" + values.map((v) => this.sqlLiteral(v)).join(", ") + ")";
  }

 // build WHERE clause from Prisma-like where object
  private buildWhereClause(where: any): string {
    if (!where || Object.keys(where).length === 0) return "1=1";

    const build = (obj: any): string => {
      if (!obj || typeof obj !== "object") return "1=1";

      const parts: string[] = [];

      for (const key of Object.keys(obj)) {
        if (key === "AND" && Array.isArray(obj[key])) {
          const inner = obj[key].map((w: any) => `(${build(w)})`).join(" AND ");
          if (inner) parts.push(inner);
          continue;
        }
        if (key === "OR" && Array.isArray(obj[key])) {
          const inner = obj[key].map((w: any) => `(${build(w)})`).join(" OR ");
          if (inner) parts.push(inner);
          continue;
        }
        if (key === "NOT" && Array.isArray(obj[key])) {
          const inner = obj[key].map((w: any) => `NOT (${build(w)})`).join(" AND ");
          if (inner) parts.push(inner);
          continue;
        }

        const value = obj[key];

        if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
          if (value.in) {
            parts.push(`\`${key}\` IN ${this.sqlList(value.in)}`);
          } else if (value.notIn) {
            parts.push(`\`${key}\` NOT IN ${this.sqlList(value.notIn)}`);
          } else if (value.contains !== undefined) {
            parts.push(`\`${key}\` LIKE ${this.sqlLiteral(`%${value.contains}%`)}`);
          } else if (value.gte !== undefined) {
            parts.push(`\`${key}\` >= ${this.sqlLiteral(value.gte)}`);
          } else if (value.gt !== undefined) {
            parts.push(`\`${key}\` > ${this.sqlLiteral(value.gt)}`);
          } else if (value.lte !== undefined) {
            parts.push(`\`${key}\` <= ${this.sqlLiteral(value.lte)}`);
          } else if (value.lt !== undefined) {
            parts.push(`\`${key}\` < ${this.sqlLiteral(value.lt)}`);
          } else if (value.equals !== undefined) {
            parts.push(`\`${key}\` = ${this.sqlLiteral(value.equals)}`);
          } else {
 parts.push(`/* ${key} = ${JSON.stringify(value)} */ 1=1`);
          }
        } else {
          parts.push(`\`${key}\` = ${this.sqlLiteral(value)}`);
        }
      }

      if (!parts.length) return "1=1";
      return parts.join(" AND ");
    };

    return build(where);
  }

  private buildSelectSql(table: string, where: any, extra?: string): string {
    const whereClause = this.buildWhereClause(where);
    const tail = extra ? ` ${extra.trim()}` : "";
    return `SELECT * FROM \`${table}\` WHERE ${whereClause}${tail};`;
  }

  private buildDeleteSql(table: string, where: any): string {
    const whereClause = this.buildWhereClause(where);
    return `DELETE FROM \`${table}\` WHERE ${whereClause};`;
  }

  private buildUpdateSql(table: string, data: any, where: any): string {
    const setParts: string[] = [];
    for (const key of Object.keys(data || {})) {
      if (data[key] === undefined) continue;
      setParts.push(`\`${key}\` = ${this.sqlLiteral(data[key])}`);
    }
 const setClause = setParts.length ? setParts.join(", ") : "/* no fields */ 1=1";
    const whereClause = this.buildWhereClause(where);
    return `UPDATE \`${table}\` SET ${setClause} WHERE ${whereClause};`;
  }

  private buildInsertSql(table: string, data: any): string {
    const keys = Object.keys(data || {});
 if (!keys.length) return `/* EMPTY INSERT for ${table} */`;
    const cols = keys.map((k) => `\`${k}\``).join(", ");
    const vals = keys.map((k) => this.sqlLiteral(data[k])).join(", ");
    return `INSERT INTO \`${table}\` (${cols}) VALUES (${vals});`;
  }

  private logSql(_label: string, _sql: string, _meta?: any) {}

  private log(_label: string, _payload: any) {}

  private uniqueStrings(values: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];

    for (const value of values) {
      const trimmed = String(value ?? "").trim();
      if (!trimmed) continue;

      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }

    return result;
  }

  private buildLocationCandidateNames(values: string[]): string[] {
    return this.uniqueStrings(
      values.flatMap((value) => {
        const trimmed = String(value ?? "").trim();
        const firstPart = trimmed.split(",")[0]?.trim() || "";
        return [trimmed, firstPart].filter(Boolean);
      }),
    );
  }

  private async resolveEligibleCityRows(
    tx: any,
    values: string[],
  ): Promise<Array<{ id: number; name: string }>> {
    const candidateNames = this.buildLocationCandidateNames(values);
    if (!candidateNames.length) {
      return [];
    }

    const lowerCandidates = new Set(
      candidateNames.map((value) => value.toLowerCase()),
    );
    const normalizedCandidates = new Set(
      candidateNames.map((value) => normalizeCityToken(value)).filter(Boolean),
    );

    const rows = await tx.dvi_cities.findMany({
      where: {
        deleted: 0,
      },
      select: {
        id: true,
        name: true,
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });

    return rows
      .map((row: any) => ({
        id: Number(row.id ?? 0),
        name: String(row.name ?? "").trim(),
      }))
      .filter(
        (row: { id: number; name: string }) =>
          row.id > 0 &&
          row.name.length > 0 &&
          (lowerCandidates.has(row.name.toLowerCase()) ||
            normalizedCandidates.has(normalizeCityToken(row.name))),
      );
  }

 // ---------------------------------------------------------------------------
 // ROUTE KM SUMMARY (PHP-style helper; uses route.no_of_km ONLY)
 // ---------------------------------------------------------------------------
  private async buildRouteKmMap(
    tx: any,
    planId: number,
    routes: { itinerary_route_ID: number; no_of_km: string | null }[],
  ): Promise<Map<number, number>> {
    const routeKmMap = new Map<number, number>();

    for (const r of routes) {
      const routeId = Number(r.itinerary_route_ID ?? 0);
      if (!routeId) continue;
      const km = toNum(r.no_of_km);
      if (km > 0) {
        routeKmMap.set(routeId, km);
      }
    }

    return routeKmMap;
  }

 /**
   * Rebuilds:
   *   1) dvi_itinerary_plan_vendor_eligible_list
   *   2) dvi_itinerary_plan_vendor_vehicle_details
   *
 * Vehicle assignment behaviour:
 * - Build vendor eligibles
 * - Restore the persisted manual selection when valid
 * - Otherwise assign the cheapest valid vehicle rows
 * - Build vendor_vehicle_details for ALL eligibles
 */
  async rebuildEligibleVendorList(args: VehicleRebuildArgs) {
    const planId = Number(args.planId);
    if (!Number.isFinite(planId) || planId <= 0) {
      return { planId, inserted: 0, reason: 'Invalid planId' };
    }
    return withVehicleRebuildLock(planId, () => this.rebuildEligibleVendorListUnlocked(args));
  }

  private async rebuildEligibleVendorListUnlocked(args: VehicleRebuildArgs) {
    const planId = Number(args.planId);
    const debugVehicleTrace =
      process.env.DEBUG_DVI20260594_INSERT === 'true' ||
      process.env.DEBUG_VEHICLE_DUPLICATE_TRACE === 'true';
    const rebuildStartedAt = Date.now();
    let insertAttemptCount = 0;
    let insertSuccessCount = 0;
    const pendingEligibleCreates: any[] = [];
    const pendingVehicleDetailCreates: any[] = [];
    if (debugVehicleTrace) {
 console.log('[VEHICLE_REBUILD_START]', {
        planId,
        timestamp: new Date().toISOString(),
      });
    }
    const createdBy = Number(args.createdBy ?? 0);
    const selectedTimeLimitByEligible = args.selectedTimeLimitByEligible ?? {};
    const storedLocationCityCache = new Map<string, string>();
    const vehicleLocationDetailsCache = new Map<number, {
      origin: string;
      city: string;
      latitude: number;
      longitude: number;
    }>();
    const routeHotspotMetricsCache = new Map<number, {
      runningKm: number;
      runningSeconds: number;
      sightseeingKm: number;
      sightseeingSeconds: number;
    }>();
    const routeLocationIdCache = new Map<string, number>();
    const viaRouteNamesCache = new Map<number, string[]>();
    const localPointCache = new Map<number, {
      name: string;
      lat: number | null;
      lng: number | null;
      source: string;
      hasSelectedHotel: boolean;
    }>();
    const permitChargesCache = new Map<string, number>();
    const buildCache: VehicleCalcRunCache = {
      storedLocationCity: storedLocationCityCache,
      locationCoordinates: new Map<string, { latitude: number; longitude: number } | null>(),
      vehicleLocationDetails: vehicleLocationDetailsCache,
      viaRouteNames: viaRouteNamesCache,
      routeHotspotMetrics: routeHotspotMetricsCache,
      routeLocationId: routeLocationIdCache,
      localPoint: localPointCache,
      permitCharges: permitChargesCache,
    };
    let routeTransitionResolveCount = 0;
    let routeTransitionCacheHits = 0;
    let vehicleStateResolveCount = 0;
    let vehicleStateCacheHits = 0;
    let calculateRouteVehicleDetailsCallCount = 0;
    let permitLookupCount = 0;
    const getStoredLocationCityCached = async (locationName: string): Promise<string> => {
      const key = String(locationName || '').trim().toLowerCase();
      if (!key) return '';
      if (storedLocationCityCache.has(key)) {
        routeTransitionCacheHits += 1;
        return storedLocationCityCache.get(key) || '';
      }
      const lookupStartedAt = Date.now();
      const value = await getStoredLocationCity(tx, locationName, buildCache);
      storedLocationCityCache.set(key, value);
      routeTransitionResolveCount += 1;
 console.log('[VEHICLE_REBUILD_TIMING]', {
        planId,
        stage: 'route_transition_resolution',
        durationMs: Date.now() - lookupStartedAt,
        totalElapsedMs: Date.now() - rebuildStartedAt,
        counts: {
          cacheMisses: routeTransitionResolveCount,
          locationName: String(locationName || ''),
        },
      });
      return value;
    };
    const getVehicleLocationDetailsCached = async (
      vehicleLocationId: number,
      fallbackOrigin?: string,
      fallbackCity?: string,
    ): Promise<{
      origin: string;
      city: string;
      latitude: number;
      longitude: number;
    }> => {
      const key = Number(vehicleLocationId || 0);
const cacheKey = `${key}:${String(fallbackOrigin ?? '').trim().toLowerCase()}:${String(fallbackCity ?? '').trim().toLowerCase()}`;
      if (vehicleLocationDetailsCache.has(key)) {
        vehicleStateCacheHits += 1;
        return vehicleLocationDetailsCache.get(key)!;
      }
      const lookupStartedAt = Date.now();
      const value = await getVehicleLocationDetails(
        tx,
        key,
        fallbackOrigin,
        fallbackCity,
        buildCache,
      );
      vehicleLocationDetailsCache.set(key, value);
      vehicleStateResolveCount += 1;
 console.log('[VEHICLE_REBUILD_TIMING]', {
        planId,
        stage: 'vehicle_state_resolution',
        durationMs: Date.now() - lookupStartedAt,
        totalElapsedMs: Date.now() - rebuildStartedAt,
        counts: {
          cacheMisses: vehicleStateResolveCount,
          vehicleLocationId: key,
        },
      });
      return value;
    };
    const logStageTiming = (
      stage: string,
      startedAt: number,
      counts: Record<string, number> = {},
    ): number => {
      const now = Date.now();
 console.log('[VEHICLE_REBUILD_TIMING]', {
        planId,
        stage,
        durationMs: now - startedAt,
        totalElapsedMs: now - rebuildStartedAt,
        counts: {
          ...counts,
          calculateRouteVehicleDetailsCallCount,
          permitLookupCount,
          vehicleStateLookupCacheHits: vehicleStateCacheHits,
          vehicleStateLookupCacheMisses: vehicleStateResolveCount,
          routeTransitionCacheHits,
          routeTransitionCacheMisses: routeTransitionResolveCount,
        },
      });
      return now;
    };
    let stageStartedAt = rebuildStartedAt;

    if (!Number.isFinite(planId) || planId <= 0) {
      return { planId, inserted: 0, reason: "Invalid planId" };
    }

// Reuse the caller's transaction during an atomic upgrade.
// Other rebuilds retain their existing Prisma client.
const tx: any = args.tx ?? this.prisma;
const tAny: any = tx;
    const normalizeVehicleDedupText = (value: unknown): string =>
      String(value ?? '').trim().toLowerCase();
    const normalizeVehicleDedupAmount = (value: unknown): string => {
      const amount = Number.parseFloat(String(value ?? 0));
      return Number.isFinite(amount) ? amount.toFixed(2) : '0.00';
    };
    const roundMoney = (value: unknown): number => {
      const amount = Number(value ?? 0);
      if (!Number.isFinite(amount)) return 0;
      return Number(amount.toFixed(2));
    };
    const buildEligiblePersistenceKey = (row: any): string =>
      [
        Number(row?.vendor_id || 0),
        Number(row?.vendor_branch_id || 0),
        Number(row?.vehicle_type_id || 0),
        Number(row?.vendor_vehicle_type_id || 0),
        Number(row?.vehicle_id || 0),
        normalizeVehicleDedupText(row?.vehicle_orign),
        normalizeVehicleDedupAmount(row?.vehicle_grand_total),
      ].join('|');
    const buildVehicleDetailPersistenceKey = (row: any): string => {
      const routeDateRaw = row?.itinerary_route_date;
      const routeDate =
        routeDateRaw instanceof Date
          ? routeDateRaw.toISOString().slice(0, 10)
          : String(routeDateRaw ?? '').slice(0, 10);
      return [
        Number(row?.itinerary_plan_vendor_eligible_ID || 0),
        Number(row?.itinerary_route_id || 0),
        Number(row?.vehicle_id || 0),
        routeDate,
      ].join('|');
    };
    const dedupeBufferedRows = <T extends Record<string, any>>(
      rows: T[],
      buildKey: (row: T) => string,
      pickPreferred?: (current: T, incoming: T) => T,
    ): T[] => {
      const rowsByKey = new Map<string, T>();
      for (const row of rows) {
        const key = buildKey(row);
        const existingRow = rowsByKey.get(key);
        rowsByKey.set(
          key,
          existingRow && pickPreferred ? pickPreferred(existingRow, row) : existingRow || row,
        );
      }
      return Array.from(rowsByKey.values());
    };
    const cleanupDuplicateEligibleRows = async (): Promise<number> => {
      const rows = await tx.dvi_itinerary_plan_vendor_eligible_list.findMany({
        where: {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
  status: 1,
  deleted: 0,
},
        select: { itinerary_plan_vendor_eligible_ID: true, vendor_id: true, vendor_branch_id: true, vehicle_type_id: true, vendor_vehicle_type_id: true, vehicle_id: true, vehicle_orign: true, vehicle_grand_total: true },
        orderBy: { itinerary_plan_vendor_eligible_ID: 'asc' },
      });
      const keepIdByKey = new Map<string, number>();
      const duplicateIds: number[] = [];
      for (const row of rows) {
        const key = buildEligiblePersistenceKey(row);
        const rowId = Number((row as any).itinerary_plan_vendor_eligible_ID || 0);
        if (!rowId) continue;
        if (keepIdByKey.has(key)) {
          duplicateIds.push(rowId);
          continue;
        }
        keepIdByKey.set(key, rowId);
      }
      if (!duplicateIds.length) return 0;
      await tx.dvi_itinerary_plan_vendor_eligible_list.deleteMany({
        where: {
          itinerary_plan_vendor_eligible_ID: { in: duplicateIds },
        },
      });
      return duplicateIds.length;
    };
    const cleanupDuplicateVehicleDetailRows = async (): Promise<number> => {
      if (!tAny?.dvi_itinerary_plan_vendor_vehicle_details) return 0;
      const rows = await tAny.dvi_itinerary_plan_vendor_vehicle_details.findMany({
        where: {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
  status: 1,
  deleted: 0,
},
        select: {
          itinerary_plan_vendor_vehicle_details_ID: true,
          itinerary_plan_vendor_eligible_ID: true,
          itinerary_route_id: true,
          vehicle_id: true,
          itinerary_route_date: true,
        },
        orderBy: { itinerary_plan_vendor_vehicle_details_ID: 'asc' },
      });
      const keepIdByKey = new Map<string, number>();
      const duplicateIds: number[] = [];
      for (const row of rows) {
        const key = buildVehicleDetailPersistenceKey(row);
        const rowId = Number((row as any).itinerary_plan_vendor_vehicle_details_ID || 0);
        if (!rowId) continue;
        if (keepIdByKey.has(key)) {
          duplicateIds.push(rowId);
          continue;
        }
        keepIdByKey.set(key, rowId);
      }
      if (!duplicateIds.length) return 0;
      await tAny.dvi_itinerary_plan_vendor_vehicle_details.deleteMany({
        where: {
          itinerary_plan_vendor_vehicle_details_ID: { in: duplicateIds },
        },
      });
      return duplicateIds.length;
    };

    const today = startOfDay(new Date());

 // ---------------------------------------------------------------------
 // 0) Plan
 // ---------------------------------------------------------------------
    const planWhere = { itinerary_plan_ID: planId };
    this.logSql(
      "PLAN_FIND_UNIQUE",
      this.buildSelectSql("dvi_itinerary_plan_details", planWhere, "LIMIT 1"),
      { where: planWhere },
    );

    const plan = await tx.dvi_itinerary_plan_details.findUnique({
      where: planWhere,
      select: {
        itinerary_plan_ID: true,
        itinerary_type: true,
        transport_trip_type: true,
        transport_local_package_hours: true,
        transport_local_package_km: true,
        pick_up_date_and_time: true,
        trip_start_date_and_time: true,
        trip_end_date_and_time: true,
        no_of_days: true,
      },
    });
if (!plan) return { planId, inserted: 0, reason: "Plan not found" };

const confirmedPlan =
  await tx.dvi_confirmed_itinerary_plan_details.findFirst({
    where: {
      itinerary_plan_ID: planId,
      deleted: 0,
      status: 1,
    },
    select: {
      itinerary_plan_ID: true,
    },
  });

if (confirmedPlan) {
  return {
    planId,
    inserted: 0,
    reason: "Confirmed itinerary pricing is protected",
  };
}

const marginSettings = await tx.dvi_global_settings.findFirst({
  where: { deleted: 0 },
  orderBy: { global_settings_ID: "asc" },
  select: { dvi_service_margin_config: true },
});

const marginConfig =
  marginSettings?.dvi_service_margin_config == null
    ? DEFAULT_SERVICE_MARGIN_CONFIG
    : validateServiceMarginConfig(
        marginSettings.dvi_service_margin_config
      );

 // ---------------------------------------------------------------------
 // 1) Routes summary
 // ---------------------------------------------------------------------
    const routesWhere = { itinerary_plan_ID: planId, status: 1, deleted: 0 };
    this.logSql(
      "ROUTES_FIND_MANY",
      this.buildSelectSql(
        "dvi_itinerary_route_details",
        routesWhere,
        "ORDER BY `itinerary_route_ID` ASC",
      ),
      { where: routesWhere },
    );

    const routes = await tx.dvi_itinerary_route_details.findMany({
      where: routesWhere,
      select: {
        itinerary_route_ID: true,
        itinerary_route_date: true,
        no_of_km: true,
        location_name: true,
        next_visiting_location: true,
        route_start_time: true,
        route_end_time: true,
        vehicle_usage: true,
        own_transport_confirmed: true,
      },
      orderBy: { itinerary_route_ID: "asc" },
    });

    const locationTokens = this.uniqueStrings(
      routes
        .flatMap((r: any) => [
          String((r as any).location_name ?? "").trim(),
          String((r as any).next_visiting_location ?? "").trim(),
        ])
        .filter((v: string) => v.length > 0),
    );

    const firstRoute = routes.length ? routes[0] : null;
    const lastRoute = routes.length ? routes[routes.length - 1] : null;
    const overallStartCityRaw = firstRoute
      ? (await getStoredLocationCityCached(String(firstRoute.location_name || ""))) ||
        String(firstRoute.location_name || "")
      : "";
    const overallEndCityRaw = lastRoute
      ? (await getStoredLocationCityCached(String(lastRoute.next_visiting_location || ""))) ||
        String(lastRoute.next_visiting_location || "")
      : "";
    const overallStartCityToken = normalizeCityToken(overallStartCityRaw);
    const overallEndCityToken = normalizeCityToken(overallEndCityRaw);

 // ---------------------------------------------------------------------
 // 1.1) Build eligible cities from dvi_stored_locations (PHP UNION parity)
 // ---------------------------------------------------------------------
    let eligibleCities: string[] = [];
    if (locationTokens.length) {
 // 1 source_location side
      const storedSrcWhere = {
        deleted: 0,
        status: 1,
        source_location: { in: locationTokens },
      };
      this.logSql(
        "STORED_LOCATIONS_SRC_FIND_MANY",
        this.buildSelectSql(
          "dvi_stored_locations",
          storedSrcWhere,
        ),
        { where: storedSrcWhere },
      );

      const storedSrcRows = await tx.dvi_stored_locations.findMany({
        where: storedSrcWhere,
        select: {
          source_location_city: true,
        },
      });

 // 2 destination_location side
      const storedDestWhere = {
        deleted: 0,
        status: 1,
        destination_location: { in: locationTokens },
      };
      this.logSql(
        "STORED_LOCATIONS_DEST_FIND_MANY",
        this.buildSelectSql(
          "dvi_stored_locations",
          storedDestWhere,
        ),
        { where: storedDestWhere },
      );

      const storedDestRows = await tx.dvi_stored_locations.findMany({
        where: storedDestWhere,
        select: {
          destination_location_city: true,
        },
      });

      const citySet = new Set<string>();

      for (const row of storedSrcRows) {
        const s = String(row.source_location_city ?? "").trim();
        if (s) citySet.add(s);
      }

      for (const row of storedDestRows) {
        const d = String(row.destination_location_city ?? "").trim();
        if (d) citySet.add(d);
      }

      eligibleCities = Array.from(citySet);
    }

    const firstTokenFallbackCities = this.buildLocationCandidateNames(locationTokens)
      .filter((value) => value.includes(",") === false || value !== "")
      .filter((value) => value !== "")
      .filter((value, index, arr) => arr.indexOf(value) === index);
    const resolvedCityRows = await this.resolveEligibleCityRows(tx, [
      ...eligibleCities,
      ...locationTokens,
      ...firstTokenFallbackCities,
      overallStartCityRaw,
      overallEndCityRaw,
    ]);
    const resolvedCityIds = Array.from(
      new Set(
        resolvedCityRows
          .map((row) => Number(row.id ?? 0))
          .filter((id) => id > 0),
      ),
    );
    const eligibleOwnerCityValues = this.uniqueStrings([
      ...eligibleCities,
      ...resolvedCityIds.map((id) => String(id)),
    ]);
    stageStartedAt = logStageTiming('eligible_city_resolution', stageStartedAt, {
      eligibleCities: eligibleCities.length,
      resolvedCityIds: resolvedCityIds.length,
      locationTokens: locationTokens.length,
    });

 // PHP: total km is sum of route.no_of_km ONLY
    const totalKmsNum = routes.reduce(
      (sum: number, r: { no_of_km: string | null }) => sum + toNum(r.no_of_km),
      0,
    );

    const totalOutstationKmNum = totalKmsNum;

    const tripStart = safeDate(plan.trip_start_date_and_time);
    const tripEnd = safeDate(plan.trip_end_date_and_time);
    const totalTimeStr =
      tripStart && tripEnd ? hhmmFromMs(tripEnd.getTime() - tripStart.getTime()) : "0.00";

    const routeDateBase =
      safeDate(plan.pick_up_date_and_time) ||
      safeDate(routes?.[0]?.itinerary_route_date) ||
      tripStart ||
      new Date();

    const yearStr = String(routeDateBase.getFullYear());
    const monthStr = monthName(routeDateBase);
    const dayOfMonth = Math.max(1, Math.min(31, routeDateBase.getDate()));
    const noOfDays = Math.max(1, Number(plan.no_of_days ?? 1) || 1);

    const totalNoOfPlanRouteDetails = Math.max(0, routes.length);
    stageStartedAt = logStageTiming('plan_and_route_context', stageStartedAt);

 // ---------------------------------------------------------------------
 // 2) Required vehicle entries from plan
 // ---------------------------------------------------------------------
    const reqWhere = { itinerary_plan_id: planId, status: 1, deleted: 0 };
    this.logSql(
      "PLAN_VEHICLE_DETAILS_FIND_MANY",
      this.buildSelectSql("dvi_itinerary_plan_vehicle_details", reqWhere),
      { where: reqWhere },
    );

    const reqRows = await tx.dvi_itinerary_plan_vehicle_details.findMany({
      where: reqWhere,
      select: { vehicle_type_id: true, vehicle_count: true },
    });
    if (debugVehicleTrace) {
 console.log('[REQUESTED_VEHICLE_ROWS]', {
        planId,
        rows: reqRows.map((r: any) => ({
          vehicle_type_id: Number(r.vehicle_type_id ?? 0),
          no_of_vehicles: Number(r.vehicle_count ?? 0),
          deleted: 0,
          status: 1,
        })),
      });
    }

    if (!reqRows.length) {
      return { planId, inserted: 0, reason: "No vehicle requirements in plan" };
    }

    const requiredCountByType = new Map<number, number>();
    for (const r of reqRows) {
      const vt = Number(r.vehicle_type_id ?? 0);
      const c = Math.max(0, Number(r.vehicle_count ?? 0));
      if (vt > 0 && c > 0) requiredCountByType.set(vt, (requiredCountByType.get(vt) ?? 0) + c);
    }

    const scopedRebuild = args.affectedVehicleTypeIds !== undefined;

const affectedVehicleTypeIds = scopedRebuild
  ? [
      ...new Set(args.affectedVehicleTypeIds),
    ].filter(
      (id) => Number.isSafeInteger(id) && id > 0,
    )
  : [];

if (scopedRebuild && affectedVehicleTypeIds.length === 0) {
  throw new Error("Invalid vehicle rebuild scope");
}

if (scopedRebuild) {
  for (const vehicleTypeId of requiredCountByType.keys()) {
    if (!affectedVehicleTypeIds.includes(vehicleTypeId)) {
      requiredCountByType.delete(vehicleTypeId);
    }
  }
}

const requiredVehicleTypeIds = Array.from(
  requiredCountByType.keys(),
);
    if (!requiredVehicleTypeIds.length) {
      return { planId, inserted: 0, reason: "No positive vehicle counts" };
    }
    stageStartedAt = logStageTiming('requested_vehicle_rows', stageStartedAt, {
      requestedTypes: requiredVehicleTypeIds.length,
      requestedRows: reqRows.length,
    });

 // ---------------------------------------------------------------------
 // 3) Clear existing eligible rows for this plan
 // ---------------------------------------------------------------------
 // An eligible row may be replaced during a scoped rebuild.
// Clear its old selection reference while retaining the
// vendor/vehicle preference for reassignment afterward.
if (scopedRebuild) {
  await tx.dvi_itinerary_plan_vehicle_vendor_selection.updateMany({
    where: {
      itinerary_plan_id: planId,
      vehicle_type_id: { in: affectedVehicleTypeIds },
    },
    data: {
      selected_vendor_eligible_id: null,
      updatedon: new Date(),
    },
  });
}
   const delEligibleWhere = scopedRebuild
  ? {
      itinerary_plan_id: planId,
      vehicle_type_id: {
        in: affectedVehicleTypeIds,
      },
    }
  : {
      itinerary_plan_id: planId,
    };
    this.logSql(
      "ELIGIBLE_DELETE_MANY",
      this.buildDeleteSql("dvi_itinerary_plan_vendor_eligible_list", delEligibleWhere),
      { where: delEligibleWhere },
    );
    const delEligibleRes =
      await tx.dvi_itinerary_plan_vendor_eligible_list.deleteMany({
        where: delEligibleWhere,
      });
    stageStartedAt = logStageTiming('eligible_delete_old_rows', stageStartedAt, {
      deletedRows: Number((delEligibleRes as any)?.count ?? 0),
    });

    const kmsLimitCache = new Map<string, { kmsLimitId: number; allowedKmPerDayNum: number }>();
    const priceBookCache = new Map<string, number>();
    const existingQtyCache = new Map<string, number>();
    const eligibleCityTokens = new Set<string>(
      eligibleCities
        .map((c) => normalizeCityToken(c))
        .filter((c) => c.length > 0),
    );
    const strictOperationalCityTokens = new Set<string>();
    if (
      overallStartCityToken.length > 0 &&
      overallStartCityToken === overallEndCityToken
    ) {
      strictOperationalCityTokens.add(overallStartCityToken);
    }
    const cityTokensForBranchFiltering = strictOperationalCityTokens.size
      ? strictOperationalCityTokens
      : eligibleCityTokens;

    const vendorIdsUsed = new Set<number>();
    let inserted = 0;
    const zeroEligibleBranchDiagnosticsByVendor = new Map<number, any>();
    const zeroEligibleSkippedReasonsByVehicleType = new Map<number, string[]>();

    const appendSkippedReason = (vehicleTypeId: number, reason: string) => {
      const existing = zeroEligibleSkippedReasonsByVehicleType.get(vehicleTypeId) ?? [];
      existing.push(reason);
      zeroEligibleSkippedReasonsByVehicleType.set(vehicleTypeId, existing);
    };
    const vendorLookupStartedAt = Date.now();

 // ---------------------------------------------------------------------
 // MAIN ELIGIBLE-LIST BUILD (PHP-style vendor loop)
 // ---------------------------------------------------------------------
    for (const [planVehicleTypeId, requiredCount] of requiredCountByType.entries()) {
      if (!planVehicleTypeId || requiredCount <= 0) continue;

      let mappingsWhere: any = {
  vehicle_type_id: planVehicleTypeId,
  status: 1,
  ...(scopedRebuild ? { deleted: 0 } : {}),
};
      this.logSql(
        "VENDOR_VEHICLE_TYPES_FIND_MANY_1",
        this.buildSelectSql("dvi_vendor_vehicle_types", mappingsWhere),
        { where: mappingsWhere },
      );

      let mappings = await tx.dvi_vendor_vehicle_types.findMany({
        where: mappingsWhere,
        select: {
          vendor_vehicle_type_ID: true,
          vendor_id: true,
          vehicle_type_id: true,
        },
      });

      if (!mappings.length) {
        mappingsWhere = {
  vendor_vehicle_type_ID: planVehicleTypeId,
  status: 1,
  ...(scopedRebuild ? { deleted: 0 } : {}),
};
        this.logSql(
          "VENDOR_VEHICLE_TYPES_FIND_MANY_2",
          this.buildSelectSql("dvi_vendor_vehicle_types", mappingsWhere),
          { where: mappingsWhere },
        );

        mappings = await tx.dvi_vendor_vehicle_types.findMany({
          where: mappingsWhere,
          select: {
            vendor_vehicle_type_ID: true,
            vendor_id: true,
            vehicle_type_id: true,
          },
        });
      }

      if (!mappings.length) {
        appendSkippedReason(
          planVehicleTypeId,
          "no active vendor rate row",
        );
        continue;
      }

      type VendorBranchRow = {
        vendor_branch_id: number;
        vendor_branch_name: string | null;
        vendor_branch_location: string | null;
        vendor_branch_city: number | null;
        branch_city_name?: string | null;
        vendor_branch_gst_type: number | null;
        vendor_branch_gst: number | null;
      };

      const vendorBranchCache = new Map<
        number,
        {
          branches: VendorBranchRow[];
          strictBranchIds: number[];
        }
      >();
      let hasAnyStrictBranchForType = false;

      const uniqueVendorIds: number[] = Array.from(
        new Set<number>(
          mappings
            .map((m) => Number(m.vendor_id ?? 0))
            .filter((id) => id > 0),
        ),
      );

      const activeVendorRows = uniqueVendorIds.length
        ? await tx.dvi_vendor_details.findMany({
            where: {
              vendor_id: { in: uniqueVendorIds },
              status: 1,
              deleted: 0,
            },
            select: { vendor_id: true },
          })
        : [];
      const activeVendorIdSet = new Set(
        activeVendorRows
          .map((row) => Number(row.vendor_id ?? 0))
          .filter((id) => id > 0),
      );

      mappings = mappings.filter((map) =>
        activeVendorIdSet.has(Number(map.vendor_id ?? 0)),
      );

      const activeUniqueVendorIds = uniqueVendorIds.filter((vendorId) =>
        activeVendorIdSet.has(vendorId),
      );

      for (const vendorId of activeUniqueVendorIds) {
        const branchCityRows = await tx.dvi_vendor_branches.findMany({
          where: {
            vendor_id: vendorId,
            status: 1,
            deleted: 0,
          },
          select: {
            vendor_branch_city: true,
          },
        });
        const branchCityIds = Array.from(
          new Set(
            branchCityRows
              .map((row: any) => Number(row.vendor_branch_city ?? 0))
              .filter((id: number) => id > 0),
          ),
        );
        const branchCityNameMap = new Map<number, string>(
          (
            branchCityIds.length
              ? await tx.dvi_cities.findMany({
                  where: {
                    id: { in: branchCityIds },
                    deleted: 0,
                  },
                  select: {
                    id: true,
                    name: true,
                  },
                })
              : []
          ).map((row: any) => [Number(row.id ?? 0), String(row.name ?? "").trim()]),
        );

        const branchWhere = {
          vendor_id: vendorId,
          status: 1,
          deleted: 0,
        };
        this.logSql(
          "VENDOR_BRANCHES_FIND_MANY_NO_FILTER",
          this.buildSelectSql("dvi_vendor_branches", branchWhere),
          { where: branchWhere },
        );

        const branches: VendorBranchRow[] = await tx.dvi_vendor_branches.findMany({
          where: branchWhere,
          select: {
            vendor_branch_id: true,
            vendor_branch_name: true,
            vendor_branch_location: true,
            vendor_branch_city: true,
            vendor_branch_gst_type: true,
            vendor_branch_gst: true,
          },
        });
        const branchesWithCityName: VendorBranchRow[] = branches.map((branch) => ({
          ...branch,
          branch_city_name: branchCityNameMap.get(
            Number(branch.vendor_branch_city ?? 0),
          ) ?? null,
        }));

        let strictBranchIds = branchesWithCityName
          .map((b) => Number(b.vendor_branch_id ?? 0))
          .filter((id) => id > 0);

        if (cityTokensForBranchFiltering.size > 0) {
          strictBranchIds = branchesWithCityName
            .filter((b) => {
              const locationToken = normalizeCityToken(
                String(b.vendor_branch_location ?? ""),
              );
              const nameToken = normalizeCityToken(
                String(b.vendor_branch_name ?? ""),
              );
              const cityNameToken = normalizeCityToken(
                String(b.branch_city_name ?? ""),
              );
              const branchCityId = Number(b.vendor_branch_city ?? 0);
              return (
                (locationToken.length > 0 && cityTokensForBranchFiltering.has(locationToken)) ||
                (nameToken.length > 0 && cityTokensForBranchFiltering.has(nameToken)) ||
                (cityNameToken.length > 0 &&
                  cityTokensForBranchFiltering.has(cityNameToken)) ||
                (branchCityId > 0 && resolvedCityIds.includes(branchCityId))
              );
            })
            .map((b) => Number(b.vendor_branch_id ?? 0))
            .filter((id) => id > 0);
        }

        // A city match alone must not exclude other branches. Use the same
        // active-fleet check for full and scoped rebuilds.
        if (!hasAnyStrictBranchForType && strictBranchIds.length > 0) {
          hasAnyStrictBranchForType = await hasActiveVehicleInPreferredBranch(
            { vendorId, strictBranchIds, planVehicleTypeId, mappings },
            (where) => tx.dvi_vehicle.findFirst({ where, select: { vehicle_id: true } }),
          );
        }

        vendorBranchCache.set(Number(vendorId), {
          branches: branchesWithCityName,
          strictBranchIds,
        });

        zeroEligibleBranchDiagnosticsByVendor.set(Number(vendorId), {
          vendorId: Number(vendorId),
          branches: branchesWithCityName.map((branch) => ({
            vendor_branch_id: Number(branch.vendor_branch_id ?? 0),
            vendor_branch_name: String(branch.vendor_branch_name ?? ""),
            vendor_branch_location: String(branch.vendor_branch_location ?? ""),
            vendor_branch_city: Number(branch.vendor_branch_city ?? 0),
            branch_city_name: String(branch.branch_city_name ?? ""),
            branch_city_matched_by_id:
              Number(branch.vendor_branch_city ?? 0) > 0 &&
              resolvedCityIds.includes(Number(branch.vendor_branch_city ?? 0)),
            branch_name_token: normalizeCityToken(
              String(branch.vendor_branch_name ?? ""),
            ),
            branch_location_token: normalizeCityToken(
              String(branch.vendor_branch_location ?? ""),
            ),
          })),
          strictBranchIds,
        });
      }

      for (const map of mappings) {
        const vendorVehicleTypeId = Number(map.vendor_vehicle_type_ID ?? 0);
        const vendorId = Number(map.vendor_id ?? 0);
        const masterVehicleTypeId = Number(map.vehicle_type_id ?? 0);
        if (!vendorVehicleTypeId || !vendorId) continue;

 // Fetch vendor details for margin calculation (PHP parity)
        const vendorDetailsWhere = {
          vendor_id: vendorId,
          status: 1,
          deleted: 0,
        };
        this.logSql(
          "VENDOR_DETAILS_FIND_UNIQUE",
          this.buildSelectSql("dvi_vendor_details", { vendor_id: vendorId }, "LIMIT 1"),
          { where: vendorDetailsWhere },
        );

        const vendorDetails = await tx.dvi_vendor_details.findFirst({
          where: vendorDetailsWhere,
          select: {
            vendor_margin: true,
            vendor_margin_gst_type: true,
            vendor_margin_gst_percentage: true,
          },
        });

        if (!vendorDetails) {
          appendSkippedReason(
            planVehicleTypeId,
            `vendor ${vendorId}: inactive or deleted vendor`,
          );
          continue;
        }

        const vendorMarginPercentage = Number(vendorDetails.vendor_margin ?? 10);
        const vendorMarginGstType = Number(vendorDetails?.vendor_margin_gst_type ?? 2);
        const vendorMarginGstPercentage = Number(vendorDetails?.vendor_margin_gst_percentage ?? 5);

        const cachedBranchData = vendorBranchCache.get(vendorId);
        const allowedBranches = cachedBranchData?.branches ?? [];
        const fallbackBranchIds = allowedBranches
          .map((b) => Number(b.vendor_branch_id ?? 0))
          .filter((id) => id > 0);
        const allowedBranchIds = selectVehicleBranchIds(
          hasAnyStrictBranchForType,
          cachedBranchData?.strictBranchIds ?? [],
          fallbackBranchIds,
        );

        if (!allowedBranchIds.length) {
          appendSkippedReason(
            planVehicleTypeId,
            `vendor ${vendorId}: no branch matched`,
          );
          continue;
        }

        const vehicleTypeOr = [
          { vehicle_type_id: vendorVehicleTypeId },
          ...(masterVehicleTypeId ? [{ vehicle_type_id: masterVehicleTypeId }] : []),
          { vehicle_type_id: planVehicleTypeId },
        ];
    // When this vendor has a strictly matching branch,
// that branch already establishes the vehicle's
// eligible operating location.
//
// Do not reject a vehicle at that branch only because
// its owner_city uses another name (Calicut/Kozhikode).
const hasMatchingBranch =
  hasAnyStrictBranchForType &&
  (cachedBranchData?.strictBranchIds?.length ?? 0) > 0;

const cityOr =
  !hasMatchingBranch &&
  hasAnyStrictBranchForType &&
  eligibleOwnerCityValues.length
    ? [{ owner_city: { in: eligibleOwnerCityValues } }]
    : [];

const vehicleWhere: any = {
  vendor_id: vendorId,
  vendor_branch_id: { in: allowedBranchIds },
  status: 1,
  deleted: 0,
  AND: [
    ...(cityOr.length ? [{ OR: cityOr }] : []),
    { OR: vehicleTypeOr },
  ],
};

        this.logSql(
          "VEHICLE_FIND_MANY",
          this.buildSelectSql("dvi_vehicle", vehicleWhere, "ORDER BY `vehicle_id` ASC"),
          { where: vehicleWhere },
        );

        const vehicles = await tx.dvi_vehicle.findMany({
          where: vehicleWhere,
          select: {
            vehicle_id: true,
            vendor_branch_id: true,
            vehicle_location_id: true,
            owner_city: true,
            vehicle_type_id: true,
            extra_km_charge: true,
          },
          orderBy: { vehicle_id: "asc" },
        });

        if (!vehicles.length) {
          appendSkippedReason(
            planVehicleTypeId,
            `vendor ${vendorId}: no active vehicle for eligible city/type`,
          );
          continue;
        }

        const branchNameById = new Map<number, string>(
          allowedBranches.map((b) => [
            Number(b.vendor_branch_id),
            String(b.vendor_branch_name ?? "").trim(),
          ]),
        );
        const branchLocationById = new Map<number, string>(
          allowedBranches.map((b) => [
            Number(b.vendor_branch_id),
            String(b.vendor_branch_location ?? "").trim(),
          ]),
        );
        const branchCityNameById = new Map<number, string>(
          allowedBranches.map((b) => [
            Number(b.vendor_branch_id),
            String((b as any).branch_city_name ?? "").trim(),
          ]),
        );

 // PHP parity: Store vendor_branch_gst_type and vendor_branch_gst by branch_id
        const branchGstById = new Map<number, { type: number; percentage: number }>(
          allowedBranches.map((b) => [
            Number(b.vendor_branch_id),
            {
              type: Number(b.vendor_branch_gst_type ?? 2),
              percentage: Number(b.vendor_branch_gst ?? 5),
            },
          ]),
        );

        const maxToProcess = Math.min(vehicles.length, Math.max(requiredCount, 10));

        for (let idx = 0; idx < maxToProcess; idx++) {
          const vehicle = vehicles[idx];
          const vehicleId = Number(vehicle.vehicle_id ?? 0);
          const vendorBranchId = Number(vehicle.vendor_branch_id ?? 0);
          const vehicleLocationId = Number(vehicle.vehicle_location_id ?? 0);
          if (!vehicleId || !vendorBranchId) continue;

 // PHP parity: Fetch vehicle_origin from dvi_stored_locations.source_location
          let vehicleOrigin = "";
          if (vehicleLocationId) {
            const storedLocation = await tx.dvi_stored_locations.findUnique({
              where: { location_ID: vehicleLocationId },
              select: { source_location: true },
            });
            vehicleOrigin = String(storedLocation?.source_location ?? "").trim();
          }
 // Fallback order for old vehicles without vehicle_location_id:
 // branch city name -> branch location -> branch name
          if (!vehicleOrigin) {
            vehicleOrigin =
              branchCityNameById.get(vendorBranchId) ||
              branchLocationById.get(vendorBranchId) ||
              branchNameById.get(vendorBranchId) ||
              "";
          }

          const comboKey = `${planVehicleTypeId}:${vendorId}:${vendorBranchId}:${vendorVehicleTypeId}`;

          let currentQty = existingQtyCache.get(comboKey);
          if (currentQty === undefined) {
   const qtyWhere = {
  itinerary_plan_id: planId,
  vehicle_type_id: planVehicleTypeId,
  vendor_id: vendorId,
  vendor_vehicle_type_id: vendorVehicleTypeId,
  vendor_branch_id: vendorBranchId,
  status: 1,
  deleted: 0,
};
            this.logSql(
              "ELIGIBLE_QTY_CHECK_AGGREGATE",
              this.buildSelectSql(
                "dvi_itinerary_plan_vendor_eligible_list",
                qtyWhere,
              ),
              { where: qtyWhere, note: "aggregate + count in getPhpTotalVehicleQty" },
            );

            currentQty = await getPhpTotalVehicleQty(tx, qtyWhere);
            existingQtyCache.set(comboKey, currentQty);
          }

          const kmsKey = `${vendorId}:${vendorVehicleTypeId}`;
          let kms = kmsLimitCache.get(kmsKey);
          if (!kms) {
            const kmsWhere1 = {
              vendor_id: vendorId,
              vendor_vehicle_type_id: vendorVehicleTypeId,
              status: 1,
              deleted: 0,
            };
            this.logSql(
              "KMS_LIMIT_FIND_FIRST_1",
              this.buildSelectSql(
                "dvi_kms_limit",
                kmsWhere1,
                "ORDER BY `kms_limit_id` DESC LIMIT 1",
              ),
              { where: kmsWhere1 },
            );

            let kmsLimit = await tx.dvi_kms_limit.findFirst({
              where: kmsWhere1,
              select: { kms_limit_id: true, kms_limit: true },
              orderBy: { kms_limit_id: "desc" },
            });

            if (!kmsLimit) {
              const kmsWhere2 = {
                vendor_id: vendorId,
                vendor_vehicle_type_id: vendorVehicleTypeId,
                status: 1,
              };
              this.logSql(
                "KMS_LIMIT_FIND_FIRST_2",
                this.buildSelectSql(
                  "dvi_kms_limit",
                  kmsWhere2,
                  "ORDER BY `kms_limit_id` DESC LIMIT 1",
                ),
                { where: kmsWhere2 },
              );

              kmsLimit = await tx.dvi_kms_limit.findFirst({
                where: kmsWhere2,
                select: { kms_limit_id: true, kms_limit: true },
                orderBy: { kms_limit_id: "desc" },
              });
            }

            kms = {
              kmsLimitId: Number(kmsLimit?.kms_limit_id ?? 0),
              allowedKmPerDayNum: toNum(kmsLimit?.kms_limit),
            };
            kmsLimitCache.set(kmsKey, kms);
          }

          const allowedKmPerDayNum = plan.transport_trip_type === "local" || plan.transport_trip_type === "transfer" ? 0 : kms.allowedKmPerDayNum;

 // PHP parity: Count only OUTSTATION days (travel_type = 2) for allowed KMs calculation
 // This happens AFTER vehicle_details records are created, so we need to count them
 // For now during initial creation, we'll count based on route data when vehicle_details exists
 // Since we don't have vehicle_details yet, we'll use a placeholder and update later
 // PHP: SELECT COUNT(*) WHERE travel_type = '2'
          let outstationDaysCount = 0;

 // Try to get outstation days from existing vehicle_details for this vendor
const existingDetailsWhere = {
  itinerary_plan_id: planId,
  vehicle_type_id: planVehicleTypeId,
  vendor_id: vendorId,
  vendor_vehicle_type_id: vendorVehicleTypeId,
  vendor_branch_id: vendorBranchId,
  travel_type: 2, // outstation
  status: 1,
  deleted: 0,
};

          if (tAny?.dvi_itinerary_plan_vendor_vehicle_details) {
            outstationDaysCount = await tAny.dvi_itinerary_plan_vendor_vehicle_details.count({
              where: existingDetailsWhere,
            });
          }

 // If no existing details yet, assume all days are outstation (will be updated later)
 // This is a temporary value that will be corrected in the update phase
          if (outstationDaysCount === 0) {
            outstationDaysCount = noOfDays;
          }

          const totalAllowedKmsNum =
            allowedKmPerDayNum > 0 ? allowedKmPerDayNum * outstationDaysCount : 0;

          const extraKmRateNum = toNum(vehicle.extra_km_charge) || 0;
          const totalExtraKmsNum =
            totalAllowedKmsNum > 0 ? Math.max(0, Math.ceil(totalOutstationKmNum - totalAllowedKmsNum)) : 0;
          const totalExtraKmsChargeNum = roundMoney(totalExtraKmsNum * extraKmRateNum);

          const pricebookVehicleTypeCandidates = Array.from(
            new Set(
              [
                vendorVehicleTypeId,
                masterVehicleTypeId,
                planVehicleTypeId,
              ].filter((value) => Number(value) > 0),
            ),
          );
          const pbKey = `${vendorId}:${vendorBranchId}:${pricebookVehicleTypeCandidates.join(",")}:${yearStr}:${monthStr}:${kms.kmsLimitId}`;
          let rentalPerDayNum = priceBookCache.get(pbKey);
          if (rentalPerDayNum === undefined) {
            rentalPerDayNum = 0;

            if (kms.kmsLimitId) {
              const col = `day_${dayOfMonth}`;

              for (const pricebookVehicleTypeId of pricebookVehicleTypeCandidates) {
                const pbWhere1 = {
                  year: yearStr,
                  month: monthStr,
                  vendor_id: vendorId,
                  vendor_branch_id: vendorBranchId,
                  vehicle_type_id: pricebookVehicleTypeId,
                  kms_limit_id: kms.kmsLimitId,
                  status: 1,
                  deleted: 0,
                };
                this.logSql(
                  "OUTSTATION_PRICE_BOOK_FIND_FIRST_1",
                  this.buildSelectSql(
                    "dvi_vehicle_outstation_price_book",
                    pbWhere1,
                    "ORDER BY `vehicle_outstation_price_book_id` DESC LIMIT 1",
                  ),
                  { where: pbWhere1 },
                );

                let pb = await tx.dvi_vehicle_outstation_price_book.findFirst({
                  where: pbWhere1,
                });

                if (!pb) {
                  const pbWhere2 = {
                    year: yearStr,
                    month: monthStr,
                    vendor_id: vendorId,
                    vendor_branch_id: vendorBranchId,
                    vehicle_type_id: pricebookVehicleTypeId,
                    kms_limit_id: kms.kmsLimitId,
                    status: 1,
                  };
                  this.logSql(
                    "OUTSTATION_PRICE_BOOK_FIND_FIRST_2",
                    this.buildSelectSql(
                      "dvi_vehicle_outstation_price_book",
                      pbWhere2,
                      "ORDER BY `vehicle_outstation_price_book_id` DESC LIMIT 1",
                    ),
                    { where: pbWhere2 },
                  );

                  pb = await tx.dvi_vehicle_outstation_price_book.findFirst({
                    where: pbWhere2,
                  });
                }

                rentalPerDayNum = toNum((pb as any)?.[col]);
                if (rentalPerDayNum > 0) {
                  break;
                }
              }
            }

            priceBookCache.set(pbKey, rentalPerDayNum);
          }

          const totalRentalNum = plan.transport_trip_type === "local" || plan.transport_trip_type === "transfer" ? 0 : rentalPerDayNum * noOfDays;

 // Aggregate parking charges from hotspot parking charge table
          const parkingAgg = await (tx as any).dvi_itinerary_route_hotspot_parking_charge.aggregate({
            where: {
              itinerary_plan_ID: planId,
              vehicle_type: planVehicleTypeId,
              status: 1,
              deleted: 0,
            },
            _sum: {
              parking_charges_amt: true,
            },
          });
          const totalParkingCharges = Number(parkingAgg._sum?.parking_charges_amt || 0);

 // NOTE: toll/permit charges set to 0 initially because vehicle_details doesn't exist yet
 // They will be aggregated and updated AFTER vehicle_details records are created
          const totalTollCharges = 0;
          const totalPermitCharges = 0;

          const totalDriverCharges = 0;

          const vehicleBaseTotal = totalRentalNum + totalExtraKmsChargeNum +
                                   totalTollCharges + totalParkingCharges +
                                   totalDriverCharges + totalPermitCharges;

 // GST calculation - use vendor_branch GST settings (PHP parity)
          const branchGst = branchGstById.get(vendorBranchId) || { type: 2, percentage: 5 };
          const vehicleGstType = branchGst.type;
          const vehicleGstPercentage = branchGst.percentage;
          const vehicleGstAmount = vehicleGstType === 2
            ? roundMoney((vehicleBaseTotal * vehicleGstPercentage) / 100)
            : 0;

          const vehicleTotalAmount = vehicleBaseTotal;

 // Vendor margin calculation - use values from vendor_details table (PHP parity)
 // Values fetched earlier in the loop from dvi_vendor_details
          const vendorMarginBase = vehicleTotalAmount + vehicleGstAmount;
          const vendorMarginAmount = roundMoney((vendorMarginBase * vendorMarginPercentage) / 100);
          const vendorMarginGstAmount = vendorMarginGstType === 2 ?
            roundMoney((vendorMarginAmount * vendorMarginGstPercentage) / 100) : 0;

          const vehicleGrandTotalNum = roundMoney(
            vehicleTotalAmount + vehicleGstAmount + vendorMarginAmount + vendorMarginGstAmount,
          );

      const baseData: any = {
  itinerary_plan_id: planId,
  itineary_plan_assigned_status: 0,
  vehicle_type_id: planVehicleTypeId,
  vendor_id: vendorId,
  vendor_vehicle_type_id: vendorVehicleTypeId,
  total_vehicle_qty: requiredCount,
  vehicle_count: requiredCount,
  vehicle_id: vehicleId,
  vendor_branch_id: vendorBranchId,
  vehicle_orign: vehicleOrigin,
  outstation_allowed_km_per_day: String(allowedKmPerDayNum),
  total_kms: String(totalKmsNum),
  total_outstation_km: String(totalOutstationKmNum),
  total_time: String(totalTimeStr),
  total_rental_charges: totalRentalNum,
  total_toll_charges: totalTollCharges,
  total_parking_charges: totalParkingCharges,
  total_driver_charges: totalDriverCharges,
  total_permit_charges: totalPermitCharges,
  extra_km_rate: String(extraKmRateNum),
  total_allowed_kms: String(totalAllowedKmsNum),
  total_extra_kms: String(totalExtraKmsNum),
  total_extra_kms_charge: totalExtraKmsChargeNum,
  vehicle_gst_type: vehicleGstType,
  vehicle_gst_percentage: vehicleGstPercentage,
  vehicle_gst_amount: vehicleGstAmount,
  vehicle_total_amount: vehicleTotalAmount,
  vendor_margin_percentage: vendorMarginPercentage,
  vendor_margin_gst_type: vendorMarginGstType,
  vendor_margin_gst_percentage: vendorMarginGstPercentage,
  vendor_margin_amount: vendorMarginAmount,
  vendor_margin_gst_amount: vendorMarginGstAmount,
  vehicle_grand_total: vehicleGrandTotalNum,
  createdby: createdBy,
  createdon: new Date(),
  updatedon: new Date(),
  status: 1,
  deleted: 0,
};

if (currentQty < requiredCount) {
  this.logSql(
    "ELIGIBLE_INSERT",
    this.buildInsertSql(
      "dvi_itinerary_plan_vendor_eligible_list",
      baseData,
    ),
    { data: baseData },
  );

  pendingEligibleCreates.push(baseData);
  vendorIdsUsed.add(vendorId);

  currentQty = requiredCount;
  existingQtyCache.set(comboKey, currentQty);
} else {
const updateWhere = {
  itinerary_plan_id: planId,
  vehicle_type_id: planVehicleTypeId,
  vendor_vehicle_type_id: vendorVehicleTypeId,
  vehicle_id: vehicleId,
  vendor_branch_id: vendorBranchId,
};

  const updateData = { ...baseData, createdon: undefined };

  this.logSql(
    "ELIGIBLE_UPDATE_MANY",
    this.buildUpdateSql(
      "dvi_itinerary_plan_vendor_eligible_list",
      updateData,
      updateWhere,
    ),
    { where: updateWhere, data: updateData },
  );

const updRes =
  await tx.dvi_itinerary_plan_vendor_eligible_list.updateMany({
    where: updateWhere,
    data: updateData,
  });
}
        }
      }
    }
    stageStartedAt = logStageTiming('vendor_vehicle_master_lookup', vendorLookupStartedAt, {
      vehicleTypes: requiredVehicleTypeIds.length,
      vendorCount: vendorIdsUsed.size,
    });
    stageStartedAt = logStageTiming('branch_lookup', vendorLookupStartedAt, {
      vendorCount: vendorIdsUsed.size,
    });
    stageStartedAt = logStageTiming('rate_lookup', vendorLookupStartedAt, {
      vehicleTypes: requiredVehicleTypeIds.length,
      vendorCount: vendorIdsUsed.size,
    });

    const dedupedEligibleCreates = dedupeBufferedRows(
      pendingEligibleCreates,
      buildEligiblePersistenceKey,
    );
    if (pendingEligibleCreates.length !== dedupedEligibleCreates.length) {
 console.log('[VEHICLE_ELIGIBLE_BUFFER_DEDUPE]', {
        planId,
        bufferedRows: pendingEligibleCreates.length,
        dedupedRows: dedupedEligibleCreates.length,
      });
    }

    if (dedupedEligibleCreates.length > 0) {
      const createManyResult = await tx.dvi_itinerary_plan_vendor_eligible_list.createMany({
        data: dedupedEligibleCreates,
      });
      inserted += dedupedEligibleCreates.length;
      if (debugVehicleTrace) {
 console.log('[ELIGIBLE_CREATE_MANY_DONE]', {
          planId,
          createdRows: dedupedEligibleCreates.length,
          resultCount: Number((createManyResult as any)?.count ?? dedupedEligibleCreates.length),
        });
      }
    }
    stageStartedAt = logStageTiming('eligible_insert_rows', stageStartedAt, {
      insertedRows: dedupedEligibleCreates.length,
    });
    const duplicateEligibleRowsDeleted = await cleanupDuplicateEligibleRows();
    if (duplicateEligibleRowsDeleted > 0) {
 console.log('[VEHICLE_ELIGIBLE_PERSISTED_DEDUPE]', {
        planId,
        deletedRows: duplicateEligibleRowsDeleted,
      });
    }

    const vendorIdList = Array.from(vendorIdsUsed);

    if (vendorIdList.length > 0) {
   const delWhere = {
  itinerary_plan_id: planId,
  vendor_id: { notIn: vendorIdList },
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
};
      this.logSql(
        "ELIGIBLE_DELETE_UNUSED_VENDORS",
        this.buildDeleteSql("dvi_itinerary_plan_vendor_eligible_list", delWhere),
        { where: delWhere },
      );
      const delRes =
        await tx.dvi_itinerary_plan_vendor_eligible_list.deleteMany({
          where: delWhere,
        });
    } else {
      const delAllWhere = {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
};
      this.logSql(
        "ELIGIBLE_DELETE_ALL_NO_VENDOR_MATCH",
        this.buildDeleteSql("dvi_itinerary_plan_vendor_eligible_list", delAllWhere),
        { where: delAllWhere },
      );
      const delAllRes =
        await tx.dvi_itinerary_plan_vendor_eligible_list.deleteMany({
          where: delAllWhere },
      );
    }

    const resetWhere = {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
};
    const resetData = { itineary_plan_assigned_status: 0 };
    this.logSql(
      "ELIGIBLE_RESET_ASSIGNED",
      this.buildUpdateSql(
        "dvi_itinerary_plan_vendor_eligible_list",
        resetData,
        resetWhere,
      ),
      { where: resetWhere, data: resetData },
    );
    const resetRes =
      await tx.dvi_itinerary_plan_vendor_eligible_list.updateMany({
        where: resetWhere,
        data: resetData,
      });

    // Do not select the cheapest vendor here.
// Final assignments are applied after all vehicle totals are recalculated,
// so a persisted manual selection can be restored correctly.
   const cleanWhere = {
  itinerary_plan_id: planId,
  vehicle_type_id: scopedRebuild
    ? {
        in: affectedVehicleTypeIds.filter(
          (id) => !requiredVehicleTypeIds.includes(id),
        ),
      }
    : {
        notIn: requiredVehicleTypeIds,
      },
};
    this.logSql(
      "ELIGIBLE_DELETE_UNUSED_TYPES",
      this.buildDeleteSql("dvi_itinerary_plan_vendor_eligible_list", cleanWhere),
      { where: cleanWhere },
    );
    const cleanRes =
      await tx.dvi_itinerary_plan_vendor_eligible_list.deleteMany({
        where: cleanWhere },
    );
    stageStartedAt = logStageTiming('eligible_row_building', stageStartedAt, {
      eligibleInsertRows: dedupedEligibleCreates.length,
      eligibleTypes: requiredVehicleTypeIds.length,
    });

    if (typeof args.beforeVehicleDetailsBuild === 'function') {
      const eligibleVehicleCount = await tx.dvi_itinerary_plan_vendor_eligible_list.count({
        where: {
          itinerary_plan_id: planId,
          status: 1,
          deleted: 0,
        },
      });
      const permitCostStageStartedAt = Date.now();
      await args.beforeVehicleDetailsBuild({
        tx,
        planId,
        createdBy,
        routeCount: totalNoOfPlanRouteDetails,
        eligibleVehicleCount,
      });
      stageStartedAt = logStageTiming('permit_cost_lookup', permitCostStageStartedAt, {
        routeCount: totalNoOfPlanRouteDetails,
        eligibleVehicleCount,
      });
    }
    stageStartedAt = logStageTiming('before_vehicle_details_callback', stageStartedAt);

 // ---------------------------------------------------------------------
 // BUILD dvi_itinerary_plan_vendor_vehicle_details
 // FOR ALL ELIGIBLES (PHP parity - creates for both assigned and non-assigned)
 // ---------------------------------------------------------------------
    if (tAny?.dvi_itinerary_plan_vendor_vehicle_details && totalNoOfPlanRouteDetails > 0) {
     const delDetailsWhere2: any = {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
};
      if (debugVehicleTrace) {
        const existingCount = await tAny.dvi_itinerary_plan_vendor_vehicle_details.count({
          where: { itinerary_plan_id: planId },
        });
 console.log('[VEHICLE_DETAILS_DELETE_BEFORE]', { planId, existingCount });
      }
      this.logSql(
        "VENDOR_VEHICLE_DETAILS_DELETE_MANY_2",
        this.buildDeleteSql("dvi_itinerary_plan_vendor_vehicle_details", delDetailsWhere2),
        { where: delDetailsWhere2 },
      );
      const delDetRes2 =
        await tAny.dvi_itinerary_plan_vendor_vehicle_details.deleteMany({
          where: delDetailsWhere2 },
      );
      if (debugVehicleTrace) {
        const remainingCount = await tAny.dvi_itinerary_plan_vendor_vehicle_details.count({
          where: { itinerary_plan_id: planId },
        });
 console.log('[VEHICLE_DETAILS_DELETE_AFTER]', { planId, remainingCount, deleteResult: delDetRes2 });
      }
      stageStartedAt = logStageTiming('vehicle_detail_delete_old_rows', stageStartedAt, {
        deletedRows: Number((delDetRes2 as any)?.count ?? 0),
      });
   const eligiblesWhere = {
  itinerary_plan_id: planId,
  ...(scopedRebuild
    ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
    : {}),
  status: 1,
  deleted: 0,
};
      this.logSql(
        "ELIGIBLE_FIND_ALL_FOR_DETAILS",
        this.buildSelectSql(
          "dvi_itinerary_plan_vendor_eligible_list",
          eligiblesWhere,
        ),
        { where: eligiblesWhere },
      );

      const rawEligibles: any[] =
        await tx.dvi_itinerary_plan_vendor_eligible_list.findMany({
          where: eligiblesWhere },
      );
      const { rows: eligibles } = await filterActiveVendorCandidateRows<any>(tx, rawEligibles);
      if (debugVehicleTrace) {
 console.log('[VEHICLE_ELIGIBLE_ROWS_FOR_BUILD]', {
          planId,
          rawCount: rawEligibles.length,
          count: eligibles.length,
          rows: eligibles.map((x: any) => ({
            eligibleId: Number(x.itinerary_plan_vendor_eligible_ID ?? 0),
            vehicleTypeId: Number(x.vehicle_type_id ?? 0),
            vendorVehicleTypeId: Number(x.vendor_vehicle_type_id ?? 0),
            vehicleId: Number(x.vehicle_id ?? 0),
            vendorId: Number(x.vendor_id ?? 0),
            vendorBranchId: Number(x.vendor_branch_id ?? 0),
            assignedStatus: Number(x.itineary_plan_assigned_status ?? 0),
            deleted: Number(x.deleted ?? 0),
            status: Number(x.status ?? 0),
          })),
        });
      }
      if (process.env.DEBUG_LOCAL_KM_FIX === 'true') {
        this.log('VEHICLE_ELIGIBLE_ROWS', {
          planId,
          rawCount: rawEligibles.length,
          count: eligibles.length,
          rows: eligibles.map((x: any) => ({
            itinerary_plan_vendor_eligible_ID: x.itinerary_plan_vendor_eligible_ID,
            vehicle_id: x.vehicle_id,
            vehicle_type_id: x.vehicle_type_id,
            assigned_status: x.itineary_plan_assigned_status,
            deleted: x.deleted,
            status: x.status,
          })),
        });
      }
      stageStartedAt = logStageTiming('vehicle_detail_row_assembly_start', stageStartedAt, {
        routeCount: totalNoOfPlanRouteDetails,
        eligibleCount: eligibles.length,
      });

    const travelType = Number(plan.itinerary_type ?? 0) || 2; // 1=local, 2=outstation

 // keep helper call for logging / debugging (no hotspot override)
      const routeKmMap = await this.buildRouteKmMap(tx, planId, routes);

 // Overall trip local rule: if itinerary starts and ends in same normalized city, force LOCAL usage.
      const firstRoute = routes[0];
      const lastRoute = routes[routes.length - 1];
      const overallStartCityRaw = firstRoute
        ? (await getStoredLocationCity(tx, String(firstRoute.location_name || ''), buildCache)) || String(firstRoute.location_name || '')
        : '';
      const overallEndCityRaw = lastRoute
        ? (await getStoredLocationCity(tx, String(lastRoute.next_visiting_location || ''), buildCache)) || String(lastRoute.next_visiting_location || '')
        : '';
      const forceLocalTrip =
        normalizeCityToken(overallStartCityRaw) !== '' &&
        normalizeCityToken(overallStartCityRaw) === normalizeCityToken(overallEndCityRaw);

      const originVendors = await tx.dvi_vendor_details.findMany({
        where: { vendor_id: { in: [...new Set(eligibles.map((e) => Number(e.vendor_id ?? 0)))] }, deleted: 0 },
        select: { vendor_id: true, vendor_origin_latitude: true, vendor_origin_longitude: true },
      });
      const originVendorById = new Map(originVendors.map((vendor) => [vendor.vendor_id, vendor]));

      explicitCandidate: for (const e of eligibles) {
        const eligibleId = Number(e.itinerary_plan_vendor_eligible_ID ?? 0);
        if (!eligibleId) continue;

        const vehicleTypeId = Number(e.vehicle_type_id ?? 0);
        const vendorId = Number(e.vendor_id ?? 0);
        const vvtId = Number(e.vendor_vehicle_type_id ?? 0);
        const vehicleId = Number(e.vehicle_id ?? 0);
        const vendorBranchId = Number(e.vendor_branch_id ?? 0);
        const qty = Number(e.total_vehicle_qty ?? 1) || 1;
        if (debugVehicleTrace) {
 console.log('[VEHICLE_ELIGIBLE_BUILD_START]', {
            planId,
            eligibleId,
            vehicleTypeId,
            vendorVehicleTypeId: vvtId,
            vehicleId,
            assignedStatus: Number(e.itineary_plan_assigned_status ?? 0),
            routeCount: routes.length,
          });
        }

 // Get vehicle details from dvi_vehicle table (PHP joins dvi_vehicle + dvi_vendor_vehicle_types)
 // In dvi_vehicle, vehicle_type_id actually stores vendor_vehicle_type_ID
        const vehicle = await tx.dvi_vehicle.findUnique({
          where: { vehicle_id: vehicleId },
          select: {
            vehicle_location_id: true,
            vehicle_origin_latitude: true,
            vehicle_origin_longitude: true,
            extra_km_charge: true,
            extra_hour_charge: true,
            early_morning_charges: true,
            evening_charges: true,
            vendor_id: true,
            vendor_branch_id: true,
 vehicle_type_id: true // This is actually vendor_vehicle_type_ID
          }
        });

        if (!vehicle) continue;

 // Support both legacy and modern storage:
 // - legacy dvi_vehicle.vehicle_type_id = vendor_vehicle_type_ID
 // - modern dvi_vehicle.vehicle_type_id = master vehicle_type_id
        let vendorVehicleType = await tx.dvi_vendor_vehicle_types.findUnique({
          where: { vendor_vehicle_type_ID: vvtId || 0 },
          select: {
            driver_batta: true,
            food_cost: true,
            accomodation_cost: true,
            extra_cost: true,
            driver_early_morning_charges: true,
            driver_evening_charges: true
          }
        });

        if (!vendorVehicleType) {
          const masterVehicleTypeCandidates = Array.from(
            new Set(
              [
                Number(vehicle.vehicle_type_id || 0),
                vehicleTypeId,
              ].filter((value) => value > 0),
            ),
          );

          if (masterVehicleTypeCandidates.length > 0) {
            vendorVehicleType = await tx.dvi_vendor_vehicle_types.findFirst({
              where: {
                vendor_id: vendorId,
                vehicle_type_id: { in: masterVehicleTypeCandidates },
                status: 1,
                deleted: 0,
              },
              select: {
                driver_batta: true,
                food_cost: true,
                accomodation_cost: true,
                extra_cost: true,
                driver_early_morning_charges: true,
                driver_evening_charges: true
              },
              orderBy: { vendor_vehicle_type_ID: "asc" },
            });
          }
        }

        if (!vendorVehicleType) continue;

 // Get vehicle origin details from dvi_stored_locations
        const vehicleLocationId = vehicle.vehicle_location_id || 0;

        // Match the upgrade preview's branch-city fallback.
        const originBranch = await tx.dvi_vendor_branches.findUnique({
          where: { vendor_branch_id: vendorBranchId },
          select: {
            vendor_branch_city: true,
            vendor_branch_location: true,
          },
        });

        const originBranchCity = originBranch
          ? await tx.dvi_cities.findFirst({
              where: {
                id: originBranch.vendor_branch_city,
                deleted: 0,
              },
              select: { name: true },
            })
          : null;

        const fallbackOrigin = String(
          originBranchCity?.name || originBranch?.vendor_branch_location || ''
        ).trim();

        const { getVehicleLocationDetails } =
          await import('./vehicle-calculation.helpers');

        const resolvedVehicleLocationDetails =
          await getVehicleLocationDetails(
            tx,
            vehicleLocationId,
            fallbackOrigin,
            fallbackOrigin,
            {
              ...buildCache,
              vehicleLocationDetails: new Map(),
            },
          );
        const originCoordinates = resolveVehicleOriginCoordinates(vehicle, originVendorById.get(vendorId) ?? null, resolvedVehicleLocationDetails);
        const vehicleLocationDetails = { ...resolvedVehicleLocationDetails, ...originCoordinates };

 // Build calculation context
        const eligibleCompositeKey = `${vendorId}:${vendorBranchId}:${vvtId}:${vehicleId}`;
        const selectedTimeLimitId =
          Number(selectedTimeLimitByEligible[String(eligibleId)] ?? 0) ||
          Number(selectedTimeLimitByEligible[eligibleCompositeKey] ?? 0) ||
          0;

        const calcCtx: VehicleCalculationContext = {
          prisma: tx,
          allowLocalRouteTollEstimate: true, // Actual use requires explicit non-production env flag and vehicle class mapping.

          itinerary_plan_ID: planId,
          vehicle_type_id: vehicleTypeId,
          vendor_id: vendorId,
          vendor_vehicle_type_ID: vvtId,
          vendor_branch_id: vendorBranchId,
          vehicle_location_id: vehicleLocationId,
          vehicle_origin: vehicleLocationDetails.origin,
          vehicle_origin_city: vehicleLocationDetails.city,
          vehicle_origin_has_custom_coordinates: originCoordinates !== resolvedVehicleLocationDetails,
          vehicle_origin_latitude: vehicleLocationDetails.latitude,
          vehicle_origin_longitude: vehicleLocationDetails.longitude,
 extra_km_charge: toNum(vehicle.extra_km_charge), // From dvi_vehicle
          extra_hour_charge: toNum(vehicle.extra_hour_charge),
          selected_time_limit_id: selectedTimeLimitId || undefined,
          force_local_trip: forceLocalTrip,
          transport_trip_type: readTransportTripType(plan.transport_trip_type),
          transport_local_package_hours: plan.transport_local_package_hours,
          transport_local_package_km: plan.transport_local_package_km,
          buildCache,
 get_kms_limit: 250, // Default outstation KM limit
          driver_batta: toNum(vendorVehicleType.driver_batta),
          food_cost: toNum(vendorVehicleType.food_cost),
          accomodation_cost: toNum(vendorVehicleType.accomodation_cost),
          extra_cost: toNum(vendorVehicleType.extra_cost),
          driver_early_morning_charges: toNum(vendorVehicleType.driver_early_morning_charges),
          driver_evening_charges: toNum(vendorVehicleType.driver_evening_charges),
 early_morning_charges: toNum(vehicle.early_morning_charges), // From dvi_vehicle
 evening_charges: toNum(vehicle.evening_charges) // From dvi_vehicle
        };

        let previous_destination_city = '';
        let route_count = 0;
        const total_routes = routes.length;

        for (const r of routes) {
          route_count++;
          const routeId = Number(r.itinerary_route_ID ?? 0);
          if (!routeId) continue;

          const routeDate = safeDate(r.itinerary_route_date) || routeDateBase;
          if (debugVehicleTrace) {
 console.log('[VEHICLE_ROUTE_LOOP_START]', {
              planId,
              eligibleId,
              routeId,
              routeDate: routeDate.toISOString(),
              vehicleTypeId,
              vendorVehicleTypeId: vvtId,
              vehicleId,
            });
          }
          const routeDateKey = routeDate.toISOString().slice(0, 10);
          const prevRoute = route_count > 1 ? (routes[route_count - 2] as any) : null;
          const prevRouteDate = prevRoute ? (safeDate(prevRoute.itinerary_route_date) || routeDateBase) : null;
          const prevRouteDateKey = prevRouteDate ? prevRouteDate.toISOString().slice(0, 10) : null;
          const isFirstRouteOfDay = !prevRouteDateKey || prevRouteDateKey !== routeDateKey;
          const nextRoute = routes[route_count] as any;
          const nextRouteDate = nextRoute ? (safeDate(nextRoute.itinerary_route_date) || routeDateBase) : null;
          const nextRouteDateKey = nextRouteDate ? nextRouteDate.toISOString().slice(0, 10) : null;
          const isLastRouteOfDay = !nextRouteDateKey || nextRouteDateKey !== routeDateKey;

          const fromLoc = (r.location_name ?? null) as any;
          const toLoc = (r.next_visiting_location ?? null) as any;

 // Build route data for calculation
          const routeData: RouteData = {
            itinerary_route_ID: routeId,
            itinerary_route_date: routeDate,
            location_name: fromLoc,
            next_visiting_location: toLoc,
            no_of_km: r.no_of_km,
            vehicle_usage: r.vehicle_usage,
            own_transport_confirmed: r.own_transport_confirmed,
            route_start_time: r.route_start_time instanceof Date
              ? [
                  r.route_start_time.getUTCHours(),
                  r.route_start_time.getUTCMinutes(),
                  r.route_start_time.getUTCSeconds(),
                ].map(value => String(value).padStart(2, '0')).join(':')
              : r.route_start_time ?? undefined,
            route_end_time: r.route_end_time instanceof Date
              ? [
                  r.route_end_time.getUTCHours(),
                  r.route_end_time.getUTCMinutes(),
                  r.route_end_time.getUTCSeconds(),
                ].map(value => String(value).padStart(2, '0')).join(':')
              : r.route_end_time ?? undefined
          };
          if (process.env.DEBUG_LOCAL_KM_FIX === 'true') {
            this.log('VEHICLE_ROUTE_LOOP_START', {
              planId,
              routeId,
              routeDay: r.no_of_days,
              location_name: routeData.location_name,
              next_visiting_location: routeData.next_visiting_location,
              vehicle_id: vehicleId,
              vendor_id: vendorId,
            });
            this.log('VEHICLE_CALC_CALL', {
              planId,
              routeId,
              route_count,
              total_routes,
              vehicle_id: vehicleId,
              vendor_id: vendorId,
            });
          }
          if (debugVehicleTrace) {
 console.log('[VEHICLE_CALC_CALL]', {
              planId,
              eligibleId,
              routeId,
              route_count,
              total_routes,
              vehicleTypeId,
              vendorVehicleTypeId: vvtId,
              vehicleId,
            });
          }
          if (process.env.DEBUG_DVI20260594_INSERT === 'true') {
            this.log('VEHICLE_CALC_INPUT', {
              route_count,
              total_routes,
              route_id: routeData.itinerary_route_ID,
              location_name: routeData.location_name,
              next_visiting_location: routeData.next_visiting_location,
              no_of_km: routeData.no_of_km,
              vehicle_id: vehicleId,
              vendor_id: vendorId,
              vendor_branch_id: vendorBranchId,
              vehicle_origin: calcCtx.vehicle_origin,
              vehicle_origin_city: calcCtx.vehicle_origin_city,
              vehicle_origin_latitude: calcCtx.vehicle_origin_latitude,
              vehicle_origin_longitude: calcCtx.vehicle_origin_longitude,
            });
          }

 // Calculate all route details using PHP-parity logic
          calculateRouteVehicleDetailsCallCount += 1;
          let result: Awaited<ReturnType<typeof calculateRouteVehicleDetails>>;
          try {
            result = await calculateRouteVehicleDetails(
              calcCtx,
              routeData,
              route_count,
              total_routes,
              previous_destination_city,
              isLastRouteOfDay,
              isFirstRouteOfDay
            );
          } catch (error) {
            if (!(error instanceof ExplicitTransportPricingError)) throw error;
            // Remove all partial days for this candidate; no partial or zero-rate quotation.
            for (let i = pendingVehicleDetailCreates.length - 1; i >= 0; i--) {
              if (Number(pendingVehicleDetailCreates[i].itinerary_plan_vendor_eligible_ID) === eligibleId) pendingVehicleDetailCreates.splice(i,1);
            }
            await tx.dvi_itinerary_plan_vendor_eligible_list.update({where:{itinerary_plan_vendor_eligible_ID:eligibleId},data:{status:0,itineary_plan_assigned_status:0,vehicle_grand_total:0,vehicle_total_amount:0,total_rental_charges:0}});
            console.warn('[EXPLICIT_TRANSPORT_RATE_UNAVAILABLE]',{planId,eligibleId,message:error.message});
            continue explicitCandidate;
          }
          permitLookupCount += 1;
          if (debugVehicleTrace) {
 console.log('[VEHICLE_CALC_RETURN]', {
              planId,
              eligibleId,
              routeId,
              travel_type: result.travel_type,
              time_limit_id: result.time_limit_id,
              kms_limit_id: result.kms_limit_id,
              TOTAL_PICKUP_KM: result.TOTAL_PICKUP_KM,
              TOTAL_RUNNING_KM: result.TOTAL_RUNNING_KM,
              SIGHT_SEEING_TRAVELLING_KM: result.SIGHT_SEEING_TRAVELLING_KM,
              TOTAL_DROP_KM: result.TOTAL_DROP_KM,
              TOTAL_KM: result.TOTAL_KM,
              vehicle_cost_for_the_day: result.vehicle_cost_for_the_day,
              TOTAL_VEHICLE_AMOUNT: result.TOTAL_VEHICLE_AMOUNT,
            });
          }
          if (process.env.DEBUG_LOCAL_KM_FIX === 'true') {
            this.log('VEHICLE_CALC_RETURN', {
              planId,
              routeId,
              TOTAL_PICKUP_KM: result.TOTAL_PICKUP_KM,
              TOTAL_RUNNING_KM: result.TOTAL_RUNNING_KM,
              SIGHT_SEEING_TRAVELLING_KM: result.SIGHT_SEEING_TRAVELLING_KM,
              TOTAL_DROP_KM: result.TOTAL_DROP_KM,
              TOTAL_KM: result.TOTAL_KM,
            });
          }

 // Debug: log calculation result for each route
          this.log('VEHICLE_DETAIL_CALC', {
            routeId,
            vendorId,
            vendorVehicleTypeId: vvtId,
            vehicleId,
            vehicle_cost_for_the_day: result.vehicle_cost_for_the_day,
            travel_type: result.travel_type,
            time_limit_id: result.time_limit_id,
            total_km: result.TOTAL_KM,
            pricebook_debug: {
              total_allowed_local_km: result.TOTAL_ALLOWED_LOCAL_KM,
              total_local_extra_km: result.TOTAL_LOCAL_EXTRA_KM,
              total_local_extra_km_charges: result.TOTAL_LOCAL_EXTRA_KM_CHARGES
            }
          });

          if (calcCtx.vendor_id === 60 && calcCtx.vehicle_type_id === 37 && vehicleId === 438) {
  console.log('[UPGRADE_REBUILD_TIME_PROOF]', JSON.stringify({
    routeId: routeData.itinerary_route_ID,
    start: routeData.route_start_time,
    end: routeData.route_end_time,
    origin: calcCtx.vehicle_origin,
    pickup: result.TOTAL_PICKUP_DURATION,
    drop: result.TOTAL_DROP_DURATION,
    morningHours: result.morning_extra_time,
    eveningHours: result.evening_extra_time,
    rates: {
      morningDriver: calcCtx.driver_early_morning_charges,
      morningVehicle: calcCtx.early_morning_charges,
      eveningDriver: calcCtx.driver_evening_charges,
      eveningVehicle: calcCtx.evening_charges
    },
    charges: {
      morningDriver: result.DRIVER_MORINING_CHARGES,
      morningVehicle: result.VENDOR_VEHICLE_MORNING_CHARGES,
      eveningDriver: result.DRIVER_EVEINING_CHARGES,
      eveningVehicle: result.VENDOR_VEHICLE_EVENING_CHARGES
    }
  }));
}
const hasRealTravelForDisplay = Number(result.TOTAL_KM || 0) > 0;

          const isEdgeLocalTransferRoute =
            Number(result.travel_type || 0) === 1 &&
            (route_count === 1 || route_count === total_routes) &&
            hasRealTravelForDisplay;

 // Preserve all outstation day rows, including hotel-stay days with 0 km.
 // PHP keeps these rows in the itinerary timeline, and dropping them
 // causes vendor day counts to shrink incorrectly on transportation + hotel trips.
          const isOutstationRowWithoutRate =
            Number(result.travel_type || 0) === 2;

          const routeLocationName = String((routeData as any)?.location_name || '').trim().toLowerCase();
          const routeNextLocationName = String((routeData as any)?.next_visiting_location || '').trim().toLowerCase();
          const isLocalHotelStayRoute =
            Number(result.travel_type || 0) === 1 &&
            routeLocationName.length > 0 &&
            routeLocationName === routeNextLocationName;

          const shouldPreserveZeroCostRoute =
            plan.transport_trip_type === "local" || isEdgeLocalTransferRoute || isOutstationRowWithoutRate || isLocalHotelStayRoute;

 // Preserve visible travel rows even when rate setup is missing.
 // We want the UI to show "Rates not available", not silently remove the day.
          if (result.vehicle_cost_for_the_day === 0 && !shouldPreserveZeroCostRoute) {
            this.log('SKIP_ZERO_COST', { routeId, vendorId, vvtId, vehicleId });
            if (debugVehicleTrace) {
 console.log('[SKIP_ZERO_COST]', {
                planId,
                eligibleId,
                routeId,
                vehicleTypeId,
                vendorVehicleTypeId: vvtId,
                timeLimitId: result.time_limit_id,
                travelType: result.travel_type,
                vehicleCost: result.vehicle_cost_for_the_day,
                reason: 'vehicle_cost_for_the_day_zero',
              });
            }
            continue;
          }
          if (result.vehicle_cost_for_the_day === 0 && shouldPreserveZeroCostRoute) {
 console.log('[PRESERVE_ZERO_COST_ROUTE_FOR_UNAVAILABLE_RATE]', {
              planId,
              eligibleId,
              routeId,
              route_count,
              total_routes,
              totalKm: result.TOTAL_KM,
              travelType: result.travel_type,
              vehicleTypeId,
              vendorVehicleTypeId: vvtId,
              vehicleId,
            });
          }

 // Helper: convert "HH:MM:SS" to Date object for DateTime fields
          function toTimeDate(val: any): Date | null {
            if (!val) return null;
            if (val instanceof Date) return val;
            if (typeof val === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(val)) {
              return timeStringToPrismaTime(val);
            }
            return null;
          }
 // Helper: ensure string or null for varchar fields
          function toTimeString(val: any): string | null {
            if (!val) return null;
            if (typeof val === 'string') return val;
            if (val instanceof Date) {
              return val.toISOString().split('T')[1].substring(0, 8);
            }
            return String(val);
          }

          const detailsData: any = {
            itinerary_plan_vendor_eligible_ID: eligibleId,
            itinerary_plan_id: planId,
            itinerary_route_id: routeId,
            itinerary_route_date: routeDate as any,
            vehicle_type_id: vehicleTypeId,
            vehicle_qty: qty,
            vendor_id: vendorId,
            vendor_vehicle_type_id: vvtId,
            vehicle_id: vehicleId,
            vendor_branch_id: vendorBranchId,
            time_limit_id: result.time_limit_id,
            kms_limit_id: result.kms_limit_id,
            travel_type: result.travel_type,
            itinerary_route_location_from: fromLoc,
            itinerary_route_location_to: toLoc,

 // Distance fields (strings from calculation)
            total_running_km: result.TOTAL_RUNNING_KM,
            total_running_time: toTimeDate(result.TOTAL_TRAVELLING_TIME),
            total_siteseeing_km: result.SIGHT_SEEING_TRAVELLING_KM,
            total_siteseeing_time: toTimeDate(result.SIGHT_SEEING_TRAVELLING_TIME),
            total_pickup_km: result.TOTAL_PICKUP_KM,
            total_pickup_duration: toTimeDate(result.TOTAL_PICKUP_DURATION),
            total_drop_km: result.TOTAL_DROP_KM,
            total_drop_duration: toTimeDate(result.TOTAL_DROP_DURATION),
            total_extra_km: result.TOTAL_LOCAL_EXTRA_KM.toFixed(2),
            extra_km_rate: calcCtx.extra_km_charge,
            total_extra_km_charges: result.TOTAL_LOCAL_EXTRA_KM_CHARGES,
            total_travelled_km: result.TOTAL_KM,
            total_travelled_time: toTimeString(result.TOTAL_TIME),

 // Money fields (numbers from calculation)
            vehicle_rental_charges: result.vehicle_cost_for_the_day,
            vehicle_toll_charges: result.VEHICLE_TOLL_CHARGE,
            vehicle_parking_charges: result.VEHICLE_PARKING_CHARGE,
            vehicle_driver_charges: result.TOTAL_DRIVER_CHARGES,
            vehicle_permit_charges: result.permit_charges,
            before_6_am_extra_time: toTimeString(result.morning_extra_time),
            after_8_pm_extra_time: toTimeString(result.evening_extra_time),
            before_6_am_charges_for_driver: result.DRIVER_MORINING_CHARGES,
            before_6_am_charges_for_vehicle: result.VENDOR_VEHICLE_MORNING_CHARGES,
            after_8_pm_charges_for_driver: result.DRIVER_EVEINING_CHARGES,
            after_8_pm_charges_for_vehicle: result.VENDOR_VEHICLE_EVENING_CHARGES,
            total_vehicle_amount: result.TOTAL_VEHICLE_AMOUNT,

            createdby: createdBy,
            createdon: new Date(),
            updatedon: new Date(),
            status: 1,
            deleted: 0,
          };
          const pickupDebug = (result as any).PICKUP_DEBUG || {};
          const insertDebugPayload = {
            planId,
            itineraryPlanVendorEligibleId: eligibleId,
            vendorId,
            vendorBranchId,
            vendorVehicleTypeId: vvtId,
            vehicleId,
            vehicleOrigin: String(calcCtx.vehicle_origin || ''),
            routeId,
            routeDate: routeDate.toISOString(),
            routeFrom: String(fromLoc || ''),
            routeTo: String(toLoc || ''),
            pickupFrom: String(pickupDebug?.pickupFrom || ''),
            pickupTo: String(pickupDebug?.pickupTo || ''),
            total_pickup_km: detailsData.total_pickup_km,
            total_pickup_duration: toTimeString(detailsData.total_pickup_duration),
            total_running_km: detailsData.total_running_km,
            total_siteseeing_km: detailsData.total_siteseeing_km,
            total_drop_km: detailsData.total_drop_km,
            total_travelled_km: detailsData.total_travelled_km,
            matchedStoredLocationId: pickupDebug?.matchedStoredLocationId ?? null,
            matchedStoredLocationSource: pickupDebug?.matchedStoredLocationSource ?? null,
            matchedStoredLocationDestination: pickupDebug?.matchedStoredLocationDestination ?? null,
            matchedStoredLocationDistance: pickupDebug?.matchedStoredLocationDistance ?? null,
            calculationSource: pickupDebug?.calculationSource ?? 'unknown',
          };
 console.log('[VEHICLE_DETAIL_INSERT_DEBUG]', insertDebugPayload);
          const pickupKmNumeric = Number(result.TOTAL_PICKUP_KM || 0);
          if (pickupKmNumeric > 1000) {
 console.error('[VEHICLE_PICKUP_KM_SUSPICIOUS]', insertDebugPayload);
            const strictVehicleKmValidation =
              String(process.env.STRICT_VEHICLE_KM_VALIDATION || '').trim() === '1';
            const reliableFallbackExists = ['stored_location', 'haversine', 'existing_db'].includes(
              String(pickupDebug?.calculationSource || 'unknown'),
            );
            if (strictVehicleKmValidation) {
              throw new Error(
                `Suspicious pickup KM ${pickupKmNumeric} for plan ${planId}, route ${routeId}, eligible ${eligibleId}`,
              );
            }
            if (!reliableFallbackExists) {
              detailsData.total_pickup_km = '0.00';
              detailsData.total_pickup_duration = null;
            }
          }
          const dropKmNumeric = Number(result.TOTAL_DROP_KM || 0);
          if (route_count !== total_routes && dropKmNumeric > 0) {
 console.error('[VEHICLE_DROP_KM_NON_FINAL_ROUTE]', {
              ...insertDebugPayload,
              route_count,
              total_routes,
              dropKmNumeric,
            });
            detailsData.total_drop_km = '0.00';
            detailsData.total_drop_duration = null;
            detailsData.total_travelled_km = (
              Number(detailsData.total_pickup_km || 0) +
              Number(detailsData.total_running_km || 0) +
              Number(detailsData.total_siteseeing_km || 0)
            ).toFixed(2);
          }

          this.logSql(
            "VENDOR_VEHICLE_DETAILS_INSERT",
            this.buildInsertSql(
              "dvi_itinerary_plan_vendor_vehicle_details",
              detailsData,
            ),
            { data: detailsData },
          );
          if (process.env.DEBUG_LOCAL_KM_FIX === 'true') {
            this.log('VEHICLE_DETAIL_INSERT_ATTEMPT', {
              planId,
              routeId,
              data: detailsData,
            });
          }

          insertAttemptCount++;
          if (debugVehicleTrace) {
 console.log('[VEHICLE_DETAIL_INSERT_ATTEMPT]', {
              planId,
              eligibleId,
              routeId,
              routeDate: routeDate.toISOString(),
              vehicleTypeId,
              vendorVehicleTypeId: vvtId,
              vehicleId,
              pickupKm: result.TOTAL_PICKUP_KM,
              runningKm: result.TOTAL_RUNNING_KM,
              sightseeingKm: result.SIGHT_SEEING_TRAVELLING_KM,
              dropKm: result.TOTAL_DROP_KM,
              totalKm: result.TOTAL_KM,
              rental: result.vehicle_cost_for_the_day,
              totalAmount: result.TOTAL_VEHICLE_AMOUNT,
            });
          }
          if (process.env.DEBUG_DVI20260594_INSERT === 'true') {
            this.log('VEHICLE_DETAILS_INSERT_DATA', {
              itinerary_plan_id: detailsData.itinerary_plan_id,
              itinerary_route_id: detailsData.itinerary_route_id,
              itinerary_route_location_from: detailsData.itinerary_route_location_from,
              itinerary_route_location_to: detailsData.itinerary_route_location_to,
              total_pickup_km: detailsData.total_pickup_km,
              total_running_km: detailsData.total_running_km,
              total_siteseeing_km: detailsData.total_siteseeing_km,
              total_drop_km: detailsData.total_drop_km,
              total_travelled_km: detailsData.total_travelled_km,
            });
          }
          pendingVehicleDetailCreates.push(detailsData);

 // Update previous destination city for next iteration
          previous_destination_city = await getStoredLocationCityCached(String(toLoc || ''));
        }
      }
    }
    stageStartedAt = logStageTiming('vehicle_detail_calculation_loop', stageStartedAt, {
      vehicleDetailRowsPrepared: pendingVehicleDetailCreates.length,
    });
    const dedupedVehicleDetailCreates = dedupeBufferedRows(
      pendingVehicleDetailCreates,
      buildVehicleDetailPersistenceKey,
    );
    if (pendingVehicleDetailCreates.length !== dedupedVehicleDetailCreates.length) {
 console.log('[VEHICLE_DETAIL_BUFFER_DEDUPE]', {
        planId,
        bufferedRows: pendingVehicleDetailCreates.length,
        dedupedRows: dedupedVehicleDetailCreates.length,
      });
    }
    stageStartedAt = logStageTiming('vehicle_detail_buffer_rows', stageStartedAt, {
      vehicleDetailRowsPrepared: dedupedVehicleDetailCreates.length,
    });
    if (dedupedVehicleDetailCreates.length > 0 && tAny?.dvi_itinerary_plan_vendor_vehicle_details) {
      const chunkSize = Math.max(1, Number(process.env.VEHICLE_DETAIL_INSERT_CHUNK_SIZE || 500) || 500);
 console.log('[VEHICLE_DETAIL_INSERT_BATCH_SIZE]', {
        planId,
        pendingRows: dedupedVehicleDetailCreates.length,
        chunkSize,
      });

      for (let index = 0; index < dedupedVehicleDetailCreates.length; index += chunkSize) {
        const chunk = dedupedVehicleDetailCreates.slice(index, index + chunkSize);
        const chunkStartedAt = Date.now();
        const detailCreateResult = await tAny.dvi_itinerary_plan_vendor_vehicle_details.createMany({
          data: chunk,
        });
        insertSuccessCount += chunk.length;
 console.log('[VEHICLE_DETAIL_INSERT_CHUNK_TIMING]', {
          planId,
          chunkIndex: Math.floor(index / chunkSize) + 1,
          chunkSize: chunk.length,
          durationMs: Date.now() - chunkStartedAt,
          totalElapsedMs: Date.now() - rebuildStartedAt,
          counts: {
            insertedRows: Number((detailCreateResult as any)?.count ?? chunk.length),
            pendingRows: dedupedVehicleDetailCreates.length,
          },
        });
        if (debugVehicleTrace) {
 console.log('[VEHICLE_DETAIL_CREATE_MANY_DONE]', {
            planId,
            createdRows: chunk.length,
            resultCount: Number((detailCreateResult as any)?.count ?? chunk.length),
          });
        }
      }
    }
    stageStartedAt = logStageTiming('vehicle_detail_create_many', stageStartedAt, {
      insertedRows: dedupedVehicleDetailCreates.length,
    });
    const duplicateVehicleDetailRowsDeleted = await cleanupDuplicateVehicleDetailRows();
    if (duplicateVehicleDetailRowsDeleted > 0) {
 console.log('[VEHICLE_DETAIL_PERSISTED_DEDUPE]', {
        planId,
        deletedRows: duplicateVehicleDetailRowsDeleted,
      });
    }

 // NOW update eligible_list with toll/permit charges from vehicle_details
 // (this runs AFTER all vehicle_details records have been created above)
    this.writeLog(`[vehiclesEngine] Starting eligible_list update for plan ${planId}`);
  const rawEligibleRecords =
  await tx.dvi_itinerary_plan_vendor_eligible_list.findMany({
    where: {
      itinerary_plan_id: planId,
      ...(scopedRebuild
        ? { vehicle_type_id: { in: affectedVehicleTypeIds } }
        : {}),
      status: 1,
      deleted: 0,
    },
      select: {
        itinerary_plan_vendor_eligible_ID: true,
        vendor_id: true,
        vendor_branch_id: true,
        vehicle_id: true,
        vendor_vehicle_type_id: true,
        vehicle_type_id: true,
        outstation_allowed_km_per_day: true,
        extra_km_rate: true,
        total_rental_charges: true,
        total_parking_charges: true,
        total_extra_kms_charge: true,
        total_driver_charges: true,
        vehicle_gst_type: true,
        vehicle_gst_percentage: true,
        vendor_margin_percentage: true,
        vendor_margin_gst_type: true,
        vendor_margin_gst_percentage: true,
      },
    });
    const { rows: eligibleRecords } = await filterActiveVendorCandidateRows<any>(tx, rawEligibleRecords);
    this.writeLog(`[vehiclesEngine] Found ${eligibleRecords.length} eligible records to update`);

const allVehicleDetailsRows = await tx.dvi_itinerary_plan_vendor_vehicle_details.findMany({
  where: {
    itinerary_plan_id: planId,
    status: 1,
    deleted: 0,
  },
  select: {
    itinerary_plan_vendor_eligible_ID: true,
    itinerary_route_date: true,
    time_limit_id: true,
        kms_limit_id: true,
        total_pickup_km: true,
        total_running_km: true,
        total_siteseeing_km: true,
        total_drop_km: true,
        total_travelled_km: true,
        total_travelled_time: true,
        travel_type: true,
        total_extra_km: true,
        total_extra_km_charges: true,
        vehicle_rental_charges: true,
        vehicle_toll_charges: true,
        vehicle_parking_charges: true,
        vehicle_driver_charges: true,
        vehicle_permit_charges: true,
        before_6_am_extra_time: true,
        after_8_pm_extra_time: true,
        before_6_am_charges_for_driver: true,
        before_6_am_charges_for_vehicle: true,
        after_8_pm_charges_for_driver: true,
        after_8_pm_charges_for_vehicle: true,
      },
    });
    const vehicleDetailsByEligibleId = new Map<number, any[]>();
    for (const row of allVehicleDetailsRows) {
      const eligibleId = Number((row as any).itinerary_plan_vendor_eligible_ID ?? 0);
      if (!eligibleId) continue;
      const list = vehicleDetailsByEligibleId.get(eligibleId) || [];
      list.push(row);
      vehicleDetailsByEligibleId.set(eligibleId, list);
    }

    const allLocalTimeLimitIds = Array.from(
      new Set(
        allVehicleDetailsRows
          .filter((row: any) => Number(row.travel_type || 0) === 1)
          .map((row: any) => Number(row.time_limit_id || 0))
          .filter((id: number) => id > 0),
      ),
    );
    const allTimeLimitRows = allLocalTimeLimitIds.length
      ? await tx.dvi_time_limit.findMany({
          where: { time_limit_id: { in: allLocalTimeLimitIds } },
          select: { time_limit_id: true, km_limit: true, time_limit_title: true },
        })
      : [];
    const localKmByTimeLimit = new Map<number, number>(
      allTimeLimitRows.map((row: any) => [Number(row.time_limit_id || 0), getEffectiveTimeLimitKm(row)]),
    );
    const allOutstationKmsLimitIds = Array.from(
      new Set(
        allVehicleDetailsRows
          .filter((row: any) => Number(row.travel_type || 0) === 2)
          .map((row: any) => Number(row.kms_limit_id || 0))
          .filter((id: number) => id > 0),
      ),
    );
    const allOutstationKmsLimitRows = allOutstationKmsLimitIds.length
      ? await tx.dvi_kms_limit.findMany({
          where: { kms_limit_id: { in: allOutstationKmsLimitIds } },
          select: { kms_limit_id: true, kms_limit: true },
        })
      : [];
    const outstationKmByLimitId = new Map<number, number>(
      allOutstationKmsLimitRows.map((row: any) => [
        Number(row.kms_limit_id || 0),
        Number(row.kms_limit || 0),
      ]),
    );
    for (const eligible of eligibleRecords) {
      this.writeLog(`[vehiclesEngine] Updating eligible ${eligible.itinerary_plan_vendor_eligible_ID} (vendor_veh_type=${eligible.vendor_vehicle_type_id}, veh_type=${eligible.vehicle_type_id})`);

      const vehicleDetailsRecords = vehicleDetailsByEligibleId.get(
        Number(eligible.itinerary_plan_vendor_eligible_ID ?? 0),
      ) ?? [];
      const outstationDaysCount = vehicleDetailsRecords.filter((record: any) => Number(record.travel_type || 0) === 2).length;
      this.writeLog(`[vehiclesEngine] Outstation days count: ${outstationDaysCount}`);
      const localRecords = vehicleDetailsRecords.filter((r: any) => Number(r.travel_type || 0) === 1);
      const outstationRecords = vehicleDetailsRecords.filter((r: any) => Number(r.travel_type || 0) === 2);
      const toComponentKm = (record: any): number =>
        Number(record.total_pickup_km || 0) +
        Number(record.total_running_km || 0) +
        Number(record.total_siteseeing_km || 0) +
        Number(record.total_drop_km || 0);
      const localUsedKm = localRecords.reduce((sum: number, record: any) => {
        return sum + toComponentKm(record);
      }, 0);
      const outstationUsedKm = outstationRecords.reduce((sum: number, record: any) => {
        return sum + toComponentKm(record);
      }, 0);
      const totalKms = roundMoney(localUsedKm + outstationUsedKm);
      const totalOutstationKm = roundMoney(outstationUsedKm);
      const totalLocalKms = roundMoney(localUsedKm);
      const outstationKmsLimitId = Number(
        outstationRecords.find((record: any) => Number(record.kms_limit_id || 0) > 0)?.kms_limit_id || 0,
      );
      const allowedKmPerDayFromKmsLimit = Number(outstationKmByLimitId.get(outstationKmsLimitId) || 0);
      const persistedAllowedKmPerDay = Number(eligible.outstation_allowed_km_per_day || 0);
      const defaultOutstationAllowedKmPerDay =
        outstationKmsLimitId > 0 && outstationRecords.length > 0 ? 250 : 0;
      const allowedKmPerDay = plan.transport_trip_type === "transfer" ? 0 :
        allowedKmPerDayFromKmsLimit > 0
          ? allowedKmPerDayFromKmsLimit
          : persistedAllowedKmPerDay > 0
            ? persistedAllowedKmPerDay
            : defaultOutstationAllowedKmPerDay;
      if (
        process.env.DEBUG_VEHICLE_KM_SUMMARY === 'true' &&
        outstationDaysCount > 0 &&
        outstationKmsLimitId > 0 &&
        allowedKmPerDayFromKmsLimit <= 0 &&
        allowedKmPerDay > 0
      ) {
 console.warn('[VEHICLE_ELIGIBLE_OUTSTATION_DEFAULT_FALLBACK]', {
          planId,
          vendorEligibleId: eligible.itinerary_plan_vendor_eligible_ID,
          outstationKmsLimitId,
          allowedKmPerDay,
          reason: 'kms_limit_row_zero_or_missing',
        });
      }
      const totalAllowedKms =
        outstationDaysCount > 0 && allowedKmPerDay > 0
          ? roundMoney(allowedKmPerDay * outstationDaysCount)
          : 0;
      this.writeLog(`[vehiclesEngine] Allowed KM per day: ${allowedKmPerDay}, Total allowed KMs: ${totalAllowedKms}`);

      const localAllowanceDays = new Set<string>();
      const totalAllowedLocalKms = localRecords.reduce((sum: number, r: any) => {
        if (plan.transport_trip_type === "local") {
          const day = new Date(r.itinerary_route_date).toISOString().slice(0, 10);
          if (localAllowanceDays.has(day)) return sum;
          localAllowanceDays.add(day);
        }
        return sum + Number(localKmByTimeLimit.get(Number(r.time_limit_id || 0)) || 0);
      }, 0);
      const totalExtraLocalKms = localRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.total_extra_km || 0);
      }, 0);
      const totalExtraLocalKmsCharge = localRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.total_extra_km_charges || 0);
      }, 0);
      const totalExtraOutstationKms = Math.max(
        0,
        totalAllowedKms > 0 ? Math.ceil(totalOutstationKm - totalAllowedKms) : 0,
      );
      const outstationExtraKmRate = Number(eligible.extra_km_rate || 0);
      const totalExtraOutstationKmsCharge = roundMoney(totalExtraOutstationKms * outstationExtraKmRate);
      const totalRentalCharges = vehicleDetailsRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.vehicle_rental_charges || 0);
      }, 0);
      const totalTollCharges = vehicleDetailsRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.vehicle_toll_charges || 0);
      }, 0);
      const totalParkingCharges = vehicleDetailsRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.vehicle_parking_charges || 0);
      }, 0);
      const totalPermitCharges = vehicleDetailsRecords.reduce((sum: number, record: any) => {
        return sum + Number(record.vehicle_permit_charges || 0);
      }, 0);

      this.writeLog(`[vehiclesEngine] Total kms: ${totalKms}, Local kms: ${totalLocalKms}, Local extra: ${totalExtraLocalKms}, Local extra charge: ${totalExtraLocalKmsCharge}, records count: ${vehicleDetailsRecords.length}`);
      this.writeLog(`[vehiclesEngine] Outstation extra kms: ${totalExtraOutstationKms}, Outstation extra charge: ${totalExtraOutstationKmsCharge}`);
      if (process.env.DEBUG_VEHICLE_KM_SUMMARY === 'true') {
 console.log('[VEHICLE_ELIGIBLE_OUTSTATION_TOTALS_BEFORE_SAVE]', {
          planId,
          vendorId: (eligible as any).vendor_id,
          vendorEligibleId: eligible.itinerary_plan_vendor_eligible_ID,
          vehicleTypeId: eligible.vehicle_type_id,
          outstationDaysCount,
          outstationAllowedKmPerDay: allowedKmPerDay,
          totalAllowedOutstationKm: totalAllowedKms,
          outstationUsedKm: totalOutstationKm,
          totalExtraOutstationKms,
          totalExtraOutstationKmsCharge,
          totalAllowedLocalKm: totalAllowedLocalKms,
          localUsedKm: totalLocalKms,
          totalExtraLocalKms,
          totalExtraLocalKmsCharge,
          extraKmRate: outstationExtraKmRate,
          outstationKmsLimitId,
          allowedKmPerDayFromKmsLimit,
          persistedAllowedKmPerDay,
        });
      }

 // Convert HH:MM:SS format to decimal hours and sum
      const totalTime = vehicleDetailsRecords.reduce((sum: number, record: any) => {
        const timeStr = record.total_travelled_time || '0';
 // Handle both HH:MM:SS format and decimal format
        if (timeStr.includes(':')) {
 // Parse HH:MM:SS
          const parts = timeStr.split(':');
          const hours = Number(parts[0] || 0);
          const minutes = Number(parts[1] || 0);
          const seconds = Number(parts[2] || 0);
          const decimalHours = hours + (minutes / 60) + (seconds / 3600);
          return sum + decimalHours;
        } else {
 // Already in decimal format
          return sum + Number(timeStr);
        }
      }, 0);

 // Aggregate driver + 6AM/8PM charges from vehicle_details (PHP parity)
      const totalDriverCharges = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.vehicle_driver_charges || 0), 0);
      const totalBefore6amDriver = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.before_6_am_charges_for_driver || 0), 0);
      const totalBefore6amVehicle = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.before_6_am_charges_for_vehicle || 0), 0);
      const totalAfter8pmDriver = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.after_8_pm_charges_for_driver || 0), 0);
      const totalAfter8pmVehicle = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.after_8_pm_charges_for_vehicle || 0), 0);
      const totalBefore6amExtraTime = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.before_6_am_extra_time || 0), 0);
      const totalAfter8pmExtraTime = vehicleDetailsRecords.reduce((sum: number, r: any) => sum + Number(r.after_8_pm_extra_time || 0), 0);

      const vehicleBaseTotal = totalRentalCharges +
               totalExtraLocalKmsCharge +
               totalExtraOutstationKmsCharge +
               totalTollCharges + totalParkingCharges +
                               totalDriverCharges + totalPermitCharges +
                               totalBefore6amDriver + totalBefore6amVehicle +
                               totalAfter8pmDriver + totalAfter8pmVehicle;


const serviceDays = allocateTransportServiceDays(
  vehicleBaseTotal, eligible, vehicleDetailsRecords,
  totalExtraOutstationKmsCharge, allowedKmPerDay,
);

// Apply the saved Global Settings date-wise DVI margin.
const {
  vehicle_total_amount: vehicleTotalAmount,
  vehicle_gst_amount: vehicleGstAmount,
  vendor_margin_amount: vendorMarginAmount,
  vendor_margin_gst_amount: vendorMarginGstAmount,

  // DVI date-wise margin breakdown
  dviMarginAmount,
  dviMarginGstAmount,
  dailyBreakdown,

  vehicle_grand_total: vehicleGrandTotalNum,
} = vehicleAmountsWithDviMargin(
  vehicleBaseTotal,
  eligible,
  marginConfig,
  serviceDays,
);

 // Update eligible_list record with correct toll/permit charges and recalculated totals

if (process.env.DEBUG_VEHICLE_CALC === 'true') {
  console.log('[ELIGIBLE_RECALC_DEBUG]', {
    planId,

    eligibleId:
      eligible.itinerary_plan_vendor_eligible_ID,

    vendorId:
      Number(eligible.vendor_id || 0),

    vendorBranchId:
      Number(eligible.vendor_branch_id || 0),

    vendorVehicleTypeId:
      Number(eligible.vendor_vehicle_type_id || 0),

    vehicleId:
      Number(eligible.vehicle_id || 0),

    timeLimitId:
      Number(eligible.time_limit_id || 0),

    totalKms,
    totalOutstationKm,
    totalAllowedKms,
    totalExtraOutstationKms,
    totalExtraOutstationKmsCharge,

    totalAllowedLocalKms,
    totalExtraLocalKms,
    totalExtraLocalKmsCharge,

    totalRentalCharges,
    totalTollCharges,
    totalParkingCharges,
    totalDriverCharges,
    totalPermitCharges,

    totalBefore6amDriver,
    totalBefore6amVehicle,
    totalAfter8pmDriver,
    totalAfter8pmVehicle,

    vehicleTotalAmount,
    vehicleGstAmount,
    vendorMarginAmount,
    vendorMarginGstAmount,

    vehicleGrandTotalNum,
  });
}

await tx.dvi_itinerary_plan_vendor_eligible_list.update({
        where: {
          itinerary_plan_vendor_eligible_ID: eligible.itinerary_plan_vendor_eligible_ID,
        },
        data: {
          total_kms: String(totalKms),
          total_outstation_km: String(totalOutstationKm),
          outstation_allowed_km_per_day: String(allowedKmPerDay),
          total_time: String(totalTime),
          total_rental_charges: totalRentalCharges,
          total_allowed_kms: String(totalAllowedKms),
          total_extra_kms: String(totalExtraOutstationKms),
          total_extra_kms_charge: totalExtraOutstationKmsCharge,
          total_allowed_local_kms: String(totalAllowedLocalKms),
          total_extra_local_kms: String(totalExtraLocalKms),
          total_extra_local_kms_charge: totalExtraLocalKmsCharge,
          total_driver_charges: totalDriverCharges,
          total_before_6_am_extra_time: String(totalBefore6amExtraTime),
          total_after_8_pm_extra_time: String(totalAfter8pmExtraTime),
          total_before_6_am_charges_for_driver: totalBefore6amDriver,
          total_before_6_am_charges_for_vehicle: totalBefore6amVehicle,
          total_after_8_pm_charges_for_driver: totalAfter8pmDriver,
          total_after_8_pm_charges_for_vehicle: totalAfter8pmVehicle,
          total_toll_charges: totalTollCharges,
          total_parking_charges: totalParkingCharges,
          total_permit_charges: totalPermitCharges,
          vehicle_total_amount: vehicleTotalAmount,
          vehicle_gst_amount: vehicleGstAmount,
          vendor_margin_amount: vendorMarginAmount,
          vendor_margin_gst_amount: vendorMarginGstAmount,
          vehicle_grand_total: vehicleGrandTotalNum,
          updatedon: new Date(),
        },
      });
      this.writeLog(`[vehiclesEngine] Updated eligible ${eligible.itinerary_plan_vendor_eligible_ID} with toll=${totalTollCharges}, permit=${totalPermitCharges}, rental=${totalRentalCharges}, kms=${totalKms}, allowed_kms=${totalAllowedKms}, extra_kms=${totalExtraOutstationKms}, local_allowed=${totalAllowedLocalKms}, local_extra=${totalExtraLocalKms}, local_extra_charge=${totalExtraLocalKmsCharge}`);
    }
    stageStartedAt = logStageTiming('vehicle_detail_recalculate_eligible_totals', stageStartedAt);

// Apply the persisted manual vendor selection after final vehicle totals
// are recalculated. Cheapest valid vendors are used only when no valid
// manual selection exists.
await this.applyFinalVehicleAssignments(
  tx,
  planId,
  requiredCountByType,
  createdBy,
);

// Deactivate selections for vehicle types removed by this upgrade.
// Never modify selections belonging to unrelated vehicle types.
if (scopedRebuild) {
  const removedVehicleTypeIds = affectedVehicleTypeIds.filter(
    (vehicleTypeId) => !requiredCountByType.has(vehicleTypeId),
  );

  if (removedVehicleTypeIds.length > 0) {
    await tx.dvi_itinerary_plan_vehicle_vendor_selection.updateMany({
      where: {
        itinerary_plan_id: planId,
        vehicle_type_id: { in: removedVehicleTypeIds },
      },
      data: {
        selected_vendor_eligible_id: null,
        status: 0,
        updatedon: new Date(),
      },
    });
  }
}

stageStartedAt = logStageTiming(
  "final_assignment",
  stageStartedAt,
);

    if (debugVehicleTrace) {
 console.log('[VEHICLE_REBUILD_DONE]', {
        planId,
        insertAttemptCount,
        insertSuccessCount,
        durationMs: Date.now() - rebuildStartedAt,
      });
    }
if (inserted === 0) {
  console.warn(
    "[VEHICLE_BUILD_ZERO_ELIGIBLE_ROWS]",
    JSON.stringify(
      {
        planId,
        routeLocations: routes.map((route: any) => ({
          itinerary_route_ID: Number(route.itinerary_route_ID ?? 0),
          location_name: String(route.location_name ?? ""),
          next_visiting_location: String(route.next_visiting_location ?? ""),
        })),
        eligibleCities,
        resolvedCityIds,
        selectedVehicleTypes: requiredVehicleTypeIds,
        branchCandidatesByVendor: Array.from(
          zeroEligibleBranchDiagnosticsByVendor.values(),
        ),
        skippedReasonsByVehicleType: Array.from(
          zeroEligibleSkippedReasonsByVehicleType.entries(),
        ).map(([vehicleTypeId, reasons]) => ({
          vehicleTypeId,
          reasons,
        })),
      },
      null,
      2,
    ),
  );
}
    stageStartedAt = logStageTiming('total', stageStartedAt, {
      insertedEligibleRows: inserted,
      insertedVehicleDetailRows: insertSuccessCount,
      routeTransitionCacheMisses: routeTransitionResolveCount,
      vehicleStateCacheMisses: vehicleStateResolveCount,
    });
    return { planId, inserted };
  }
}
