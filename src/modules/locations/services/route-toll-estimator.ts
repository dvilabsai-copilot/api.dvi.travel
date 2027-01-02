// Local, read-only OSRM + external tariff estimator. Not an official toll quote.
export const tollClasses = ['car', 'lcv', 'bus', 'multiaxle', 'axle_4_6', 'axle_7_plus', 'hcm'] as const;
export type TollClass = typeof tollClasses[number];
type Point = [number, number]; // longitude, latitude
type Row = Record<string, unknown>;
type Rates = Record<TollClass, number | null>;
type Plaza = { id: string; name: string; highway: string; state: string; distanceMetres: number; kmAlongRoute: number; rates: Rates; validTariff: boolean; note: string; lastUpdated: string };
type Estimate = { source: string; distanceKm: number | null; masterDistanceKm: number | null; date: string; plazas: Plaza[]; totals: Rates; reason: string; eligible: boolean };
const DATA_URL = 'https://raw.githubusercontent.com/ForceGT/india-toll-plazas/main/data/latest.json';
const EARTH = 6371000;
const DEG = Math.PI / 180;
const MATCH_METRES = 50;
const REVIEW_METRES = 200;
const ENDPOINT_METRES = 200;
const nullRates = (): Rates => Object.fromEntries(tollClasses.map(k => [k, null])) as Rates;
const source = 'ForceGT / NHAI-derived reference rates + OSRM geometry (estimate only)';
const fail = (date: string, reason: string, masterDistanceKm: number | null = null): Estimate =>
  ({ source, date, distanceKm: null, masterDistanceKm, plazas: [], totals: nullRates(), reason, eligible: false });
