import type { verifiedPreviewWindows } from './automatic-hotspot-luna';
import type { PreviewWindow } from './automatic-hotspot-preview.optimizer';
import { LUNCH_END_SECONDS, LUNCH_START_SECONDS, overlapsLunch } from '../engines/helpers/timeline-lunch-policy';

type TimingEvidence = ReturnType<typeof verifiedPreviewWindows>;
type SavedVisit = { start?: number; end?: number; arrival?: number; closed: boolean; reserveLunch?: boolean };
type Finding = { status: 'fits' | 'conflict' | 'unverified'; reason: string; sources: string[] };

function displayTime(minutes: number) {
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

export function reviewSavedHotspotVisit(visit: SavedVisit, evidence?: TimingEvidence): Finding {
  const sources = evidence?.sources ?? [];
  const { start, end, arrival } = visit;
  if (start == null || end == null || end <= start) {
    return { status: 'unverified', reason: 'The saved visit has no usable start and end time.', sources };
  }
  if (visit.closed) return { status: 'conflict', reason: 'DVi marks this hotspot closed for the travel weekday.', sources };
  if (visit.reserveLunch && overlapsLunch(start * 60, end * 60)) {
    const interval = `${displayTime(LUNCH_START_SECONDS / 60)}–${displayTime(LUNCH_END_SECONDS / 60)}`;
    return { status: 'conflict', reason: `The saved visit overlaps DVi’s ${interval} lunch break. ${evidence?.note || ''}`.trim(), sources };
  }
  const published = evidence?.publishedWindows ?? [];
  if (!published.length) {
    return { status: 'unverified', reason: evidence?.note || 'Official hours or a confirmed session are unavailable.', sources };
  }

  const matches = (window: PreviewWindow) => window.fixed
    ? start === window.start && end === window.end
    : start >= window.start && end <= window.end && start <= (window.lastEntry ?? window.end);
  const matching = published.filter(matches);
  if (!matching.length) {
    const ranges = published.slice(0, 4).map(window => `${displayTime(window.start)}–${displayTime(window.end)}`).join(', ');
    return { status: 'conflict', reason: `The saved visit does not fit the published window${published.length > 1 ? 's' : ''} (${ranges} IST).`, sources };
  }

  const meetsReporting = (window: PreviewWindow) => !window.fixed || window.lastEntry == null || (arrival != null && arrival <= window.lastEntry);
  if (!matching.some(meetsReporting)) {
    return arrival == null
      ? { status: 'unverified', reason: 'The saved visit matches the session time, but arrival before the reporting deadline is unverified.', sources }
      : { status: 'conflict', reason: 'The saved arrival misses the session’s reporting deadline.', sources };
  }

  const feasible = evidence?.windows.find(window => matches(window) && meetsReporting(window));
  if (!feasible) return { status: 'unverified', reason: 'The saved visit matches the published session, but seats for the party are unconfirmed.', sources };
  return { status: 'fits', reason: feasible.fixed ? 'The saved visit fits the published session and ticket availability.' :
    'The saved visit fits the published opening hours. Admission remains subject to availability.', sources };
}
