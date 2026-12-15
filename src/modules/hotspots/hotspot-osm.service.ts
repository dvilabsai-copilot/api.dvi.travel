import { Injectable } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { haversineKm } from '../itineraries/utils/distance-utils';
import { HotspotAiCandidate, HotspotAiSource } from './dto/hotspot-ai-preview.dto';
import { coordinate, normalizeCity, normalizeVenue } from './hotspot-ai-enrichment.mapper';

type MapPoint = { latitude: string; longitude: string; sources: HotspotAiSource[] };
type OsmRow = {
  name?: unknown; namedetails?: Record<string, unknown>; category?: string;
  type?: string; extratags?: { wikipedia?: string; wikidata?: string };
  address?: Record<string, unknown>; lat?: unknown; lon?: unknown;
  osm_type?: string; osm_id?: number;
};
type SearchResult = { rows: OsmRow[]; retrievedAt: string; wikidata?: MapPoint; districtProof?: HotspotAiSource[] };
const categories = new Set(['tourism', 'historic', 'leisure', 'natural', 'amenity', 'building', 'man_made']);
const headers = { 'User-Agent': 'DViTravel-HotspotMaster/1.0 (+https://dvi.travel)' };

// "Museum of Art & Photography (MAP)" and "Museum of Art and Photography".
function placeName(name: string) {
  return name.replace(/\s+\([A-Z]{2,8}\)$/, '').replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
}

function coordinates(latitude: unknown, longitude: unknown) {
  const lat = coordinate(latitude, 90);
  const lon = coordinate(longitude, 180);
  if (lat !== undefined && lon !== undefined && (lat !== 0 || lon !== 0)) return { lat, lon };
}

// A landmark and its building footprint can carry different locality and postal boundaries.
// Only resolve a pair of complementary features, never two competing attractions.
function sameSite(rows: OsmRow[], inCity: (row: OsmRow) => boolean) {
  if (rows.length !== 2) return;
  const site = rows.find(row => ['tourism', 'historic'].includes(row.category) && inCity(row));
  const building = rows.find(row => row.category === 'building');
  if (!site || !building) return;
  const road = site.address?.road;
  const country = site.address?.country_code;
  if (typeof road !== 'string' || !road || road !== building.address?.road ||
    typeof country !== 'string' || !country || country !== building.address?.country_code) return;
  const a = coordinates(site.lat, site.lon);
  const b = coordinates(building.lat, building.lon);
  if (a && b && haversineKm(a.lat, a.lon, b.lat, b.lon) <= 0.05) return site;
}

function namedVenue(row: OsmRow, name: string, city: string) {
  if (!categories.has(row?.category)) return false;
  // Nearby bike stations can be named after a church, even on the same road.
  if (/\b(church|cathedral)$/.test(name) && row.category === 'amenity' && row.type !== 'place_of_worship') return false;
  const names = [row.name, row.namedetails?.['name:en'], row.namedetails?.name]
    .filter((value): value is string => typeof value === 'string')
    .map(value => normalizeVenue(placeName(value)));
  if (names.includes(name)) return true;
  // Only accept a church alias when its linked article identifies this cathedral.
  const article = row.extratags?.wikipedia;
  if (row.type !== 'place_of_worship' || !name.endsWith(' cathedral') ||
    !names.includes(name.replace(/ cathedral$/, ' church')) ||
    typeof article !== 'string' || !article.startsWith('en:')) return false;
  const [title, locality] = article.slice(3).split(/,\s*/);
  return normalizeVenue(title) === name && (!locality || normalizeCity(locality) === city);
}

