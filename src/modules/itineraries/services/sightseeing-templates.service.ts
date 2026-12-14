import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type dvi_hotspot_day_plan_versions } from '@prisma/client';
import { PrismaService } from '../../../prisma.service';
import { approvedStops, hotspotVenueKey, validatedHoursRules, type ApprovedStop } from './automatic-hotspot-reuse';
import { DailyOptimizationContextService } from './daily-optimization-context';
import { admissionUnconfirmed, loadDailyRoadContext, optimizeDailyDraft, validateDailyDraft } from './daily-optimization-scheduler';
import type { DraftRoadContext, DraftStop, ReuseProfile, SavedDay } from './daily-optimization.types';
import { tripAdvisorMasterHours } from './trip-advisor-context';
import { tripPoint } from './trip-advisor-road';
import { cityKey, type IntelligenceEntry } from './destination-intelligence.service';

export type TemplateVersion = dvi_hotspot_day_plan_versions;
export type TemplateDefinition = { profile: ReuseProfile; start: number; end: number };
export type TemplateWindow = { start: number; end: number };
type TemplateDb = Prisma.TransactionClient;
const aiApprovalSource = 'approved-ai-improvement';
export const templateJson = (value: unknown) => value as Prisma.InputJsonValue;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active = { status: 1, deleted: 0 };
const viable = (validation: ReturnType<typeof validateDailyDraft>) => validation.status === 'verified' || validation.status === 'provisional';

export function reusableProfileKey(profile: ReuseProfile) {
  return digest([profile.routeKey, profile.from.id, profile.to.id, profile.vias.map(via => via.id), profile.weekday,
    profile.dayType, profile.exploreDestination, profile.vehicle, profile.sightseeingAllowed, profile.departureKind]);
}

export function reusableStopIds(stops: ApprovedStop[]) {
  return stops.flatMap(stop => stop.alternateId === undefined ? [stop.id] : [stop.id, stop.alternateId]);
}

export function resolveTemplateOrder(context: DraftRoadContext, steps: ApprovedStop[]) {
  const eligible = new Set(context.eligible.map(stop => stop.id));
  const choices = steps.map(step => [step.id, step.alternateId].flatMap(id => id !== undefined && eligible.has(id)
    ? [{ id, preference: step.preference ?? null }] : []));
  if (!choices.length || choices.some(choice => !choice.length)) return null;
  // Test complete sequences, preserving approved order even where a prefix cannot end the day.
  let attempts = 0;
  const find = (order: DraftStop[], index: number): ReturnType<typeof validateDailyDraft> | null => {
    if (attempts >= 64) return null;
    if (index === choices.length) {
      attempts++;
      const validation = validateDailyDraft(context, order);
      return viable(validation) && validation.placed.length === steps.length ? validation : null;
    }
    for (const next of choices[index]) {
      const found = find([...order, next], index + 1);
      if (found) return found;
    }
    return null;
  };
  return find([], 0);
}

export function adaptTemplate(context: DraftRoadContext, steps: ApprovedStop[]) {
  const exact = resolveTemplateOrder(context, steps);
  if (exact) return { mode: 'approved-order' as const, validation: exact, autoAdded: [] as number[], rejectedSuggestions: [] as typeof exact.skipped };
  const seed = steps.map(stop => ({ id: stop.id, preference: stop.preference ?? null }));
  const substitutes = steps.flatMap(stop => stop.alternateId === undefined ? [] : [{ id: stop.alternateId, preference: stop.preference ?? null }]);
  const adapted = optimizeDailyDraft(context, seed, substitutes);
  return viable(adapted.validation) && adapted.validation.placed.length ? { mode: 'adapted' as const, ...adapted } : null;
}

@Injectable()
export class SightseeingTemplatesService {
  constructor(private readonly db: PrismaService, private readonly contexts: DailyOptimizationContextService) {}

