import { Injectable } from '@nestjs/common';
import { HotspotAiCandidate, HotspotAiSource } from './dto/hotspot-ai-preview.dto';
import { coordinate, normalizeCity, normalizeVenue } from './hotspot-ai-enrichment.mapper';

type OsmPoint = { latitude: string; longitude: string; sources: HotspotAiSource[] };
type OsmRow = {
  name?: unknown; namedetails?: Record<string, unknown>; category?: string;
  address?: Record<string, unknown>; lat?: unknown; lon?: unknown;
  osm_type?: string; osm_id?: number;
};
type SearchResult = { rows: OsmRow[]; retrievedAt: string };
const categories = new Set(['tourism', 'historic', 'leisure', 'natural', 'amenity', 'building', 'man_made']);

// "Museum of Art & Photography (MAP)" and "Museum of Art and Photography".
function placeName(name: string) {
  return name.replace(/\s+\([A-Z]{2,8}\)$/, '').replace(/&/g, ' and ').replace(/\s+/g, ' ').trim();
}

function matchVenue(result: SearchResult, venue: HotspotAiCandidate): OsmPoint | undefined {
  const name = normalizeVenue(placeName(venue.name));
  const city = normalizeCity(venue.city);
  const postcode = venue.address?.match(/\b\d{5,6}\b/)?.[0];
  const matches = result.rows.filter(row => {
    if (!categories.has(row?.category)) return false;
    const address = row.address;
    const locality = address?.city ?? address?.town ?? address?.village ?? address?.municipality;
    if (typeof locality !== 'string' || normalizeCity(locality) !== city) return false;
    if (postcode && address.postcode && address.postcode !== postcode) return false;
    return [row.name, row.namedetails?.['name:en'], row.namedetails?.name].some(value =>
      typeof value === 'string' && normalizeVenue(placeName(value)) === name);
  });
  if (matches.length !== 1) return;
  const row = matches[0];
  const lat = coordinate(row.lat, 90);
  const lon = coordinate(row.lon, 180);
  if (lat === undefined || lon === undefined || (lat === 0 && lon === 0)) return;
  if (!['node', 'way', 'relation'].includes(row.osm_type) ||
    typeof row.osm_id !== 'number' || !Number.isSafeInteger(row.osm_id) || row.osm_id <= 0) return;
  const { retrievedAt } = result;
  return {
    latitude: String(lat), longitude: String(lon),
    sources: [
      { title: 'View on map', url: 'https://www.openstreetmap.org/' + row.osm_type + '/' + row.osm_id, retrievedAt },
      { title: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright', retrievedAt },
    ],
  };
}

@Injectable()
export class HotspotOsmService {
  private readonly cache = new Map<string, { result: SearchResult; expires: number }>();
  private readonly pending = new Map<string, Promise<SearchResult | undefined>>();
  private nextRequest = 0;

  async lookup(venue: HotspotAiCandidate): Promise<OsmPoint | undefined> {
    const endpoint = process.env.HOTSPOT_NOMINATIM_URL?.trim() || 'https://nominatim.openstreetmap.org/search';
    if (endpoint === 'off') return;
    const query = placeName(venue.name) + ', ' + venue.city;
    const key = query.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && cached.expires > Date.now()) return matchVenue(cached.result, venue);

    let request = this.pending.get(key);
    if (!request) {
      // Single API worker. Skip a busy lookup rather than queueing unbounded requests.
      if (this.pending.size || Date.now() < this.nextRequest) return;
      this.nextRequest = Date.now() + 1100;
      request = this.search(endpoint, query).then(result => {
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

  private async search(endpoint: string, query: string): Promise<SearchResult | undefined> {
    try {
      const url = new URL(endpoint);
      url.searchParams.set('q', query);
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('namedetails', '1');
      url.searchParams.set('limit', '5');
      url.searchParams.set('accept-language', 'en');
      const response = await fetch(url, {
        headers: { 'User-Agent': 'DViTravel-HotspotMaster/1.0 (+https://dvi.travel)' },
        redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) {
        if (response.status === 429 || response.status === 403) {
          this.nextRequest = Date.now() + Math.max(60, Number(response.headers.get('retry-after')) || 0) * 1000;
        }
        return;
      }
      const rows: unknown = await response.json();
      if (Array.isArray(rows)) return { rows, retrievedAt: new Date().toISOString() };
    } catch {
      // A map outage must not discard the other reviewed AI fields.
      return;
    }
  }
}
