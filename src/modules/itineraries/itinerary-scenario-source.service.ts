import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import * as scenarioBuilder from '../../../scripts/analyze-itinerary-hotspot-scenarios';
import { sightseeingOrderChanged, type AutomaticApplyEvidence, type AutomaticDecisionDay } from './services/itinerary-optimization-evidence';

type ScenarioSourceResult = {
  quoteId: string;
  dayNo: number | null;
  markdown: string;
  sourceFile: string;
  heading: string;
};

const safe = (value: string) => value.replace(/[\r\n]/g, ' ').replace(/[\\|<>*_[\]`]/g, '\\$&');
const clock = (value: number | null) => value === null ? '—' :
  `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
const sources = { ai: 'AI-assisted planning', reuse: 'Revalidated saved plan', rules: 'DVi rules', manual: 'Manual insertion' };
type RunView = { state?: string; reason?: string; planId?: number; applicationId?: number; automatic?: AutomaticApplyEvidence;
  learn?: AutomaticDecisionDay[]; days?: AutomaticDecisionDay[];
  outcomes?: { days: number[]; state: string; reason?: string; omissions?: { id: number; name?: string; reason: string }[] }[] };

function dayMarkdown(day: AutomaticDecisionDay) {
  const outline = (title: string, stops: AutomaticDecisionDay['before']) => [
    `**${title}**`,
    ...stops.map(stop => `- ${clock(stop.start)}–${clock(stop.end)} · ${safe(stop.name)}${stop.priority ? ` (DVi P${stop.priority})` : ''}${stop.fixed ? ' · Fixed' : ''}`),
    ...(!stops.length ? ['No saved stops.'] : []),
  ].join('\n');
  const timeAt = (stop: AutomaticDecisionDay['changes'][number]['previous']) =>
    stop ? `Day ${stop.day}, ${clock(stop.start)}–${clock(stop.end)}` : '—';
  const savedChanges = day.changes.flatMap(item => {
    if (item.type !== 'retimed' || !item.previous || !item.current ||
        item.previous.start !== item.current.start || item.previous.end !== item.current.end) return [item];
    return sightseeingOrderChanged(day.before, day.after, item.id) ? [{ ...item, type: 'reordered' }] : [];
  });
  const changes = savedChanges.length ? [
    '| Hotspot | Change | Before | After | Reason |',
    '| --- | --- | --- | --- | --- |',
    ...savedChanges.map(item => `| ${safe(item.name)} | ${item.type} | ${timeAt(item.previous)} | ${timeAt(item.current)} | ${safe(item.reason)} |`),
  ].join('\n') : 'The saved sightseeing stops and times stayed the same.';
  const sections = [`### Day ${day.day} · ${day.date}`, changes, outline('Before', day.before), outline('After', day.after)];
  if (day.travel) sections.push(`**Comparable road estimate**  \n${day.travel.before.km.toFixed(1)} km / ${day.travel.before.minutes} min before · ${day.travel.after.km.toFixed(1)} km / ${day.travel.after.minutes} min after. ${day.travel.basis}.`);
  if (day.excluded.length) sections.push(['**Excluded candidates**', ...day.excluded.map(item => `- ${safe(item.name)} · ${safe(item.reason)}`)].join('\n'));
  if (day.warnings.length) sections.push(day.warnings.map(item => `- ${safe(item)}`).join('\n'));
  return sections.join('\n\n');
}

@Injectable()
export class ItineraryScenarioSourceService {
  constructor(private readonly prisma: PrismaService) {}

  async getScenarioMarkdown(quoteId: string, dayNo?: number): Promise<ScenarioSourceResult> {
    const normalizedQuoteId = String(quoteId || '').trim();
    if (!normalizedQuoteId) {
      throw new Error('Quote ID is required.');
    }

    const normalizedDayNo = Number.isInteger(dayNo as number) && Number(dayNo) > 0 ? Number(dayNo) : undefined;
    const scenarioLabel = normalizedDayNo
      ? `Source Preview - ${normalizedQuoteId} Day ${normalizedDayNo}`
      : `Source Preview - ${normalizedQuoteId}`;

    const persisted = await this.savedDecisions(normalizedQuoteId, normalizedDayNo);
    if (persisted) return { quoteId: normalizedQuoteId, dayNo: normalizedDayNo ?? null, markdown: persisted,
      sourceFile: 'saved-optimization-decisions', heading: scenarioLabel.replace('Source Preview', 'Learn') };

    let markdown: string;
    try {
      const generator = (scenarioBuilder as any).default ?? scenarioBuilder;
      markdown = await generator.buildScenarioMarkdown(
        normalizedQuoteId,
        scenarioLabel,
        normalizedDayNo ? { dayNo: normalizedDayNo } : undefined,
        this.prisma as any,
      );
    } catch (error: any) {
      const message = String(error?.message || error || '');
      if (/not found|does not exist/i.test(message)) {
        throw new NotFoundException(message);
      }
      throw error;
    }

    return {
      quoteId: normalizedQuoteId,
      dayNo: normalizedDayNo ?? null,
      markdown: `> Legacy scenario reconstructed from the current itinerary. Reasons are inferred.\n\n${markdown}`,
      sourceFile: 'live-db-generator',
      heading: scenarioLabel,
    };
  }

  private async savedDecisions(quoteId: string, dayNo?: number) {
    const plan = await this.prisma.dvi_itinerary_plan_details.findFirst({ where: { itinerary_quote_ID: quoteId, deleted: 0 },
      orderBy: { itinerary_plan_ID: 'desc' }, select: { itinerary_plan_ID: true, itinerary_quote_ID: true } });
    if (!plan?.itinerary_quote_ID) return null;
    const rows = await this.prisma.dvi_destination_planning_runs.findMany({ where: {
      scope: plan.itinerary_quote_ID, kind: { in: ['apply', 'apply-rollback', 'auto-noop', 'auto-job', 'auto-manual'] },
      request: { path: '$.planId', equals: plan.itinerary_plan_ID },
    }, select: { id: true, kind: true, request: true, result: true, created_at: true }, orderBy: { id: 'desc' }, take: 40 });
    const rolledBack = new Set(rows.flatMap(row => row.kind === 'apply-rollback' ?
      ((row.request as RunView).applicationId ?? []) : []));
    let latestApplied = true;
    const sections = rows.flatMap(row => {
      const request = row.request as RunView;
      const result = row.result as RunView;
      const stamp = row.created_at.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
      if (row.kind === 'auto-job') {
        const notes = (result.outcomes ?? []).filter(scope => dayNo === undefined || scope.days.includes(dayNo)).flatMap(scope => [
          ...(scope.reason ? [scope.reason] : []), ...(scope.omissions ?? []).map(item => `${item.name ?? `#${item.id}`} · ${item.reason}`),
        ]);
        if (result.reason) notes.unshift(result.reason);
        if (!notes.length && result.state !== 'queued' && result.state !== 'running') return [];
        return [`## Optimization run #${row.id} · ${stamp}\n\n${result.state === 'queued' || result.state === 'running' ?
          'Optimization is pending. The last saved itinerary is available.' : notes.map(note => `- ${safe(note)}`).join('\n')}`];
      }
      const days = (result?.learn ?? (row.kind === 'auto-noop' || row.kind === 'auto-manual' ? result?.days : undefined))
        ?.filter(day => dayNo === undefined || day.day === dayNo);
      if (!days?.length || !request.automatic) return [];
      const applied = row.kind === 'apply' || row.kind === 'auto-manual';
      const state = rolledBack.has(row.id) ? 'Rolled back' : applied ?
        latestApplied ? 'Latest saved optimization' : 'Saved optimization' : 'No change';
      if (applied && !rolledBack.has(row.id)) latestApplied = false;
      return [[`## ${state} · #${row.id}`, `${stamp} · ${sources[request.automatic.source]}`, ...days.map(dayMarkdown)].join('\n\n')];
    });
    return sections.length ? sections.join('\n\n') : null;
  }
}