function matchVenue(result: SearchResult, venue: HotspotAiCandidate): MapPoint | undefined {
  if (!result.rows.length) return result.wikidata;
  const name = normalizeVenue(placeName(venue.name));
  const city = normalizeCity(venue.city);
  const postcode = venue.address?.match(/\b\d{5,6}\b/)?.[0];
  const inCity = ({ address }: OsmRow) => {
    const locality = address?.city ?? address?.town ?? address?.village ?? address?.municipality;
    return typeof locality === 'string' && normalizeCity(locality) === city;
  };
  const named = result.rows.filter(row => namedVenue(row, name, city));
  const matches = named.filter(row => inCity(row) &&
    (!postcode || !row.address.postcode || row.address.postcode === postcode));
  const row = matches.length === 1 ? matches[0] : sameSite(named, inCity) ??
    (result.districtProof && named.length === 1 ? named[0] : undefined);
  if (!row) return;
  const point = coordinates(row.lat, row.lon);
  if (!point) return;
  if (!['node', 'way', 'relation'].includes(row.osm_type) ||
    typeof row.osm_id !== 'number' || !Number.isSafeInteger(row.osm_id) || row.osm_id <= 0) return;
  const { retrievedAt } = result;
  return {
    latitude: String(point.lat), longitude: String(point.lon),
    sources: [
      { title: 'View on map', url: 'https://www.openstreetmap.org/' + row.osm_type + '/' + row.osm_id, retrievedAt },
      { title: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright', retrievedAt },
      ...(result.districtProof ?? []),
    ],
  };
}

type Claim<T> = { rank: string; mainsnak?: { datavalue?: { value?: T } } };
type Entity = {
  id: string;
  labels?: { en?: { value?: string } };
  claims?: {
    P131?: Claim<{ id: string }>[];
    P625?: Claim<{ latitude: number; longitude: number; globe: string; precision: number }>[];
  };
};

async function wikidataPoint(name: string, city: string, linkedId?: string): Promise<MapPoint | undefined> {
  if (name.includes('|')) return;
  const signal = AbortSignal.timeout(4000);
  async function entity(params: Record<string, string>): Promise<Entity | undefined> {
    const url = new URL('https://www.wikidata.org/w/api.php');
    url.search = new URLSearchParams({ action: 'wbgetentities', format: 'json', languages: 'en', ...params }).toString();
    const response = await fetch(url, { headers, redirect: 'error', signal });
    if (!response.ok) return;
    const body = await response.json() as { entities?: Record<string, Entity> };
    const items = Object.values(body?.entities ?? {});
    if (items.length === 1 && /^Q[1-9]\d*$/.test(items[0]?.id)) return items[0];
  }

  // Use the OSM-linked item or an exact article title. P131 is the area, P625 the point.
  const lookup = linkedId ? { ids: linkedId } : { sites: 'enwiki', titles: name };
  const place = await entity({ ...lookup, props: 'labels|claims' });
  if (!place || (linkedId && place.id !== linkedId) || normalizeVenue(place.labels?.en?.value) !== normalizeVenue(name)) return;
  const areas = place.claims?.P131?.filter(c => c.rank !== 'deprecated');
  const points = place.claims?.P625?.filter(c => c.rank !== 'deprecated');
  if (areas?.length !== 1 || points?.length !== 1) return;
  const areaId = areas[0].mainsnak?.datavalue?.value?.id;
  const location = points[0].mainsnak?.datavalue?.value;
  if (!/^Q[1-9]\d*$/.test(areaId) || location?.globe !== 'http://www.wikidata.org/entity/Q2' ||
    !(location.precision > 0 && location.precision <= 0.001)) return;
  const point = coordinates(location.latitude, location.longitude);
  if (!point) return;
  const area = await entity({ ids: areaId, props: 'labels' });
  if (area?.id !== areaId || normalizeCity(area.labels?.en?.value) !== normalizeCity(city)) return;
  return {
    latitude: String(point.lat), longitude: String(point.lon),
    sources: [{ title: 'Wikidata', url: 'https://www.wikidata.org/wiki/' + place.id, retrievedAt: new Date().toISOString() }],
  };
}

// A museum can have a suburban postal address. Require the same district AND
// independent confirmation of the requested city and position from its linked item.
async function verifyDistrict(row: OsmRow, name: string, city: string) {
  const address = row?.address;
  const id = row?.extratags?.wikidata;
  if (row?.category !== 'tourism' || row.type !== 'museum' || address?.country_code !== 'in' ||
    typeof address.city !== 'string' || normalizeCity(address.city) === normalizeCity(city) ||
    typeof address.state_district !== 'string' || normalizeCity(address.state_district) !== normalizeCity(city) ||
    typeof id !== 'string' || !/^Q[1-9]\d*$/.test(id) || !namedVenue(row, normalizeVenue(name), normalizeCity(city))) return;
  const point = coordinates(row.lat, row.lon);
  if (!point) return;
  const verified = await wikidataPoint(name, city, id);
  if (verified && haversineKm(point.lat, point.lon, Number(verified.latitude), Number(verified.longitude)) <= 0.1) {
    return verified.sources;
  }
}

@Injectable()
export class HotspotOsmService {
  private readonly cache = new Map<string, { result: SearchResult; expires: number }>();
  private readonly pending = new Map<string, Promise<SearchResult | undefined>>();
  private nextRequest = 0;

  async lookup(venue: HotspotAiCandidate): Promise<MapPoint | undefined> {
    const endpoint = process.env.HOTSPOT_NOMINATIM_URL?.trim() || 'https://nominatim.openstreetmap.org/search';
    if (endpoint === 'off') return;
    const name = placeName(venue.name);
    const key = JSON.stringify([name.toLowerCase(), venue.city.toLowerCase()]);
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return matchVenue(cached.result, venue);

    let request = this.pending.get(key);
    if (!request) {
      // Single API worker. Skip a busy lookup rather than queueing unbounded requests.
      if (this.pending.size || Date.now() < this.nextRequest) return;
      request = this.search(endpoint, name, venue.city).then(result => {
        if (result) {
          this.cache.delete(key);
          if (this.cache.size >= 500) this.cache.delete(this.cache.keys().next().value);
          this.cache.set(key, { result, expires: Date.now() + 24 * 60 * 60_000 });
        }
        return result;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, request);
    }
    const result = await request;
    if (result) return matchVenue(result, venue);
  }

  private async searchRows(endpoint: string, name: string, city: string, extraTags: boolean): Promise<OsmRow[] | undefined> {
    this.nextRequest = Date.now() + 1100;
    const url = new URL(endpoint);
    url.searchParams.set('q', name + ', ' + city);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    url.searchParams.set('namedetails', '1');
    if (extraTags) url.searchParams.set('extratags', '1');
    url.searchParams.set('limit', '5');
    url.searchParams.set('accept-language', 'en');
    const response = await fetch(url, {
      headers,
      redirect: 'error', signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      if (response.status === 429 || response.status === 403) {
        this.nextRequest = Date.now() + Math.max(60, Number(response.headers.get('retry-after')) || 0) * 1000;
      }
      return;
    }
    const rows: unknown = await response.json();
    return Array.isArray(rows) ? rows : undefined;
  }

  private async search(endpoint: string, name: string, city: string): Promise<SearchResult | undefined> {
    try {
      // Extra tags can change the returned feature category. Keep other queries unchanged.
      let rows = await this.searchRows(endpoint, name, city, /\bmuseum\b|\bcathedral$/i.test(name));
      if (rows?.length === 0 && /\sCathedral$/i.test(name)) {
        // One bounded retry, still inside the single in-flight lookup and rate limit.
        const wait = this.nextRequest - Date.now();
        if (wait > 0) await delay(wait);
        const alias = name.replace(/[’‘]/g, "'").replace(/\sCathedral$/i, ' Church');
        rows = await this.searchRows(endpoint, alias, city, true);
      }
      if (!rows) return;
      const retrievedAt = new Date().toISOString();
      if (!rows.length) return { rows, retrievedAt, wikidata: await wikidataPoint(name, city) };
      const districtProof = rows.length === 1 ? await verifyDistrict(rows[0], name, city) : undefined;
      return { rows, retrievedAt, districtProof };
    } catch {
      // A map outage must not discard the other reviewed AI fields.
      return;
    }
  }
}