  async matches(profile: ReuseProfile, day: SavedDay) {
    if (!profile.sightseeingAllowed || !['active', 'own'].includes(profile.vehicle) ||
        profile.weekday !== new Date(day.date).getUTCDay()) return [];
    const rows = await this.db.dvi_hotspot_day_plan_versions.findMany({ where: {
      route_key: profile.routeKey, profile_key: reusableProfileKey(profile), active_key: { not: null },
    }, orderBy: { approved_at: 'desc' } });
    const systemApproved = (version: TemplateVersion) => (version.verification as { source?: string } | null)?.source === aiApprovalSource;
    const distance = (definition: TemplateDefinition) => Math.abs(day.start - definition.start) + Math.abs(day.deadline - definition.end);
    return rows.map(row => ({ row, definition: row.definition as unknown as TemplateDefinition, stops: approvedStops(row.stops) ?? [] }))
      .filter(({ definition, stops }) => stops.length && day.deadline > definition.start && day.start < definition.end)
      .sort((a, b) => Number(systemApproved(a.row)) - Number(systemApproved(b.row)) ||
        distance(a.definition) - distance(b.definition) || b.row.id - a.row.id);
  }

  async saveApprovedAi(tx: TemplateDb, input: {
    applicationId: number; draft: { kind: 'daily' | 'stay'; id: number }; actor: number;
    days: { profile: ReuseProfile; roads: DraftRoadContext; validation: ReturnType<typeof validateDailyDraft> }[];
  }) {
    const days = input.days.flatMap(({ profile, roads, validation }) => {
      const { day } = roads;
      const stops = approvedStops(validation.placed);
      if (!stops || !profile.sightseeingAllowed || !['active', 'own'].includes(profile.vehicle) ||
          day.start >= day.deadline || profile.weekday !== new Date(day.date).getUTCDay()) return [];
      const templateValidation = resolveTemplateOrder(roads, stops);
      if (!templateValidation || templateValidation.blockers.length || templateValidation.skipped.length ||
          !templateValidation.proposed?.road || templateValidation.proposed.arrival > templateValidation.policy.target) return [];
      const definition = { profile, start: day.start, end: day.deadline };
      const profileKey = reusableProfileKey(profile);
      const templateKey = digest([aiApprovalSource, profileKey, definition.start, definition.end]);
      return [{ day, definition, profileKey, templateKey, stops, templateValidation, eligible: roads.eligible }];
    }).sort((a, b) => a.definition.profile.routeKey.localeCompare(b.definition.profile.routeKey) || a.templateKey.localeCompare(b.templateKey));
    if (!days.length) return [];
    const catalogue = await this.catalogue([...new Set(days.flatMap(day => reusableStopIds(day.stops)))], tx);
    const saved: number[] = [];
    for (const { day, definition, profileKey, templateKey, stops, templateValidation, eligible } of days) {
      const routeKey = definition.profile.routeKey;
      // Serialize template versions for the route across quotation transactions.
      await tx.dvi_approved_hotspot_day_plans.upsert({ where: { route_key: routeKey }, update: {},
        create: { route_key: routeKey, stops: [], approved_by: input.actor, approved_at: new Date() } });
      await tx.$queryRaw(Prisma.sql`SELECT route_key FROM dvi_approved_hotspot_day_plans WHERE route_key = ${routeKey} FOR UPDATE`);
      const latest = await tx.dvi_hotspot_day_plan_versions.findFirst({ where: { template_key: templateKey }, orderBy: { version: 'desc' } });
      // A disabled variant, human revision or pending human draft needs administrator review.
      if (latest && (latest.disabled_at || !latest.approved_at ||
          (latest.verification as { source?: string } | null)?.source !== aiApprovalSource)) continue;
      const dependencyHash = this.dependencies(definition, stops, catalogue, true);
      if (latest?.active_key && latest.dependency_hash === dependencyHash && digest(approvedStops(latest.stops)) === digest(stops)) {
        saved.push(latest.id);
        continue;
      }
      await tx.dvi_hotspot_day_plan_versions.updateMany({ where: { active_key: templateKey }, data: { active_key: null } });
      const row = await tx.dvi_hotspot_day_plan_versions.create({ data: {
        route_key: routeKey, profile_key: profileKey, template_key: templateKey,
        version: (latest?.version ?? 0) + 1, active_key: templateKey, definition: templateJson(definition), stops: templateJson(stops),
        source_quote: day.quoteId, source_day: day.day, source_date: day.date, source_draft: input.draft.id,
        created_by: input.actor, approved_at: new Date(), dependency_hash: dependencyHash,
        verification: templateJson({ kind: 'current-data', orderFits: true, dependencyVersion: 2,
          source: aiApprovalSource, applicationId: input.applicationId, draftKind: input.draft.kind,
          quote: day.quoteId, day: day.day, date: day.date, checkedAt: new Date(), dependencyHash,
          validation: templateValidation, eligible: eligible.map(({ id, name }) => ({ id, name })) }),
      } });
      saved.push(row.id);
    }
    return saved;
  }

