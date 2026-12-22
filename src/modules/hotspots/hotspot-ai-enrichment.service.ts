import {
  ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma.service';
import { getRoleId, isLegacyTravelExpertUser, SystemRole } from '../auth/constants/system-role.constants';
import { HotspotsService } from './hotspots.service';
import { HotspotAiProvider } from './hotspot-ai-provider';
import { HotspotOsmService } from './hotspot-osm.service';
import { coordinate, makeSources, mapGalleryVideo, mapVenues, normalizeCity, normalizeVenue } from './hotspot-ai-enrichment.mapper';
import { HotspotAiPreview, HotspotAiPreviewDto, HotspotAiUsage } from './dto/hotspot-ai-preview.dto';

const ttlMs = 15 * 60_000;
const rateWindowMs = 10 * 60_000;
const maxRequestsPerUser = 12;
const maxConcurrentSearches = 12;
const maxCachedSearches = 150;
const hotspotMenuKeys = new Set(['newhotspot', 'hotspots', 'hotspot']);

type PreviewUser = {
  userId?: unknown;
  roleID?: unknown;
  role?: unknown;
  permissionRoleId?: unknown;
  staffId?: unknown;
  staff_id?: unknown;
};

type SearchResult = { venues: ReturnType<typeof mapVenues>; usage: HotspotAiUsage; incomplete: boolean };
type ExistingVenue = { hotspot_ID: number; hotspot_name: string | null; hotspot_location: string | null;
  hotspot_address: string | null; hotspot_latitude: string | null; hotspot_longitude: string | null };

function nearCoordinates(row: ExistingVenue, point?: { latitude?: string; longitude?: string }) {
  const lat = coordinate(row.hotspot_latitude, 90);
  const lng = coordinate(row.hotspot_longitude, 180);
  const otherLat = coordinate(point?.latitude, 90);
  const otherLng = coordinate(point?.longitude, 180);
  if (lat === undefined || lng === undefined || otherLat === undefined || otherLng === undefined) return false;
  if ((lat === 0 && lng === 0) || (otherLat === 0 && otherLng === 0)) return false;
  const radians = Math.PI / 180;
  const latDelta = (lat - otherLat) * radians;
  const lngDelta = (lng - otherLng) * radians;
  const a = Math.sin(latDelta / 2) ** 2 +
    Math.cos(lat * radians) * Math.cos(otherLat * radians) * Math.sin(lngDelta / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a))) <= 200;
}

function existingMatches(rows: ExistingVenue[], names: string[], city: string | undefined,
  point?: { latitude?: string; longitude?: string }) {
  const normalizedNames = new Set(names.map(normalizeVenue));
  return rows.filter(row => {
    if (!normalizedNames.has(normalizeVenue(row.hotspot_name))) return false;
    const locations = [
      ...(row.hotspot_location ?? '').split(/[|,]/),
      ...(row.hotspot_address ?? '').split(','),
    ];
    return (!!city && locations.some(location => normalizeCity(location) === normalizeCity(city))) ||
      nearCoordinates(row, point);
  }).map(row => ({ id: row.hotspot_ID, name: row.hotspot_name ?? '' }));
}

