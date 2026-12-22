import { createHash } from 'node:crypto';
import {
  HotspotAiCandidate, HotspotAiDay, HotspotAiEvidence, HotspotAiField,
  HotspotAiSource, HotspotAiSuggestions, HotspotAiVideo, hotspotWeekdays,
} from './dto/hotspot-ai-preview.dto';

export function normalizeVenue(value?: string | null): string {
  return (value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Common historical and current city names used interchangeably in DVi and public sources.
const cityAliases = new Map(Object.entries({
  mysuru: 'mysore', cochin: 'kochi', bangalore: 'bengaluru', madras: 'chennai',
  ooty: 'udhagamandalam', trivandrum: 'thiruvananthapuram', pondicherry: 'puducherry',
  alleppey: 'alappuzha', calicut: 'kozhikode', trichy: 'tiruchirappalli',
}));

export function normalizeCity(value?: string | null): string {
  const city = normalizeVenue(value);
  return cityAliases.get(city) ?? city;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function plainText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  // These values are saved in a shared master also consumed by legacy renderers.
  return trimmed.length <= limit && !/[<>\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : '';
}

function publicUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2000) return;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !url.hostname.includes('.')) return;
    url.hash = '';
    return url.href;
  } catch {
    return;
  }
}

export function makeSources(rows: { url?: string; title?: string }[], retrievedAt: string) {
  const sources = new Map<string, HotspotAiSource>();
  for (const row of rows) {
    const url = publicUrl(row?.url);
    if (!url) continue;
    const title = plainText(row.title, 200) || sources.get(url)?.title || new URL(url).hostname;
    sources.set(url, { url, title, retrievedAt });
  }
  return sources;
}

function videoUrl(value: unknown): string | undefined {
  const normalized = publicUrl(value);
  if (!normalized) return;
  const url = new URL(normalized);
  if (url.protocol !== 'https:' || url.port) return;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(url.hostname)) {
    const id = url.hostname === 'youtu.be'
      ? /^\/([\w-]{11})\/?$/.exec(url.pathname)?.[1]
      : url.pathname === '/watch' ? url.searchParams.get('v')
        : /^\/(?:shorts|embed)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
    if (id && /^[\w-]{11}$/.test(id)) return 'https://www.youtube.com/watch?v=' + id;
    return;
  }
  if (['vimeo.com', 'www.vimeo.com'].includes(url.hostname) && /^\/\d+\/?$/.test(url.pathname)) return url.origin + url.pathname;
  if (['dailymotion.com', 'www.dailymotion.com'].includes(url.hostname) && /^\/video\/[a-z0-9]+\/?$/i.test(url.pathname)) {
    return url.origin + url.pathname;
  }
  if (/\.(mp4|webm)$/i.test(url.pathname)) return normalized;
}

export function mapGalleryVideo(data: unknown, sources: ReturnType<typeof makeSources>): HotspotAiVideo | null {
  const candidate = record(data);
  const url = videoUrl(candidate.url);
  if (!url) return null;
  const source = [...sources.values()].find(item => videoUrl(item.url) === url);
  return source ? { url, title: plainText(candidate.title, 200) || source.title, source } : null;
}

const validTime = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);

export function coordinate(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))) return;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= max ? number : undefined;
}

function weeklyDay(row: Record<string, unknown>): HotspotAiDay | undefined {
  if (!Array.isArray(row.slots) || row.slots.length > 8) return;
  if (row.status === 'all_day' || row.status === 'closed') {
    if (row.slots.length !== 0) return;
    return { is24Hours: row.status === 'all_day', closed24Hours: row.status === 'closed', timeSlots: [] };
  }
  if (row.status !== 'slots' || row.slots.length === 0) return;
  const timeSlots: HotspotAiDay['timeSlots'] = [];
  for (const slot of row.slots.map(record)) {
    if (!validTime(slot.start) || !validTime(slot.end) || slot.start >= slot.end) return;
    timeSlots.push({ start: slot.start, end: slot.end });
  }
  timeSlots.sort((a, b) => a.start.localeCompare(b.start));
  if (timeSlots.some((slot, index) => index > 0 && slot.start < timeSlots[index - 1].end)) return;
  return { is24Hours: false, closed24Hours: false, timeSlots };
}

type EnrichedVenue = {
  venue: HotspotAiCandidate;
  suggestions: HotspotAiSuggestions;
  fieldEvidence: HotspotAiEvidence[];
  warnings: string[];
  accessNote?: { text: string; source: HotspotAiSource };
};

