import { withSkippedHistory, type SkipCheck } from './services/learn-skipped-history';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';
import { readLearnComparison } from './services/learn-optimization-comparison';
import { learnDayHistory } from './services/learn-day-history';
import { readSelection } from './services/hotspot-selection-evidence';
import * as scenarioBuilder from '../../../scripts/analyze-itinerary-hotspot-scenarios';
import { sightseeingOrderChanged, type AutomaticApplyEvidence, type AutomaticDecisionDay } from './services/itinerary-optimization-evidence';

type ScenarioSourceResult = {
  quoteId: string;
  dayNo: number | null;
  markdown: string;
  sourceFile: string;
  heading: string;
  mapVersions?: { id: number; label: string }[];
  comparison?: Awaited<ReturnType<typeof readLearnComparison>>;
  selection?: Awaited<ReturnType<typeof readSelection>> & SkipCheck;
};

const safe = (value: string) => value.replace(/[\r\n]/g, ' ').replace(/[\\|<>*_[\]`]/g, '\\$&');
const clock = (value: number | null) => value === null ? '—' :
  `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
const sources = { ai: 'AI-assisted planning', reuse: 'Revalidated saved plan', rules: 'DVi rules', manual: 'Manual insertion' };
const ist = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
const chronology = (a: AutomaticDecisionDay['before'][number], b: AutomaticDecisionDay['before'][number]) =>
  (a.start ?? Infinity) - (b.start ?? Infinity) || (a.end ?? Infinity) - (b.end ?? Infinity) || a.position - b.position;
type RunView = { state?: string; reason?: string; planId?: number; applicationId?: number; automatic?: AutomaticApplyEvidence;
  learn?: AutomaticDecisionDay[]; days?: AutomaticDecisionDay[];
  draft?: Parameters<typeof readLearnComparison>[3]['draft'];
  comparison?: Parameters<typeof readLearnComparison>[3]['comparison'];
  outcomes?: { days: number[]; state: string; reason?: string; omissions?: { id: number; name?: string; reason: string }[] }[] };

function dayMarkdown(day: AutomaticDecisionDay) {
  const outline = (title: string, stops: AutomaticDecisionDay['before']) => [
    `**${title}**`,
    ...[...stops].sort(chronology).map(stop => `- ${clock(stop.start)}–${clock(stop.end)} · ${safe(stop.name)}${stop.priority ? ` (DVi P${stop.priority})` : ''}${stop.fixed ? ' · Fixed' : ''}`),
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
  const counts = (['added', 'omitted', 'replaced', 'moved', 'retimed', 'reordered'] as const).flatMap(type => {
    const count = savedChanges.filter(change => change.type === type).length;
    return count ? [`${count} ${type}`] : [];
  });
  const sections = [`### Day ${day.day} · ${day.date}`, ...(counts.length ? [counts.join(' · ')] : [])];
  if (day.travel) sections.push(`**Comparable road estimate**  \n${day.travel.before.km.toFixed(1)} km / ${day.travel.before.minutes} min before · ${day.travel.after.km.toFixed(1)} km / ${day.travel.after.minutes} min after. ${day.travel.basis}.`);
  sections.push(changes, outline('Previous schedule', day.before), outline('Final schedule', day.after));
  if (day.excluded.length) sections.push(['**Excluded candidates**', ...day.excluded.map(item => `- ${safe(item.name)} · ${safe(item.reason)}`)].join('\n'));
  if (day.warnings.length) sections.push(day.warnings.map(item => `- ${safe(item)}`).join('\n'));
  return sections.join('\n\n');
}

@Injectable()
export class ItineraryScenarioSourceService {
  constructor(private readonly prisma: PrismaService) {}

  async getLearnDay(quoteId: string, dayNo: number, actor?: number): Promise<ScenarioSourceResult> {
    const saved = await readSelection(this.prisma, quoteId, dayNo);
    if (!saved) return this.getScenarioMarkdown(quoteId, dayNo);
    const checked = await withSkippedHistory(this.prisma,quoteId,dayNo,saved,actor).catch(error=>{
      Logger.warn('Skipped hotspot check unavailable for day ' + dayNo + ' (' + error?.name + ')', 'Learn');
      return saved;
    });
    const selection: NonNullable<ScenarioSourceResult["selection"]> = await learnDayHistory(this.prisma,checked);
    const lines = selection.selected.map((s,i) => `${i+1}. **${safe(s.name)}** · ${[s.replayed ? 'Planner replay — ' + s.reason : s.reason,s.fit ?? '',...s.details].filter(Boolean).map(safe).join(' · ')}`);
    if (selection.skipCheckAt) lines.push('', 'Skipped stops checked on ' + ist.format(new Date(selection.skipCheckAt)) +
      ' using the saved route. The original skip reasons were not recorded.');
    if (selection.rejected.length) lines.push('', '### Not selected on Day ' + dayNo,
      ...selection.rejected.map(s => '- **' + safe(s.name) + '** · ' + safe(s.reason)));
    return { quoteId, dayNo, heading: `Learn · Day ${dayNo}`, sourceFile: 'saved-route-selection',
      selection, markdown: lines.join('\n') || 'No sightseeing visits are scheduled on this day.',
      mapVersions: selection.history.filter(item => item.changed).map(item => ({ id: item.id, label: 'Previous route' })) };
  }

  async getScenarioMarkdown(quoteId: string, dayNo?: number, selectedRoute = false): Promise<ScenarioSourceResult> {
    const normalizedQuoteId = String(quoteId || '').trim();
    if (!normalizedQuoteId) {
      throw new Error('Quote ID is required.');
    }

    const normalizedDayNo = Number.isInteger(dayNo as number) && Number(dayNo) > 0 ? Number(dayNo) : undefined;
    if (selectedRoute && normalizedDayNo) return this.getLearnDay(normalizedQuoteId, normalizedDayNo);
    const scenarioLabel = normalizedDayNo
      ? `Source Preview - ${normalizedQuoteId} Day ${normalizedDayNo}`
      : `Source Preview - ${normalizedQuoteId}`;

    const persisted = await this.savedDecisions(normalizedQuoteId, normalizedDayNo);
    if (persisted) return { quoteId: normalizedQuoteId, dayNo: normalizedDayNo ?? null, ...persisted,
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
      markdown: `> Learn uses the saved itinerary. Sections marked Recorded come from the timeline build. Other explanations are inferred.\n\n${markdown}`,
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
      const stamp = `${ist.format(row.created_at)} IST`;
      if (row.kind === 'auto-job') {
        const scopes = (result.outcomes ?? []).filter(scope => dayNo === undefined || scope.days.includes(dayNo));
        const pending = result.state === 'queued' || result.state === 'running';
        const blocked = result.state === 'blocked' || scopes.some(scope => scope.state === 'blocked');
        const notes = scopes.flatMap(scope => [
          ...(scope.reason && !scope.reason.startsWith('AI was unavailable') ? [scope.reason] : []),
          ...(scope.omissions ?? []).map(item => `${item.name ?? `#${item.id}`} · ${item.reason}`),
        ]);
        if (result.reason) notes.unshift(result.reason);
        if (!notes.length && !pending && !blocked) return [];
        const status = pending ? 'Optimization in progress' : blocked ? 'Optimization could not be applied to every day' : 'Scheduling notes';
        const summary = pending ? 'The last saved itinerary is available.' : blocked ?
          'The affected days retain their saved schedule. Review the constraints below.' : '';
        return [[`## ${status} · #${row.id}`, stamp, summary, notes.map(note => `- ${safe(note)}`).join('\n')].filter(Boolean).join('\n\n')];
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
    if (!sections.length) return null;
    const latestComparison = rows.find(row => {
      const request = row.request as RunView;
      const result = row.result as RunView;
      return (row.kind === 'apply' || row.kind === 'auto-noop') && (result?.comparison?.winner || request?.automatic?.source === 'ai') &&
        (result?.learn ?? result?.days)?.some(day => dayNo === undefined || day.day === dayNo);
    });
    const request = latestComparison?.request as RunView | undefined;
    const result = latestComparison?.result as RunView | undefined;
    const comparison = latestComparison && result ? await readLearnComparison(this.prisma, quoteId, plan.itinerary_plan_ID, {
      id: latestComparison.id, saved: latestComparison.kind === 'apply', rolledBack: rolledBack.has(latestComparison.id),
      draft: request?.draft, days: result.learn ?? result.days ?? [], comparison: result.comparison,
    }, dayNo) : null;
    const mapVersions = rows.flatMap(row => {
      const request = row.request as RunView;
      const result = row.result as RunView;
      if (row.kind !== 'apply' || !request.draft || !result.learn?.some(d => d.day === dayNo)) return [];
      return [{ id: row.id, label: (sources[request.automatic?.source] || 'Saved change') + ' #' + row.id + (rolledBack.has(row.id) ? ' (rolled back)' : '') }];
    });
    return { mapVersions, markdown: sections.join('\n\n'), ...(comparison && { comparison }) };
  }
}