const str = (x: unknown) => String(x ?? '').trim();
function numeric(x: unknown): number | null {
  if (typeof x !== 'number' && typeof x !== 'string') return null;
  if (!/^[-+]?\d+(?:\.\d+)?$/.test(str(x))) return null;
  const n = Number(x); return Number.isFinite(n) ? n : null;
}
function point(lon: unknown, lat: unknown): Point | null {
  const x = numeric(lon), y = numeric(lat);
  return x === null || y === null || Math.abs(x) > 180 || Math.abs(y) > 90 || (x === 0 && y === 0) ? null : [x,y];
}
function metres(a: Point, b: Point): number {
  const dx = (b[0]-a[0])*DEG, dy = (b[1]-a[1])*DEG;
  const h = Math.sin(dy/2)**2 + Math.cos(a[1]*DEG)*Math.cos(b[1]*DEG)*Math.sin(dx/2)**2;
  return 2*EARTH*Math.asin(Math.sqrt(Math.min(1, Math.max(0,h))));
}
function rate(x: unknown): number | null {
  const n = numeric(x); return n !== null && n >= 0 ? n : null;
}
// Date-only service dates are compared in Indian calendar time, not host timezone.
export function serviceDay(date: unknown): string {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const parsed = new Date(date+'T00:00:00Z');
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10) === date ? date : '';
  }
  if (date == null || str(date) === '') return '';
  const d = date instanceof Date ? date : new Date(str(date));
  return Number.isFinite(d.getTime()) ? new Date(d.getTime()+330*60000).toISOString().slice(0,10) : '';
}
export function configuredTollClass(vehicleTypeId: number): TollClass | null {
  try {
    const map = JSON.parse(process.env.DVI_TOLL_VEHICLE_CLASS_MAP || '{}') as Record<string,unknown>;
    const k = map?.[String(vehicleTypeId)];
    return tollClasses.includes(k as TollClass) ? k as TollClass : null;
  } catch { return null; }
}
export function localRouteTollsEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.DVI_LOCAL_ROUTE_TOLL_ESTIMATE === 'true';
}
function validTariff(row: Row, date: string): boolean {
  const start = serviceDay(row.rate_effective_date), end = serviceDay(row.rate_revision_date);
  const updated = Date.parse(str(row.last_updated));
  return date !== '' && row.active === true && str(row.data_source).toLowerCase() === 'nhai' &&
    str(row.data_confidence).toLowerCase() === 'complete' &&
    !!start && !!end && start <= date && date < end &&
    Number.isFinite(updated) && updated <= Date.now();
}
// Project a point onto each short geometry segment, retaining its distance and
// distance along the route. Do NOT compare only to polyline vertices.
function projection(p: Point, a: Point, b: Point): { d: number; t: number } {
  const x = Math.cos(p[1]*DEG)*DEG*EARTH, y = DEG*EARTH;
  const ax=(a[0]-p[0])*x, ay=(a[1]-p[1])*y, bx=(b[0]-p[0])*x, by=(b[1]-p[1])*y;
  const dx=bx-ax, dy=by-ay, den=dx*dx+dy*dy;
  const t=den === 0 ? 0 : Math.max(0,Math.min(1,-(ax*dx+ay*dy)/den));
  return {d:Math.hypot(ax+t*dx,ay+t*dy), t};
}
export function matchPlazas(path: Point[], rows: Row[], date: string, distanceKm: number, masterDistanceKm: number | null): Estimate {
  const result: Estimate = {source, date, distanceKm, masterDistanceKm, plazas:[], totals:nullRates(), reason:'', eligible:false};
  const segments: Array<{a:Point;b:Point;start:number;length:number}> = [];
  let length=0;
  for(let i=1;i<path.length;i++) {
    const a=path[i-1], b=path[i], len=metres(a,b);
    if(len>0){segments.push({a,b,start:length,length:len});length+=len;}
  }
  if(!segments.length || Math.abs(length-distanceKm*1000)>Math.max(500,distanceKm*1000*0.05)) {
    result.reason='Incomplete or inconsistent route geometry';return result;
  }
  const ids = new Set<string>();
  const flags = new Set<string>();
  const matchedPoints: Point[] = [];
  for(const row of rows) {
    if(row.active === false) continue;
    const p=point(row.longitude,row.latitude);
    if(!p) continue;
    // Bounding check avoids scanning distant road segments for every plaza.
    const yPad=REVIEW_METRES/(EARTH*DEG), xPad=yPad/Math.max(0.01,Math.cos(p[1]*DEG));
    const hits: Array<{d:number;along:number}>=[];
    for(const s of segments) {
      if(p[0]<Math.min(s.a[0],s.b[0])-xPad||p[0]>Math.max(s.a[0],s.b[0])+xPad||
        p[1]<Math.min(s.a[1],s.b[1])-yPad||p[1]>Math.max(s.a[1],s.b[1])+yPad) continue;
      const q=projection(p,s.a,s.b);
      if(q.d<=REVIEW_METRES)hits.push({d:q.d,along:s.start+q.t*s.length});
    }
    if(!hits.length)continue;
    const best=hits.reduce((a,b)=>b.d<a.d?b:a);
    const id=str(row.tollplaza_code)||str(row.tollplaza_id);
    const notes:string[]=[];
    if(!id) notes.push('missing plaza ID');
    if(id && ids.has(id)) notes.push('duplicate plaza ID');
    if(id)ids.add(id);
    if(matchedPoints.some(other=>metres(other,p)<100))notes.push('nearby duplicate/parallel gate');
    matchedPoints.push(p);
    if(best.d>MATCH_METRES)notes.push('near road only');
    if(best.along<ENDPOINT_METRES||length-best.along<ENDPOINT_METRES)notes.push('near route endpoint');
    if(hits.some(h=>Math.abs(h.along-best.along)>1000))notes.push('possible repeated crossing');
    const valid=validTariff(row,date);
    if(!valid)notes.push('tariff or active status needs verification');
    const rates=Object.fromEntries(tollClasses.map(k=>[k,rate(row[k+'_single'])])) as Rates;
    for(const note of notes)flags.add(note);
    result.plazas.push({id,name:str(row.tollplaza_name)||'Unknown plaza',highway:str(row.nh_no),state:str(row.state_name), distanceMetres:Math.round(best.d),kmAlongRoute:Math.round(best.along/100)/10,rates,validTariff:valid,note:notes.join('; ')||'Candidate on route',lastUpdated:str(row.last_updated)});
  }
  result.plazas.sort((a,b)=>a.kmAlongRoute-b.kmAlongRoute);
  if(!result.plazas.length)flags.add('No matched plazas; not proof of zero toll');
  if(masterDistanceKm === null || Math.abs(distanceKm-masterDistanceKm)>Math.max(3,masterDistanceKm*0.15))flags.add('OSRM route differs from stored master distance');
  result.eligible=flags.size===0;
  result.reason=result.eligible?'Route estimate, not verified toll crossings':Array.from(flags).join('; ');
  if(result.eligible){
    for(const k of tollClasses){
      const values=result.plazas.map(p=>p.rates[k]);
      if(values.every((v):v is number=>v!==null))result.totals[k]=Math.round(values.reduce((a,b)=>a+b,0)*100)/100;
    }
  }
  return result;
}