export function mapVenues(
  data: unknown,
  sources: ReturnType<typeof makeSources>,
  options: { hotspotTypes: string[]; locations: string[] },
): EnrichedVenue[] {
  const rows = record(data).venues;
  if (!Array.isArray(rows) || rows.length > 3) return [];

  const sourceFor = (url: unknown) => sources.get(publicUrl(url) ?? '');
  const venues = new Map<string, EnrichedVenue>();
  for (const row of rows.map(record)) {
    const name = plainText(row.name, 200);
    const city = plainText(row.city, 160);
    const identity = sourceFor(row.identityUrl);
    if (!normalizeVenue(name) || !normalizeCity(city) || !identity) continue;

    const fieldEvidence: HotspotAiEvidence[] = [];
    const warnings: string[] = [];
    const suggestions: HotspotAiSuggestions = { name };
    const evidence = (field: HotspotAiField, status: HotspotAiEvidence['status'], sources: HotspotAiSource[] = []) => {
      fieldEvidence.push({ field, status, sources });
    };
    evidence('name', 'verified', [identity]);

    for (const field of ['address', 'landmark'] as const) {
      const value = plainText(row[field], field === 'landmark' ? 250 : 500);
      const source = sourceFor(row[field + 'Url']);
      if (source && value) suggestions[field] = value;
      evidence(field, source && value ? 'verified' : 'unknown', source && value ? [source] : []);
    }

    const latitude = coordinate(row.latitude, 90);
    const longitude = coordinate(row.longitude, 180);
    const coordinateSource = sourceFor(row.coordinatesUrl);
    if (coordinateSource && latitude !== undefined && longitude !== undefined && (latitude !== 0 || longitude !== 0)) {
      suggestions.latitude = String(latitude);
      suggestions.longitude = String(longitude);
    }
    for (const field of ['latitude', 'longitude'] as const) {
      evidence(field, suggestions[field] ? 'verified' : 'unknown', coordinateSource && suggestions[field] ? [coordinateSource] : []);
    }

    const ratingSource = sourceFor(row.ratingUrl);
    // The master form accepts ratings at one decimal precision.
    if (ratingSource && typeof row.rating === 'number' && row.ratingScale === 5 &&
      row.rating > 0 && row.rating <= 5 && Number.isInteger(row.rating * 10)) {
      suggestions.rating = row.rating;
    }
    evidence('rating', suggestions.rating ? 'verified' : 'unknown', ratingSource && suggestions.rating ? [ratingSource] : []);

    const location = options.locations.find(value => normalizeVenue(value) === normalizeVenue(city)) ??
      options.locations.find(value => normalizeCity(value) === normalizeCity(city));
    if (location) suggestions.locations = [location];
    else warnings.push('Select a DVi location manually for this venue.');
    evidence('locations', location ? 'suggested' : 'unknown', location ? [identity] : []);

    const description = plainText(row.description, 800);
    if (description) suggestions.description = description;
    const type = options.hotspotTypes.find(value => normalizeVenue(value) === normalizeVenue(plainText(row.type, 250)));
    if (type) suggestions.type = type;
    if (validTime(row.duration) && row.duration !== '00:00') suggestions.duration = row.duration;
    for (const field of ['description', 'type', 'duration'] as const) {
      evidence(field, suggestions[field] ? 'suggested' : 'unknown', suggestions[field] ? [identity] : []);
    }
    const disclaimer = plainText(row.disclaimer, 500);
    const disclaimerSource = sourceFor(row.disclaimerUrl);
    if (disclaimer && disclaimerSource) {
      suggestions.disclaimer = disclaimer;
      evidence('disclaimer', 'verified', [disclaimerSource]);
    }

    const hours = Array.isArray(row.hours) && row.hours.length <= 28 ? row.hours.map(record) : [];
    for (const day of hotspotWeekdays) {
      const reports = hours.filter(item => item.day === day);
      const daySources = [...new Set(reports.flatMap(report => Array.isArray(report.officialUrls)
        ? report.officialUrls.map(sourceFor).filter((source): source is HotspotAiSource => !!source) : []))].slice(0, 4);
      const timings = reports.map(report => Array.isArray(report.officialUrls) &&
        report.officialUrls.some(url => sourceFor(url)) ? weeklyDay(report) : undefined);
      const timing = timings[0];
      const consistent = timing && timings.every(item => JSON.stringify(item) === JSON.stringify(timing));
      let status: HotspotAiEvidence['status'] = 'unknown';
      if (consistent) {
        (suggestions.openingHours ??= {})[day] = timing;
        status = 'verified';
      } else if (reports.length > 1 || reports[0]?.status === 'conflicting') {
        status = 'conflicting';
        warnings.push('Conflicting hours for ' + day + '. Review the sources before entering times.');
      } else if (reports.length) {
        warnings.push('Review ' + day + ' manually. Its hours were incomplete, invalid, or crossed midnight.');
      }
      evidence('openingHours.' + day as HotspotAiField, status, daySources);
    }
    if (fieldEvidence.some(item => item.field.startsWith('openingHours.') && item.status === 'unknown')) {
      warnings.push('Some weekdays lack confirmed hours. An empty day does not indicate closure.');
    }
    if (row.dateSpecificHours === true) warnings.push('Check published holiday, seasonal, or date-specific hours separately.');
    const accessText = plainText(row.accessNote, 180);
    const accessSource = sourceFor(row.accessNoteUrl);

    const id = createHash('sha256').update(JSON.stringify([normalizeVenue(name), normalizeCity(city),
      normalizeVenue(suggestions.address), identity.url])).digest('hex').slice(0, 24);
    venues.set(id, {
      venue: { id, name, city, address: suggestions.address, source: identity },
      suggestions, fieldEvidence, warnings,
      ...(accessText && accessSource ? { accessNote: { text: accessText, source: accessSource } } : {}),
    });
  }
  return [...venues.values()];
}