@Injectable()
export class HotspotAiEnrichmentService {
  private readonly logger = new Logger(HotspotAiEnrichmentService.name);
  private readonly cache = new Map<string, { value: SearchResult; expires: number }>();
  private readonly inFlight = new Map<string, Promise<SearchResult>>();
  private readonly rate = new Map<number, { count: number; expires: number }>();
  private activeVideoSearches = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly hotspots: HotspotsService,
    private readonly provider: HotspotAiProvider,
    private readonly osm: HotspotOsmService,
  ) {}

  async preview(user: PreviewUser | undefined, input: HotspotAiPreviewDto, editId?: number): Promise<HotspotAiPreview> {
    const userId = await this.requireAccess(user, editId === undefined ? 'create' : 'edit');
    this.countRequest(userId);
    const base: HotspotAiPreview = {
      requestId: randomUUID(), status: 'not_found', candidates: [], duplicates: [],
      suggestions: {}, fieldEvidence: [], warnings: [], usage: null, cached: false,
    };

    if (editId !== undefined) {
      const target = await this.prisma.dvi_hotspot_place.findFirst({
        where: { hotspot_ID: editId, deleted: 0 },
        select: { hotspot_ID: true },
      });
      if (!target) throw new NotFoundException('Hotspot not found');
    }

    const existing = await this.prisma.dvi_hotspot_place.findMany({
      where: {
        deleted: 0, status: 1, hotspot_name: { not: null },
        ...(editId === undefined ? {} : { hotspot_ID: { not: editId } }),
      },
      select: {
        hotspot_ID: true, hotspot_name: true, hotspot_location: true, hotspot_address: true,
        hotspot_latitude: true, hotspot_longitude: true,
      },
      orderBy: { hotspot_ID: 'asc' },
    });
    const duplicates = existingMatches(existing, [input.name], input.cityHint);
    if (duplicates.length) return { ...base, status: 'duplicate', duplicates };

    const key = JSON.stringify(['v1', this.provider.model, normalizeVenue(input.name), normalizeCity(input.cityHint)]);
    const cached = this.cache.get(key);
    let found: SearchResult;
    try {
      if (cached && cached.expires > Date.now()) {
        found = cached.value;
        base.cached = true;
      } else {
        const pending = this.inFlight.get(key);
        if (pending) {
          base.cached = true;
          found = await pending;
        } else {
          if (this.inFlight.size + this.activeVideoSearches >= maxConcurrentSearches) {
            throw new HttpException('Hotspot search is busy. Try again shortly or continue manually.', HttpStatus.TOO_MANY_REQUESTS);
          }
          const search = this.lookup(input, key);
          this.inFlight.set(key, search);
          try {
            found = await search;
          } finally {
            this.inFlight.delete(key);
          }
        }
      }
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) throw error;
      this.logger.warn('Hotspot enrichment provider unavailable (request ' + base.requestId + ')');
      return { ...base, status: 'partial', warnings: ['AI search is unavailable. You can continue entering the hotspot manually.'] };
    }
    base.usage = base.cached ? null : found.usage;
    if (found.incomplete) {
      return { ...base, status: 'partial', warnings: ['AI search did not return usable evidence. Try again or continue manually.'] };
    }

    const matches = found.venues.filter(({ venue }) => !input.cityHint || normalizeCity(venue.city) === normalizeCity(input.cityHint));
    if (!matches.length) {
      return { ...base, warnings: ['No sourced venue matched this name and city. Check the name or city, or continue manually.'] };
    }

    const choice = input.candidateId
      ? matches.find(({ venue }) => venue.id === input.candidateId)
      : input.cityHint && matches.length === 1 &&
        normalizeVenue(matches[0].venue.name) === normalizeVenue(input.name) ? matches[0] : undefined;
    if (!choice) return {
      ...base, status: 'ambiguous', candidates: matches.map(({ venue }) => venue),
      warnings: [input.candidateId ? 'That choice is unavailable. Select a venue again.'
        : 'Choose the exact venue or refine the search with its city.'],
    };

    const names = [input.name, choice.venue.name];
    const confirmedDuplicates = existingMatches(existing, names, choice.venue.city, choice.suggestions);
    if (confirmedDuplicates.length) return { ...base, status: 'duplicate', venue: choice.venue, duplicates: confirmedDuplicates };

    // The cached AI choice is shared with edit previews. Enrich only this add response.
    let { suggestions, fieldEvidence, warnings } = choice;
    if (editId === undefined && !suggestions.latitude && !suggestions.longitude) {
      const point = await this.osm.lookup(choice.venue);
      if (point) {
        const nearby = existingMatches(existing, names, choice.venue.city, point);
        if (nearby.length) return { ...base, status: 'duplicate', venue: choice.venue, duplicates: nearby };
        suggestions = { ...suggestions, latitude: point.latitude, longitude: point.longitude };
        fieldEvidence = fieldEvidence.map(item => item.field === 'latitude' || item.field === 'longitude'
          ? { ...item, status: 'suggested', sources: point.sources } : item);
      } else {
        warnings = [...warnings, 'No confirmed map coordinates. Enter latitude and longitude manually.'];
      }
    }
    return {
      ...base, venue: choice.venue, suggestions, fieldEvidence, warnings,
      ...(choice.accessNote ? { accessNote: choice.accessNote } : {}),
      status: fieldEvidence.some(field => field.status === 'unknown' || field.status === 'conflicting') ? 'partial' : 'matched',
    };
  }

  async galleryVideo(user: PreviewUser | undefined, input: HotspotAiPreviewDto, editId?: number) {
    const userId = await this.requireAccess(user, editId === undefined ? 'create' : 'edit');
    this.countRequest(userId);
    if (editId !== undefined && !await this.prisma.dvi_hotspot_place.findFirst({
      where: { hotspot_ID: editId, deleted: 0 }, select: { hotspot_ID: true },
    })) throw new NotFoundException('Hotspot not found');
    if (this.inFlight.size + this.activeVideoSearches >= maxConcurrentSearches) {
      throw new HttpException('Hotspot search is busy. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeVideoSearches++;
    try {
      const result = await this.provider.searchVideo({ name: input.name, cityHint: input.cityHint });
      if (!result.data) return { status: 'unavailable' as const, video: null };
      const video = mapGalleryVideo(result.data, makeSources(result.sources, new Date().toISOString()));
      return { status: video ? 'matched' as const : 'not_found' as const, video };
    } catch {
      return { status: 'unavailable' as const, video: null };
    } finally {
      this.activeVideoSearches--;
    }
  }

  private async lookup(input: HotspotAiPreviewDto, key: string): Promise<SearchResult> {
    const options = await this.hotspots.formOptions();
    const result = await this.provider.search({ name: input.name, cityHint: input.cityHint, existingTypes: options.hotspotTypes });
    const venues = mapVenues(result.data, makeSources(result.sources, new Date().toISOString()), options);
    const returnedVenues = (result.data as { venues?: unknown } | null)?.venues;
    const incomplete = !Array.isArray(returnedVenues) || (returnedVenues.length > 0 && !venues.length);
    const value = { venues, usage: result.usage, incomplete };
    if (venues.length) {
      const now = Date.now();
      for (const [id, entry] of this.cache) if (entry.expires <= now) this.cache.delete(id);
      if (this.cache.size >= maxCachedSearches) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) this.cache.delete(oldest.value);
      }
      this.cache.set(key, { value, expires: now + ttlMs });
    }
    return value;
  }

  async requireAccess(user: PreviewUser | undefined, action: 'create' | 'edit'): Promise<number> {
    const id = Number(user?.userId ?? 0);
    const role = getRoleId(user);
    if (Number.isSafeInteger(id) && id > 0) {
      if (role === SystemRole.ADMIN || role === SystemRole.ACCOUNTS || role === SystemRole.OPERATION || role === SystemRole.TRAVEL_EXPERT ||
        (action === 'create' && isLegacyTravelExpertUser(user))) return id;

      if (role === SystemRole.STAFF && Number(user?.permissionRoleId) > 0 && Number(user?.staffId) > 0) {
        const permissions = await this.prisma.dvi_role_access.findMany({
          where: { role_ID: Number(user?.permissionRoleId), status: 1, deleted: 0,
            OR: [action === 'create' ? { write_access: 1 } : { modify_access: 1 }, { full_access: 1 }] },
          select: { page_menu_id: true },
        });
        const pages = await this.prisma.dvi_pagemenu.findMany({
          where: { page_menu_id: { in: permissions.map(row => row.page_menu_id) }, status: 1, deleted: 0 },
          select: { page_name: true, page_title: true },
        });
        if (pages.some(page => [page.page_name, page.page_title].some(text =>
          hotspotMenuKeys.has(normalizeVenue(text?.replace(/\.php$/i, '')).replace(/ /g, ''))))) return id;
      }
    }
    throw new ForbiddenException(action === 'create'
      ? 'Hotspot creation permission is required.' : 'Hotspot editing permission is required.');
  }

  private countRequest(id: number) {
    const now = Date.now();
    for (const [key, entry] of this.rate) if (entry.expires <= now) this.rate.delete(key);
    const current = this.rate.get(id);
    if (!current) this.rate.set(id, { count: 1, expires: now + rateWindowMs });
    else if (current.count >= maxRequestsPerUser) {
      throw new HttpException('Hotspot search limit reached. Try again shortly or continue manually.', HttpStatus.TOO_MANY_REQUESTS);
    } else current.count++;
  }
}
