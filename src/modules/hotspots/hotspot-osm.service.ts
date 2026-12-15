import { Injectable } from '@nestjs/common';
import { haversineKm } from '../itineraries/utils/distance-utils';
import { HotspotAiCandidate, HotspotAiSource } from './dto/hotspot-ai-preview.dto';
import { coordinate, normalizeCity, normalizeVenue } from './hotspot-ai-enrichment.mapper';

type MapPoint = { latitude: string; longitude: string; sources: HotspotAiSource[] };
type OsmRow = {
  name?: unknown; namedetails?: Record<string, unknown>; category?: string;
  address?: Record<string, unknown>; lat?: unknown; lon?: unknown;
  osm_type?: string; osm_id?: number;
};
type SearchResult = { rows: OsmRow[]; retrievedAt: string; wikidata?: MapPoint };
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

function matchVenue(result: SearchResult, venue: HotspotAiCandidate): MapPoint | undefined {
  if (!result.rows.length) return result.wikidata;
  const name = normalizeVenue(placeName(venue.name));
  const city = normalizeCity(venue.city);
  const postcode = venue.address?.match(/\b\d{5,6}\b/)?.[0];
  const inCity = ({ address }: OsmRow) => {
    const locality = address?.city ?? address?.town ?? address?.village ?? address?.municipality;
    return typeof locality === 'string' && normalizeCity(locality) === city;
  };
  const named = result.rows.filter(row => {
    if (!categories.has(row?.category)) return false;
    return [row.name, row.namedetails?.['name:en'], row.namedetails?.name].some(value =>
      typeof value === 'string' && normalizeVenue(placeName(value)) === name);
  });
  const matches = named.filter(row => inCity(row) &&
    (!postcode || !row.address.postcode || row.address.postcode === postcode));
  const row = matches.length === 1 ? matches[0] : sameSite(named, inCity);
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

async function wikidataPoint(name: string, city: string): Promise<MapPoint | undefined> {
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

  // Exact article title only. P131 identifies the administrative area and P625 the point.
  const place = await entity({ sites: 'enwiki', titles: name, props: 'labels|claims' });
  if (!place || normalizeVenue(place.labels?.en?.value) !== normalizeVenue(name)) return;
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
      this.nextRequest = Date.now() + 1100;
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

  private async search(endpoint: string, name: string, city: string): Promise<SearchResult | undefined> {
    try {
      const url = new URL(endpoint);
      url.searchParams.set('q', name + ', ' + city);
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('namedetails', '1');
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
      if (!Array.isArray(rows)) return;
      // Never use a second provider to override ambiguous or conflicting OSM results.
      const wikidata = rows.length === 0 ? await wikidataPoint(name, city) : undefined;
      return { rows, retrievedAt: new Date().toISOString(), wikidata };
    } catch {
      // A map outage must not discard the other reviewed AI fields.
      return;
    }
  }
}