  async retireRolledBackAi(tx: TemplateDb, applicationId: number) {
    await tx.dvi_hotspot_day_plan_versions.updateMany({ where: { active_key: { not: null }, AND: [
      { verification: { path: '$.source', equals: aiApprovalSource } },
      { verification: { path: '$.applicationId', equals: applicationId } },
    ] }, data: { active_key: null } });
  }

  async cities() {
    const routes = await this.db.$queryRaw<{ from: string; to: string; via: string | null }[]>`
      SELECT DISTINCT route.from_city AS \`from\`, route.to_city AS \`to\`, route.via_city AS via
      FROM dvi_hotspot_day_plan_versions
      CROSS JOIN JSON_TABLE(definition, '$.profile' COLUMNS (
        from_city VARCHAR(500) PATH '$.from.name',
        to_city VARCHAR(500) PATH '$.to.name',
        NESTED PATH '$.vias[*]' COLUMNS (via_city VARCHAR(500) PATH '$.name')
      )) AS route
      WHERE route.from_city <> '' AND route.to_city <> ''
    `;
    const names = (field: 'from' | 'to' | 'via') =>
      [...new Set(routes.map(route => route[field]).filter((name): name is string => Boolean(name?.trim())))]
        .sort((a, b) => a.localeCompare(b, 'en-IN'));
    return { from: names('from'), to: names('to'), via: names('via'), routes };
  }

  async list(query: string, before?: number, filters: { from?: string; to?: string; via?: string; exact?: boolean } = {}) {
    const fromPath = '$.profile.from.id';
    const toPath = '$.profile.to.id';
    const search = query.trim();
    const cityMatches = (city: string, path: string, exact = false) => {
      const literal = city.toLowerCase().replace(/\s+/g, ' ').replace(/[!%_]/g, '!$&');
      const pattern = exact ? literal : `%${literal}%`;
      return Prisma.sql`JSON_SEARCH(definition, 'one', ${pattern}, '!', ${path}) IS NOT NULL`;
    };
    const predicates = [
      ...(search ? [Prisma.sql`(${cityMatches(search, fromPath)} OR ${cityMatches(search, toPath)})`] : []),
      ...([[filters.from, fromPath], [filters.to, toPath], [filters.via, '$.profile.vias[*].id']] as const)
        .flatMap(([value, path]) => value?.trim() ? [cityMatches(value.trim(), path, filters.exact)] : []),
    ];
    // Every revision shares the route profile. Filter it before applying the latest-version cursor.
    const batches = await this.db.$queryRaw<{ template_key: string; latest_id: number | bigint }[]>(Prisma.sql`
      SELECT template_key, MAX(id) AS latest_id
      FROM dvi_hotspot_day_plan_versions
      ${predicates.length ? Prisma.sql`WHERE ${Prisma.join(predicates, ' AND ')}` : Prisma.empty}
      GROUP BY template_key
      ${before ? Prisma.sql`HAVING MAX(id) < ${before}` : Prisma.empty}
      ORDER BY latest_id DESC
      LIMIT 31
    `);
    const page = batches.slice(0, 30);
    const keys = page.map(batch => batch.template_key);
    const rows = await this.db.dvi_hotspot_day_plan_versions.findMany({ where: { template_key: { in: keys },
      OR: [{ id: { in: page.map(batch => Number(batch.latest_id)) } }, { active_key: { not: null } }] }, orderBy: { id: 'desc' } });
    const items = await this.describe(rows);
    return { items: keys.map(key => ({ latest: items.find(item => item.templateKey === key)!,
      approved: items.find(item => item.templateKey === key && item.active) ?? null })),
      next: batches.length > 30 ? Number(page[29].latest_id) : null };
  }

