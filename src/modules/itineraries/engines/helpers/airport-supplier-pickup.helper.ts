import { parseHotelSelectionSnapshot } from '../../utils/hotel-selection-identity.util';

/** Resolve only the selected previous-night supplier property. Never substitute city coordinates for a verified hotel. */
export type SupplierPickup = { point: { lat: number; lon: number }; code: string; name: string };
const clean = (v: unknown) => String(v ?? '').trim();
const nameKey = (v: unknown) => clean(v).toLowerCase().replace(/\s+/g, ' ');
export async function resolveSupplierAirportPickup(tx: any, planId: number, previousRouteId: number): Promise<SupplierPickup> {
  const plan = await tx.dvi_itinerary_plan_details.findUnique({ where: { itinerary_plan_ID: planId }, select: { selected_hotel_group_type: true } });
  if (!plan) throw new Error('Airport pickup: itinerary plan is unavailable.');
  const group = plan.selected_hotel_group_type ?? 1;
  if (!Number.isInteger(group) || group <= 0) throw new Error('Airport pickup: select a valid hotel recommendation group.');
  const activeGroup = { itinerary_plan_id: planId, group_type: group, deleted: 0, status: 1 };
  const select = { hotel_id: true, hotel_code: true, hotel_provider: true, selected_price_snapshot: true };
  const exact = await tx.dvi_itinerary_plan_hotel_details.findMany({
    where: { ...activeGroup, itinerary_route_id: previousRouteId }, select,
  });
  // A continuous supplier stay is saved on its anchor route and covers the
  // other nights through the route IDs in its selection snapshot.
  const rows = exact.length ? exact : (await tx.dvi_itinerary_plan_hotel_details.findMany({
    where: { ...activeGroup, hotel_required: 1 }, select,
  })).filter((row: any) => {
    const covered = parseHotelSelectionSnapshot(row).authoritativeRouteIds;
    return Array.isArray(covered) && covered.some(id => Number(id) === previousRouteId);
  });
  if (!rows.length || rows.some((row: any) => Number(row.hotel_id || 0) > 0)) throw new Error('Airport pickup: no unique supplier-only hotel selection in group ' + group + '.');
  const identities = rows.map((row: any) => {
    const snap = parseHotelSelectionSnapshot(row);
    const providers = [row.hotel_provider, snap.provider].map(v => clean(v).toLowerCase()).filter(Boolean);
    if (providers.some(p => p !== 'tbo')) throw new Error('Airport pickup: this supplier is not supported by the verified TBO master lookup.');
    const storedCode = clean(row.hotel_code), providerCode = clean(snap.providerHotelCode);
    if (storedCode && providerCode && storedCode !== providerCode) throw new Error('Airport pickup: conflicting supplier hotel codes.');
    const code = storedCode || providerCode || clean(snap.hotelCode);
    if (!code) throw new Error('Airport pickup: selected hotel has no supplier code.');
    return { code, providerVerified: providers.length > 0, name: clean(snap.hotelName) };
  });
  const codes = new Set(identities.map((i: any) => i.code));
  if (codes.size !== 1) throw new Error('Airport pickup: multiple supplier properties in the selected group.');
  const code = identities[0].code;
  const master = await tx.tbo_hotel_master.findUnique({ where: { tbo_hotel_code: code }, select: { tbo_hotel_code: true, status: true, hotel_name: true, hotel_latitude: true, hotel_longitude: true } });
  if (!master || master.status !== 1 || clean(master.tbo_hotel_code) !== code) throw new Error('Airport pickup: selected supplier hotel is not in the active TBO master.');
  if (identities.some((i: any) => !i.providerVerified && (!i.name || nameKey(i.name) !== nameKey(master.hotel_name)))) throw new Error('Airport pickup: supplier identity cannot be verified by code and name.');
  const rawLat = clean(master.hotel_latitude), rawLon = clean(master.hotel_longitude);
  const lat = Number(rawLat), lon = Number(rawLon);
  if (!rawLat || !rawLon || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) throw new Error('Airport pickup: selected supplier hotel has no valid coordinates.');
  return { point: { lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) }, code, name: clean(master.hotel_name) };
}

/** Quote planning can use an exact saved route endpoint, not a guessed hotel. */
export const AIRPORT_ROUTE_ESTIMATE_NOTE = 'Airport pickup estimate from saved route location; verify hotel pickup coordinates before booking.';
function routePoint(a: unknown, b: unknown) {
  if (!clean(a) || !clean(b)) return null;
  const lat = Number(a), lon = Number(b);
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat)<=90 && Math.abs(lon)<=180 && (lat!==0||lon!==0) ? {lat:Number(lat.toFixed(6)),lon:Number(lon.toFixed(6))}:null;
}
export async function resolveStoredAirportPair(tx: any, stored: any, source: string, destination: string) {
  const fromName=nameKey(source), toName=nameKey(destination);
  if (!fromName || !toName || fromName===toName) return null;
  const points=(r: any)=>{
    if (!r || nameKey(r.source_location)!==fromName || nameKey(r.destination_location)!==toName) return null;
    const from=routePoint(r.source_location_lattitude,r.source_location_longitude);
    const to=routePoint(r.destination_location_lattitude,r.destination_location_longitude);
    return from && to && (from.lat!==to.lat||from.lon!==to.lon) ? {from,to}:null;
  };
  const exact=points(stored);
  if (exact) return exact;
  const rows=await tx.dvi_stored_locations.findMany({where:{source_location:source,destination_location:destination,status:1,deleted:0},take:51,select:{source_location:true,destination_location:true,source_location_lattitude:true,source_location_longitude:true,destination_location_lattitude:true,destination_location_longitude:true}});
  if (!rows.length || rows.length>50) return null;
  const valid=rows.map(points);
  if (valid.some((r:any)=>!r)) return null;
  const unique=new Set(valid.map((r:any)=>JSON.stringify(r)));
  return unique.size===1 ? valid[0] : null;
}
export function isUnresolvedSupplierPickup(error: unknown): boolean {
  // Expected identity/data errors only: database or programming failures propagate.
  return error instanceof Error && /^Airport pickup:/.test(error.message);
}