let dataset: { until:number; rows:Row[] } | null=null;
let datasetPending: Promise<Row[]> | null=null;
let datasetRetryAt=0;
async function getDataset():Promise<Row[]> {
  if(dataset && dataset.until>Date.now())return dataset.rows;
  if(datasetPending)return datasetPending;
  if(Date.now()<datasetRetryAt)throw new Error('Toll data temporarily unavailable');
  datasetPending=(async()=>{
    try {
      const response=await fetch(DATA_URL,{signal:AbortSignal.timeout(5000),redirect:'error'});
      if(!response.ok)throw new Error('Toll dataset request failed');
      const data:unknown=await response.json();
      if(!Array.isArray(data)||data.length===0||!data.some(r=>r?.tollplaza_id!=null&&r?.tollplaza_name&&r?.active===true))throw new Error('Invalid toll dataset');
      const rows=data.filter(r=>r&&typeof r==='object'&&!Array.isArray(r)) as Row[];
      dataset={until:Date.now()+3600000,rows};return rows;
    } catch (e) {datasetRetryAt=Date.now()+60000;throw e;}
    finally{datasetPending=null;}
  })();
  return datasetPending;
}
const cached = new Map<string,{until:number;pending:Promise<Estimate>}>();
let routeRetryAt=0;
async function queryEstimate(a:Point,b:Point,date:string,master:number|null,routeBase:string):Promise<Estimate>{
  try {
    if(Date.now()<routeRetryAt)return fail(date,'OSRM temporarily unavailable',master);
    const url=new URL(routeBase);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash||!/\/route\/v1\/[^/]+$/.test(url.pathname))return fail(date,'Invalid configured OSRM route URL',master);
    const coordinates=[a,b].map(p=>p.map(v=>v.toFixed(6)).join(',')).join(';');
    const [response,rows]=await Promise.all([
      fetch(routeBase+'/'+coordinates+'?overview=full&geometries=geojson&steps=false&alternatives=false&radiuses=1000;1000',{signal:AbortSignal.timeout(5000),redirect:'error'}),
      getDataset(),
    ]);
    if(!response.ok){routeRetryAt=Date.now()+30000;throw new Error('OSRM request failed');}
    const body=await response.json();
    const r=body.routes?.[0];
    if(body.code!=='Ok'||!r||r.geometry?.type!=='LineString'||!Array.isArray(r.geometry.coordinates)||r.geometry.coordinates.length<2||r.geometry.coordinates.length>100000||!Array.isArray(body.waypoints)||body.waypoints.length!==2)throw new Error('OSRM geometry unavailable');
    const path = r.geometry.coordinates.map((p:unknown)=>Array.isArray(p)&&p.length===2?point(p[0],p[1]):null) as (Point|null)[];
    if(path.some(p=>!p))throw new Error('Invalid geometry');
    const snaps=body.waypoints.map((w:any)=>Array.isArray(w?.location)?point(w.location[0],w.location[1]):null);
    const dist=numeric(r.distance);
    if(!snaps[0]||!snaps[1]||metres(a,snaps[0])>1000||metres(b,snaps[1])>1000||
      body.waypoints.some((w:any)=>typeof w.distance!=='number'||!Number.isFinite(w.distance)||w.distance<0||w.distance>1000)||
      metres(path[0]!,snaps[0])>25||metres(path[path.length-1]!,snaps[1])>25||dist===null||dist<=0)throw new Error('Unsafe or inconsistent OSRM route');
    return matchPlazas(path as Point[],rows,date,dist/1000,master);
  } catch {return fail(date,'OSRM or external toll dataset unavailable; retain DVI charge',master);}
}
export async function estimateStoredRoute(prisma:any, locationId:number, day:string):Promise<Estimate>{
  return estimateStoredRouteInternal(prisma, locationId, day, false);
}
async function estimateStoredRouteInternal(prisma:any, locationId:number, day:string, previewResolved: boolean):Promise<Estimate>{
  const date=serviceDay(day);
  if(!date||!Number.isSafeInteger(locationId)||locationId<=0)return fail(date,'Invalid route ID or service date');
  try {
    const row=await prisma.dvi_stored_locations.findFirst({where:{location_ID:BigInt(locationId),status:1,deleted:0},select:{source_location:true,destination_location:true,source_location_lattitude:true,source_location_longitude:true,destination_location_lattitude:true,destination_location_longitude:true,distance:true}});
    if(!row)return fail(date,'Stored route not found');
    // Match the UI's exact-location ambiguity rule.
    if (!previewResolved) {
      const duplicate=await prisma.dvi_stored_locations.findMany({where:{source_location:row.source_location,destination_location:row.destination_location,status:1,deleted:0},select:{location_ID:true},take:2});
      if(duplicate.length!==1)return fail(date,'Ambiguous stored route');
    }
    const a=point(row.source_location_longitude,row.source_location_lattitude),b=point(row.destination_location_longitude,row.destination_location_lattitude);
    const rawMaster=numeric(row.distance), master=rawMaster!==null&&rawMaster>0?rawMaster:null;
    if(!a||!b||metres(a,b)<1)return fail(date,'Missing or identical route coordinates',master);
    const base=(process.env.ROUTE_OPT_OSRM_ROUTE_URL?.trim()||process.env.OSRM_BASE_URL?.trim()||'').replace(/\/+$/,'');
    if(!base)return fail(date,'Configure the existing DVI OSRM route URL',master);
    const key=JSON.stringify([base,a,b,date,master]);
    const found=cached.get(key);if(found&&found.until>Date.now())return found.pending;
    if(cached.size>=100)cached.delete(cached.keys().next().value!);
    const pending=queryEstimate(a,b,date,master,base);
    cached.set(key,{until:Date.now()+10*60*1000,pending});
    const result=await pending;
    if(!result.distanceKm){const current=cached.get(key);if(current?.pending===pending)cached.set(key,{until:Date.now()+30000,pending});}
    return result;
  }catch{return fail(date,'Unable to resolve stored route; retain DVI charge');}
}
export async function localEstimatedToll(prisma:any,locationId:number,vehicleTypeId:number,date:unknown):Promise<number|null>{
  if(!localRouteTollsEnabled())return null;
  const k=configuredTollClass(vehicleTypeId);
  if(!k)return null;
  const value=await estimateStoredRoute(prisma,locationId,serviceDay(date));
  const amount=value.eligible?value.totals[k]:null;
  // Zero matches or a zero-only tariff must not erase a saved positive toll.
  return amount!==null&&amount>0?amount:null;
}