  async history(id: number) {
    const row = await this.get(id);
    const history = await this.db.dvi_hotspot_day_plan_versions.findMany({ where: { template_key: row.template_key }, orderBy: { version: 'desc' } });
    return this.describe(history);
  }

  async fromDraft(quote: string, dayNumber: number, draftId: number, window: TemplateWindow | undefined, actor: number, previewDate?: string) {
    const row = await this.db.dvi_daily_optimization_drafts.findFirst({ where: { id: draftId, quote_id: quote, status: 'complete' } });
    const root = row?.root_id ? await this.db.dvi_daily_optimization_drafts.findUnique({ where: { id: row.root_id } }) : row;
    const saved = root?.road_context as unknown as DraftRoadContext | null;
    if (!row || !root || saved?.day.day !== dayNumber) throw new NotFoundException('Daily draft not found.');
    const validation = (row.result as unknown as { validation: ReturnType<typeof validateDailyDraft> }).validation;
    if (!validation.proposed || !validation.placed.length || !['fits', 'provisional', 'verified'].includes(validation.status)) {
      throw new ConflictException('Choose a feasible daily draft with at least one sightseeing stop.');
    }
    const stops = validation.placed.map(stop => ({ id: stop.id, ...(stop.preference ? { preference: stop.preference } : {}) }));
    const date = previewDate ?? saved.day.date;
    const data = await this.contexts.load(quote, dayNumber, date, reusableStopIds(stops));
    const admitted = new Set(data.day.candidates.map(stop => stop.id));
    if (stops.some(stop => !admitted.has(stop.id))) throw new ConflictException('A saved draft stop is no longer available. Recalculate the current day first.');
    const definition = { profile: data.profile, ...(window ?? { start: data.day.start, end: data.day.deadline }) };
    return this.append({ definition, stops, quote, day: dayNumber, date, draft: draftId }, actor);
  }

  async edit(id: number, stops: ApprovedStop[], actor: number) {
    const row = await this.get(id);
    const latest = await this.db.dvi_hotspot_day_plan_versions.findFirst({ where: { template_key: row.template_key }, orderBy: { version: 'desc' } });
    if (latest?.id !== id) throw new ConflictException('Open the newest version before editing.');
    const ids = reusableStopIds(stops);
    const available = await this.db.dvi_hotspot_place.count({ where: { hotspot_ID: { in: ids }, ...active } });
    if (available !== ids.length) throw new BadRequestException('Choose active catalogue hotspots and substitutes.');
    return this.append({ definition: row.definition as unknown as TemplateDefinition, stops, quote: row.source_quote,
      day: row.source_day, date: row.source_date, draft: row.source_draft }, actor, row.version, row.template_key);
  }

  async check(id: number, reference?: { quote: string; day: number; date: string }) {
    return this.checkRow(await this.get(id), reference);
  }

