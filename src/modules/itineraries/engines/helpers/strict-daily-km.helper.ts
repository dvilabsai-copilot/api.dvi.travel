/** Daily travel is mandatory; selected visits are optional. Distances use integer hundredths of a kilometre. */
export function dailyKmLimit(value: unknown): number {
  const n=Number(value);
  return Number.isFinite(n) && n>0 ? Math.min(450,n) : 450;
}
export type DailyRoute = { itinerary_route_ID: number; no_of_days: number; location_name?: string|null; next_visiting_location?: string|null; vehicle_usage?: string|null };
export type DailyRow = { itinerary_route_ID: number; item_type: number; hotspot_ID?: number|null; allow_break_hours?: number|null; allow_via_route?: number|null; hotspot_travelling_distance?: unknown; hotspot_traveling_time?: unknown };
export type DailyViolation={day:number;km:number;limit:number;routeIds:number[]};
export function distanceCents(value:unknown):number|null {
  const text=String(value??'').trim();
  if(!/^\d+(?:\.\d+)?(?:\s*km)?$/i.test(text))return null;
  const km=Number.parseFloat(text), cents=Math.round(km*100);
  return Number.isFinite(km)&&km>=0&&Number.isSafeInteger(cents)?cents:null;
}
export function isRoad(row:DailyRow):boolean {
  return [3,5,6,7].includes(Number(row.item_type)) &&
    !(Number(row.item_type)===3&&Number(row.allow_break_hours)===1&&Number(row.allow_via_route)!==1);
}
function zeroTravel(value:unknown):boolean {
  if(value instanceof Date)return Number.isFinite(value.getTime())&&value.getUTCHours()===0&&value.getUTCMinutes()===0&&value.getUTCSeconds()===0&&value.getUTCMilliseconds()===0;
  return typeof value==='string'&&/^00:00(?::00)?$/.test(value.trim());
}
export function dailyViolations(routes:readonly DailyRoute[],rows:readonly DailyRow[],limit:number):DailyViolation[] {
  const byRoute=new Map(routes.filter(r=>r.vehicle_usage!=='STANDBY').map(r=>[Number(r.itinerary_route_ID),r]));
  const totals=new Map<number,{cents:number;ids:Set<number>}>();
  for(const row of rows){
    const r=byRoute.get(Number(row.itinerary_route_ID)); if(!r||!isRoad(row))continue;
    const cents=distanceCents(row.hotspot_travelling_distance);
    // A zero-distance closing/check-in marker is not driving. Other missing road
    // distances cannot be counted as zero to pass the daily limit.
    if(cents===null){if(zeroTravel(row.hotspot_traveling_time)&&Number(row.allow_via_route)!==1&&[3,5,6,7].includes(Number(row.item_type)))continue;console.error('[DAILY_KM_REJECTED_ROAD]', {
  day: r.no_of_days,
  routeId: r.itinerary_route_ID,
  source: r.location_name,
  destination: r.next_visiting_location,
  itemType: row.item_type,
  hotspotId: row.hotspot_ID,
  distance: row.hotspot_travelling_distance,
  travelTime: row.hotspot_traveling_time,
  viaRoute: row.allow_via_route,
  breakHours: row.allow_break_hours
});
throw new Error('Day '+r.no_of_days+': Cannot verify daily travel kilometres. Recalculate the route.');}
    const day=Number(r.no_of_days), total=totals.get(day)??{cents:0,ids:new Set<number>()};
    total.cents+=cents;total.ids.add(Number(r.itinerary_route_ID));totals.set(day,total);
  }
  return [...totals].filter(([,v])=>v.cents>Math.round(limit*100)).map(([day,v])=>({day,km:v.cents/100,limit,routeIds:[...v.ids]}));
}
export function dailyLimitMessage(violations:readonly DailyViolation[]):string {
  return 'Daily Travel Limit Exceeded. '+violations.map(v=>'Day '+v.day+': '+v.km.toFixed(2)+' km exceeds the '+v.limit+' km daily limit.').join(' ')+' Please choose a closer route or add an intermediate overnight destination.';
}
/** Use only exact master endpoint identity; never use a submitted distance to pre-reject a route. */
export function matchingMasterDistance(route:DailyRoute,master:{source_location?:string|null;destination_location?:string|null;distance?:unknown}|null):number|null {
  const key=(s:unknown)=>String(s??'').trim().toLowerCase().replace(/\s+/g,' ');
  if(!master||!key(route.location_name)||!key(route.next_visiting_location)||key(route.location_name)!==key(master.source_location)||key(route.next_visiting_location)!==key(master.destination_location))return null;
  return distanceCents(master.distance);
}
/** Lowest-priority scheduled checkbox first, never remove an unrequested/protected visit. */
export function chooseOptionalKmRemoval(visits:readonly {routeId:number;id:number;priority:number}[], already:ReadonlyMap<number,ReadonlySet<number>>):{routeId:number;id:number}|null {
  const rank=(p:number)=>Number.isFinite(p)&&p>0?p:Number.MAX_SAFE_INTEGER;
  const sorted=visits.filter(v=>v.id>0&&!already.get(v.routeId)?.has(v.id)).slice().sort((a,b)=>rank(b.priority)-rank(a.priority)||b.id-a.id||b.routeId-a.routeId);
  return sorted.length?{routeId:sorted[0].routeId,id:sorted[0].id}:null;
}
