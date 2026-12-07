import type { dvi_hotspot_timing, dvi_hotspot_verified_hours } from '@prisma/client';
import type { PreviewWindow } from './automatic-hotspot-preview.optimizer';
import { hotspotVenueKey, matchingHours, validatedHoursRules } from './automatic-hotspot-reuse';
import { tripAdvisorMasterHours } from './trip-advisor-context';

type Venue = { hotspot_ID: number; hotspot_name: string | null; hotspot_location: string | null; hotspot_address: string | null };
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

export function sightseeingOperatingWindows(venue: Venue, timings: dvi_hotspot_timing[], date: string,
  verified?: Pick<dvi_hotspot_verified_hours, 'venue_key' | 'rules'>) {
  const weekday = (new Date(date).getUTCDay() + 6) % 7;
  const master = tripAdvisorMasterHours(timings, weekday);
  const key = hotspotVenueKey({ name: venue.hotspot_name ?? '', location: venue.hotspot_location ?? '', address: venue.hotspot_address ?? '' });
  const validated = verified?.venue_key === key ? matchingHours(validatedHoursRules(venue.hotspot_ID, verified.rules), date) : undefined;
  const windows: PreviewWindow[] = validated ? validated.windows : master.today.flatMap(timing => {
    if (timing.closed) return [];
    if (timing.allDay) return [{ start: 0, end: 1440 }];
    if (!timing.opens || !timing.closes) return [];
    const start = minutes(timing.opens), end = minutes(timing.closes);
    return start < end ? [{ start, end }] : [];
  });
  const closed = validated ? validated.closed === true : master.today.length > 0 && master.today.every(row => row.closed);
  return { windows, closed, validated, weeklyClosures: master.weeklyClosures };
}