  async approve(id: number, actor: number) {
    const row = await this.get(id);
    const evidence = await this.checkRow(row);
    if (!evidence.orderFits) throw new ConflictException('The ordered visits must fit a fresh check before approval.');
    return this.db.$transaction(async tx => {
      const latest = await tx.dvi_hotspot_day_plan_versions.findFirst({ where: { template_key: row.template_key }, orderBy: { version: 'desc' } });
      if (latest?.id !== id || latest.disabled_at) throw new ConflictException('Approve the newest available version.');
      if (latest.active_key) throw new ConflictException('Save a new version to approve updated evidence.');
      await tx.dvi_hotspot_day_plan_versions.updateMany({ where: { active_key: row.template_key }, data: { active_key: null } });
      await tx.dvi_hotspot_day_plan_versions.update({ where: { id }, data: {
        active_key: row.template_key, approved_by: actor, approved_at: new Date(),
        verification: templateJson(evidence), dependency_hash: evidence.dependencyHash,
      } });
      return { id, approved: true, validation: evidence };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async disable(id: number) {
    await this.get(id);
    const result = await this.db.dvi_hotspot_day_plan_versions.updateMany({ where: { id, active_key: { not: null } },
      data: { active_key: null, disabled_at: new Date() } });
    if (!result.count) throw new ConflictException('Only a current approval can be disabled.');
    return { id, disabled: true };
  }

  async estimatedCallCost() {
    const samples = await this.db.dvi_daily_optimization_drafts.findMany({ where: { source: 'ai', status: 'complete' },
      select: { usage: true }, orderBy: { id: 'desc' }, take: 30 });
    const costs = samples.map(sample => (sample.usage as { estimatedCostUsd?: unknown } | null)?.estimatedCostUsd)
      .filter((cost): cost is number => typeof cost === 'number' && Number.isFinite(cost) && cost >= 0);
    return costs.length ? Number((costs.reduce((sum, cost) => sum + cost, 0) / costs.length).toFixed(6)) : null;
  }

  private async get(id: number) {
    const row = await this.db.dvi_hotspot_day_plan_versions.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Reusable sightseeing version not found.');
    return row;
  }

  private async append(input: { definition: TemplateDefinition; stops: ApprovedStop[]; quote: string; day: number; date: string;
    draft: number | null }, actor: number, expectedVersion?: number, existingKey?: string) {
    const { definition, stops, quote, day, date, draft } = input;
    const profileKey = reusableProfileKey(definition.profile);
    const templateKey = existingKey ?? digest([profileKey, definition.start, definition.end]);
    if (definition.start >= definition.end || !stops.length) throw new BadRequestException('Choose a valid window and at least one stop.');
    try {
      return await this.db.$transaction(async tx => {
        const latest = await tx.dvi_hotspot_day_plan_versions.findFirst({ where: { template_key: templateKey }, orderBy: { version: 'desc' } });
        if (expectedVersion !== undefined && latest?.version !== expectedVersion) throw new ConflictException('A newer version exists.');
        await tx.dvi_approved_hotspot_day_plans.upsert({ where: { route_key: definition.profile.routeKey }, update: {},
          create: { route_key: definition.profile.routeKey, stops: [], approved_by: actor, approved_at: new Date() } });
        const row = await tx.dvi_hotspot_day_plan_versions.create({ data: { route_key: definition.profile.routeKey,
          profile_key: profileKey, template_key: templateKey, version: (latest?.version ?? 0) + 1,
          definition: templateJson(definition), stops: templateJson(stops), source_quote: quote, source_day: day,
          source_date: date, source_draft: draft, created_by: actor } });
        return { id: row.id, version: row.version };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(error.code)) {
        throw new ConflictException('A concurrent edit saved a newer version. Open it and retry.');
      }
      throw error;
    }
  }

  private async checkRow(row: TemplateVersion, reference?: { quote: string; day: number; date: string }) {
    const definition = row.definition as unknown as TemplateDefinition;
    const stops = approvedStops(row.stops) ?? [];
    const ref = reference ?? { quote: row.source_quote, day: row.source_day, date: row.source_date };
    const { day, profile } = await this.contexts.load(ref.quote, ref.day, ref.date, reusableStopIds(stops));
    if (reusableProfileKey(profile) !== row.profile_key) throw new ConflictException('The reference day does not match this template’s route, weekday or travel settings.');
    const input = reference ? day : { ...day, start: Math.max(day.start, definition.start), deadline: Math.min(day.deadline, definition.end) };
    const [context, catalogue] = await Promise.all([loadDailyRoadContext(input, true), this.catalogue(reusableStopIds(stops))]);
    const order = resolveTemplateOrder(context, stops);
    const optimized = order ? null : adaptTemplate(context, stops);
    const result = order ?? optimized?.validation ?? validateDailyDraft(context, stops.map(stop => ({ id: stop.id, preference: stop.preference ?? null })));
    const dependencyHash = this.dependencies(definition, stops, catalogue, true);
    return { kind: 'current-data' as const, checkedAt: new Date(), orderFits: Boolean(order), quote: ref.quote, day: ref.day, date: ref.date,
      endpoints: day.points.filter(point => point.ref === 'start' || point.ref === 'end'), vias: day.vias,
      validation: result, eligible: context.eligible.map(stop => ({ id: stop.id, name: stop.name })), dependencyHash, dependencyVersion: 2 };
  }

  private async catalogue(ids: number[], db: TemplateDb = this.db) {
    const [venues, timings, verified, intelligence] = await Promise.all([
      db.dvi_hotspot_place.findMany({ where: { hotspot_ID: { in: ids }, ...active }, select: { hotspot_ID: true,
        hotspot_name: true, hotspot_location: true, hotspot_address: true, hotspot_type: true,
        hotspot_latitude: true, hotspot_longitude: true, hotspot_duration: true, hotspot_priority: true, hotspot_rating: true } }),
      db.dvi_hotspot_timing.findMany({ where: { hotspot_ID: { in: ids }, ...active }, orderBy: [{ hotspot_start_time: 'asc' },
        { hotspot_end_time: 'asc' }, { hotspot_timing_ID: 'asc' }] }),
      db.dvi_hotspot_verified_hours.findMany({ where: { hotspot_id: { in: ids }, recheck_at: { gt: new Date() } } }),
      db.dvi_destination_intelligence_versions.findMany({ where: { active_key: { not: null } },
        select: { id: true, destination: true, entries: true, approved_at: true }, orderBy: { destination: 'asc' } }),
    ]);
    return { venues: new Map(venues.map(venue => [venue.hotspot_ID, venue])), timings, intelligence,
      verified: new Map(verified.map(row => [row.hotspot_id, row])) };
  }

  private qualityDependencies(definition: TemplateDefinition, stops: ApprovedStop[], catalogue: Awaited<ReturnType<SightseeingTemplatesService['catalogue']>>) {
    const ids = new Set(reusableStopIds(stops));
    const cities = new Set([cityKey(definition.profile.from.name), cityKey(definition.profile.to.name)]);
    return catalogue.intelligence.filter(row => cities.has(row.destination)).flatMap(row => (row.entries as unknown as IntelligenceEntry[])
      .filter(entry => ids.has(entry.id)).map(entry => [row.destination, entry.id, entry.rank, entry.importance, entry.classification, entry.preference,
        entry.family, entry.pilgrimage, entry.heritage, entry.adventure, entry.cluster, entry.admission, entry.routingHold ?? false,
        entry.evidence.filter(item => item.date ? new Date(item.date).getUTCDay() === definition.profile.weekday : item.weekdays.includes(definition.profile.weekday))
          .map(item => [item.date, item.weekdays, item.windows.map(window => [window.start, window.end, window.lastEntry ?? null])]),
        Boolean(row.approved_at && Date.now() - row.approved_at.getTime() < 30 * 86400_000)]));
  }

  private dependencies(definition: TemplateDefinition, stops: ApprovedStop[], catalogue: Awaited<ReturnType<SightseeingTemplatesService['catalogue']>>,
    includeQuality = false) {
    const weekday = definition.profile.weekday;
    const legacy = reusableStopIds(stops).map(id => {
      const venue = catalogue.venues.get(id);
      if (!venue) return [id, null];
      const current = catalogue.verified.get(id);
      const venueKey = hotspotVenueKey({ name: venue.hotspot_name ?? '', location: venue.hotspot_location ?? '', address: venue.hotspot_address ?? '' });
      const rules = current?.venue_key === venueKey ? validatedHoursRules(id, current.rules).filter(rule => rule.date
        ? new Date(rule.date).getUTCDay() === weekday : rule.weekdays.includes(weekday)) : [];
      const master = tripAdvisorMasterHours(catalogue.timings.filter(row => row.hotspot_ID === id), (weekday + 6) % 7).today;
      return [id, venueKey, tripPoint(venue.hotspot_latitude, venue.hotspot_longitude), venue.hotspot_duration,
        venue.hotspot_type, admissionUnconfirmed({ id, name: venue.hotspot_name ?? '', hours: 'master' } as SavedDay['candidates'][number]), master, rules];
    });
    return digest(includeQuality ? [legacy, reusableStopIds(stops).map(id => {
      const venue = catalogue.venues.get(id);
      return [id, venue?.hotspot_priority, venue?.hotspot_rating];
    }), this.qualityDependencies(definition, stops, catalogue)] : legacy);
  }

  private async describe(rows: TemplateVersion[]) {
    if (!rows.length) return [];
    const stopIds = [...new Set(rows.flatMap(row => reusableStopIds(approvedStops(row.stops) ?? [])))];
    const [catalogue, uses] = await Promise.all([this.catalogue(stopIds), this.db.dvi_hotspot_day_plan_uses.groupBy({
      by: ['version_id'], where: { version_id: { in: rows.map(row => row.id) } }, _count: { _all: true },
      _sum: { cache_hits: true, avoided_cost_usd: true },
    })]);
    const labels = (id: number) => catalogue.venues.get(id)?.hotspot_name ?? `Hotspot ${id}`;
    return rows.map(row => {
      const definition = row.definition as unknown as TemplateDefinition;
      const stops = approvedStops(row.stops) ?? [];
      const quality = (row.verification as { dependencyVersion?: number } | null)?.dependencyVersion === 2;
      const review = row.active_key && (this.dependencies(definition, stops, catalogue, quality) !== row.dependency_hash ||
        (!quality && this.qualityDependencies(definition, stops, catalogue).length > 0));
      const usage = uses.find(item => item.version_id === row.id);
      return { id: row.id, templateKey: row.template_key, definition, version: row.version, active: Boolean(row.active_key),
        status: review ? 'needs-review' : row.active_key ? 'approved' : row.disabled_at ? 'disabled' : row.approved_at ? 'superseded' : 'draft',
        approvedAt: row.approved_at, approvedBy: row.approved_by, createdAt: row.created_at, createdBy: row.created_by,
        reference: { quote: row.source_quote, day: row.source_day, date: row.source_date, draft: row.source_draft },
        stops: stops.map(stop => ({ ...stop, name: labels(stop.id), alternateName: stop.alternateId ? labels(stop.alternateId) : null })),
        verification: row.verification, reuseCount: usage?._count._all ?? 0, cacheHits: usage?._sum.cache_hits ?? 0,
        aiCallsAvoided: usage?._count._all ?? 0, estimatedSavingsUsd: usage?._sum.avoided_cost_usd?.toNumber() ?? null };
    });
  }
}