// Display-only route selection and candidate details. Never used for billing.
export type TollPlazaPreview = {
  from: string;
  to: string;
  reason: string;
  estimatedTotal: number | null;
  plazas: Array<{ name: string; charge: number | null; note: string }>;
};

export async function previewStoredRoutePlazas(
  prisma: any, from: string, to: string, day: string,
  vehicleTypeId: number, preferredId?: number,
): Promise<TollPlazaPreview> {
  const empty = (reason: string): TollPlazaPreview => ({
    from, to, reason, estimatedTotal: null, plazas: [],
  });
  const where = { source_location: from, destination_location: to, status: 1, deleted: 0 };
  const select = {
    location_ID: true, source_location_lattitude: true, source_location_longitude: true,
    destination_location_lattitude: true, destination_location_longitude: true, distance: true,
  };
  try {
    // The itinerary's persisted route ID is authoritative only if it matches both stops.
    const preferred = Number.isSafeInteger(preferredId) && Number(preferredId) > 0
      ? await prisma.dvi_stored_locations.findFirst({
          where: { ...where, location_ID: BigInt(preferredId!) }, select,
        })
      : null;
    let selected = preferred;
    if (!selected) {
      const matches = await prisma.dvi_stored_locations.findMany({
        where, select, orderBy: { location_ID: 'asc' }, take: 51,
      });
      if (!matches.length) return empty('No stored route with matching endpoints.');
      // Duplicate rows with exactly the same route inputs produce the same OSRM request.
      const signature = (r: any) => {
        const a = point(r.source_location_longitude, r.source_location_lattitude);
        const b = point(r.destination_location_longitude, r.destination_location_lattitude);
        if (!a || !b) return null;
        const d = numeric(r.distance);
        return JSON.stringify([a, b, d !== null && d > 0 ? d : null]);
      };
      const key = signature(matches[0]);
      if (matches.length > 1 && (matches.length === 51 || !key || !matches.every((r: any) => signature(r) === key))) {
        return empty('Multiple different stored routes; select or correct the itinerary route before estimating.');
      }
      selected = matches[0];
    }
    const estimate = await estimateStoredRouteInternal(prisma, Number(selected.location_ID), day, true);
    const tollClass = configuredTollClass(vehicleTypeId);
    const total = estimate.eligible && tollClass ? estimate.totals[tollClass] : null;
    return {
      from, to,
      reason: !tollClass && estimate.plazas.length
        ? estimate.reason + '; vehicle toll class is not mapped'
        : estimate.eligible && total === null ? estimate.reason + '; rate missing for selected vehicle class' : estimate.reason,
      estimatedTotal: total,
      plazas: estimate.plazas.map(p => ({
        name: p.name,
        // A nearby or unverified plaza is a candidate, not a charge.
        charge: total !== null && tollClass ? p.rates[tollClass] : null,
        note: p.note,
      })),
    };
  } catch {
    return empty('Route preview unavailable; saved DVI charge retained.');
  }
}
