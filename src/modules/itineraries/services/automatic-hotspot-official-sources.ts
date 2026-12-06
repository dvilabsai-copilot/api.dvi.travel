import type { PreviewWindow } from './automatic-hotspot-preview.optimizer';

const tourismDomains = ['keralatourism.org', 'incredibleindia.gov.in', 'kfdc.kerala.gov.in', 'idukki.nic.in'];
const operatorDomains = new Map<number, string[]>([
  [207, ['periyartigerreserve.org']],
  [221, ['kdhptea.com', 'booking.kdhptea.com']],
  [451, ['indiaseashellmuseum.in']],
  [453, ['madrascrocodilebank.org']],
  [454, ['dakshinachitra.net']],
  [488, ['elephantjunction.in']],
  [670, ['periyartourism.org']],
  [755, ['periyartourism.org']],
  [763, ['carmelagirielephantparkmunnar.com']],
]);

export const teaMuseumOfficialUrls = [
  'https://www.keralatourism.org/munnar/tata-tea-museum',
  'https://www.incredibleindia.gov.in/en/kerala/munnar/kannan-devan-tea-museum',
] as const;

export const preferredHotspotPages = new Map<number, readonly string[]>([
  [221, teaMuseumOfficialUrls],
  [451, ['https://indiaseashellmuseum.in/visit/']],
  [453, ['https://madrascrocodilebank.org/visit_us']],
  [454, ['https://dakshinachitra.net/visit/']],
]);

export function officialHotspotDomains(id: number): string[] {
  return [...tourismDomains, ...(operatorDomains.get(id) ?? [])];
}

export function officialHotspotSource(id: number, value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !officialHotspotDomains(id).includes(host)) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (key.startsWith('utm_')) url.searchParams.delete(key);
    return url.href;
  } catch {
    return null;
  }
}

export function overlapOpeningWindows(a: PreviewWindow[], b: PreviewWindow[]): PreviewWindow[] {
  return a.flatMap(first => b.flatMap(second => {
    const start = Math.max(first.start, second.start);
    const end = Math.min(first.end, second.end);
    const lastEntry = Math.min(first.lastEntry ?? end, second.lastEntry ?? end);
    return start < end && lastEntry >= start ? [{ start, end, ...(lastEntry < end ? { lastEntry } : {}) }] : [];
  }));
}

function timeFromMatch(hour: string, minute: string, halfDay: string): number | undefined {
  const hours = Number(hour);
  const minutes = Number(minute);
  if (hours < 1 || hours > 12 || minutes > 59) return;
  return (hours % 12 + (halfDay.toLowerCase() === 'p' ? 12 : 0)) * 60 + minutes;
}

export async function readTeaMuseumOfficialHours(request: typeof fetch = fetch) {
  const pages = await Promise.all(teaMuseumOfficialUrls.map(async url => {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(6500) });
    if (!response.ok) throw new Error('Official Tea Museum hours are unavailable.');
    return (await response.text()).replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ');
  }));
  const kerala = /museum is open from (\d{1,2})[.:](\d{2})\s*([ap])\.?m\.?\s+to\s+(\d{1,2})[.:](\d{2})\s*([ap])\.?m\.?\s+on all days/i.exec(pages[0]);
  const indiaOpen = /Opening time\s*[-–]\s*(\d{1,2}):(\d{2})\s*([ap])m/i.exec(pages[1]);
  const indiaClose = /Closing time\s*[-–]\s*(\d{1,2}):(\d{2})\s*([ap])m/i.exec(pages[1]);
  if (!kerala || !indiaOpen || !indiaClose) throw new Error('Official Tea Museum hours could not be read.');
  const startKerala = timeFromMatch(kerala[1], kerala[2], kerala[3]);
  const endKerala = timeFromMatch(kerala[4], kerala[5], kerala[6]);
  const startIndia = timeFromMatch(indiaOpen[1], indiaOpen[2], indiaOpen[3]);
  const endIndia = timeFromMatch(indiaClose[1], indiaClose[2], indiaClose[3]);
  if (startKerala == null || endKerala == null || startIndia == null || endIndia == null) {
    throw new Error('Official Tea Museum hours are invalid.');
  }
  return overlapOpeningWindows([{ start: startKerala, end: endKerala }], [{ start: startIndia, end: endIndia }]);
}
