import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { DailyOptimizationContextService } from './daily-optimization-context';
import { loadDailyRoadContext } from './daily-optimization-scheduler';
import type { DraftRoadContext } from './daily-optimization.types';
import { destinationJson } from './destination-intelligence.service';
import { approvalHash, staySmartAddEnabled } from './itinerary-approval-state';
import { venueKey } from './smart-add-remaining';
import type { Scope } from './smart-add.service';
import { arrangementsEnabled, type Batch } from './smart-arrangement';
import { earlierAllowed, policyHash, routingHash, stayIndexes, type prepareStay } from './smart-stay';
import { searchStay, type StayResult, type StayTarget } from './smart-stay-search';
import { tripDay } from './whole-trip-policy';

export type StayRequest = {
  sessionId: number; requestVersion: number; mode: 'stay' | 'day'; requestedIds: number[];
  allowMoves: boolean; release: number[]; earlier: boolean;
};
export type Consent = { optionId: string; included: number[]; moves: { rowId: number; to: number }[] };
type Prepared = Awaited<ReturnType<typeof prepareStay>>;
export type StayProof = {
  consent: Consent; sessionId: number; request: StayRequest; preferred: number[];
  omitted: { id: number; name: string; reason: string; reasonCode?:string }[];
};
const stale = () => new ConflictException('The stay or selection changed. Compare the options again.');
const round = (value: number) => Math.round(value * 100) / 100;
const optionName = (run: number, index: number) => run + '-' + index;
const cutoff = () => new Date(Date.now() - 15 * 60000);

export function parseStayRequest(body: StayRequest) {
  const id = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647;
  const ids = (list: number[], cap: number) => Array.isArray(list) && list.length <= cap &&
    list.every(id) && list.length === new Set(list).size;
  if (!body || !id(body.sessionId) || !id(body.requestVersion) || !ids(body.requestedIds, 5) ||
    !body.requestedIds.length || !ids(body.release, 14) || typeof body.allowMoves !== 'boolean' ||
    typeof body.earlier !== 'boolean' || !['stay','day'].includes(body.mode) ||
    Object.keys(body).some(k => !['sessionId','requestVersion','mode','requestedIds','allowMoves','release','earlier'].includes(k))) {
    throw new BadRequestException('Choose one to five distinct visits and valid replacement permissions.');
  }
  return body;
}

// Explain precisely the next larger combination the user could choose.
// Never infer that a stop failed when a different subset was approved.
export function omissionReason(included: number[], id: number, name: string, results: StayResult[]) {
  const larger = results.filter(r => r.included.length === included.length + 1 &&
    r.included.includes(id) && included.every(key => r.included.includes(key)));
  const alternative = larger.find(r => r.status === 'provisional');
  if (alternative) {
    const day = alternative.batch?.parts.find(p => p.added.some(entrance => venueKey(entrance) === id))?.context.day.day;
    const diff = [alternative.moves.length && alternative.moves.length + ' moved',
      alternative.removedRowIds.length && alternative.removedRowIds.length + ' removed'].filter(Boolean);
    return 'Also fits in a larger option' + (day ? ' on Day ' + day : '') +
      (diff.length ? ' (' + diff.join(', ') + ')' : '') + '. This option keeps the smaller selection.';
  }
  if (larger.some(r => r.status === 'conditional')) return 'Adding this visit requires an earlier pickup and a new review.';
  const test = larger[0];
  if (!test || test.limited || test.status === 'limited') return 'The wider combination was not fully checked. Check this stop separately.';
  const issue = test.reasons.find(reason => reason.includes(' · ' + name + ' — '));
  if (issue) return issue + (test.status === 'unavailable' ? ' Some routes could not be verified.' : '');
  if (test.status === 'unavailable') return 'The larger combination has unverified road legs.';
  const alone = results.find(r => r.included.length === 1 && r.included.includes(id));
  if (alone?.status === 'provisional') return 'Fits separately. No tested order also kept this group within hours, driving limits and the arrival margin.';
  return test.reasons[0] ?? 'No verified order was found for this group plus the extra visit.';
}

export const stayReasonCode = (result: StayResult) => ({
  provisional:'TRIAL', conditional:'EARLIER_START', limited:'SEARCH_LIMIT',
  unavailable:'ROAD_UNAVAILABLE', 'no-fit':'NO_FIT',
} as const)[result.status];

function omissions(result: Pick<StayResult, 'missing' | 'included'>, stay: Prepared, evidence: StayResult[]) {
  return result.missing.map(id => {
    const name = stay.all.find(v => v.id === id)!.name;
    const larger = evidence.find(e => e.included.length === result.included.length + 1 &&
      e.included.includes(id) && result.included.every(key => e.included.includes(key)));
    const reasonCode = !larger || (larger.limited && !larger.batch) ? 'SEARCH_LIMIT' :
      larger.status === 'provisional' ? 'LARGER_OPTION' : stayReasonCode(larger);
    return { id, name, reasonCode, reason: omissionReason(result.included, id, name, evidence) };
  });
}

function summarize(result: StayResult, stay: Prepared, optionId: string, evidence: StayResult[] = []) {
  const parts = result.batch?.parts ?? [];
  const { beforeDays } = stay.response;
  const existing = beforeDays.flatMap(d => d.controls.map(c => ({ day: d.day, ...c })));
  const moves = result.moves.map(m => {
    const c = existing.find(v => v.rowId === m.rowId)!;
    return { id: m.id, name: c.name, rowId: c.rowId, from: c.day,
      to: beforeDays.find(d => d.routeId === m.toRouteId)!.day };
  });
  const removed = existing.filter(c => result.removedRowIds.includes(c.rowId))
    .map(({ day, id, rowId, name }) => ({ day, id, rowId, name }));
  const days = parts.map(p => {
    const original = beforeDays.find(d => d.routeId === p.context.day.routeId)!;
    const savedWaits = original.timeline.filter(t => t.kind === 'Break' && t.name === 'Waiting');
    const savedWaitingMinutes = original.timeline.length && savedWaits.every(t => t.end >= t.start)
      ? savedWaits.reduce((sum,t) => sum + t.end - t.start, 0) : null;
    return { day: p.context.day.day, arrival: p.validation.proposed!.arrival,
      spare: p.validation.policy.target - p.validation.proposed!.arrival, start: p.context.day.start,
      originalStart: original.start, earlierMinutes: original.start - p.context.day.start,
      waitingMinutes: p.validation.proposed!.waitingMinutes, savedWaitingMinutes };
  });
  const totals = (field: 'km' | 'minutes') => {
    if (!parts.length) return { total: null, delta: null };
    let total = 0, delta = 0;
    for (const {day} of stay.days) {
      const part = parts.find(p => p.context.day.routeId === day.routeId);
      const saved = field === 'km' ? day.saved.recordedKm : day.saved.recordedDriveMinutes;
      if (saved == null && !part) return { total: null, delta: null };
      const next = part?.validation.proposed?.road?.[field] ?? saved;
      if (next == null || saved == null) return { total: null, delta: null };
      total += next;
      delta += next - saved;
    }
    return { total: round(total), delta: round(delta) };
  };
  const km = totals('km'), time = totals('minutes');
  const reasons = [...result.reasons];
  const omitted = omissions(result, stay, evidence);
  return { optionId, included: result.included, missing: result.missing, moves, removed, days, reasons,
    retained: existing.length - removed.length, km: km.total, minutes: time.total,
    deltaKm: km.delta, deltaMinutes: time.delta, status: result.status === 'provisional' ? 'trial' : result.status,
    limited:result.limited, reasonCode:stayReasonCode(result), variant:result.variant, omitted };
}

// Store one copy of each directed road table for the entire comparison. A review
// selects an immutable allocation instead of running a second search for a winner.
function pack(results: StayResult[], targets: StayTarget[], preferred: number[], stay: Prepared) {
  const trials = results.map(r => r.status !== 'provisional' || !r.batch || r.starts.length ? null : {
    included: r.included, missing: r.missing, release: r.batch.release, moves: r.moves,
    omitted: omissions(r,stay,results),
    parts: r.batch.parts.map(({context, ...rest}) => ({...rest, route: context.day.routeId})),
  });
  return { preferred, contexts: targets.map(t => t.context), trials };
}

export async function compareStay(db: Prisma.TransactionClient, contexts: DailyOptimizationContextService,
  scope: Scope, quote: string, stay: Prepared, request: StayRequest) {
  if (!staySmartAddEnabled() || !arrangementsEnabled()) throw new NotFoundException();
  const { snapshot, policy, trip, response } = stay;
  const controls = response.beforeDays.flatMap(d => d.controls.filter(c => !c.locked && c.auto));
  const wanted = snapshot.candidates.filter(c => request.requestedIds.includes(c.id));
  if (wanted.length !== request.requestedIds.length || request.release.some(id => !controls.some(c => c.rowId === id))) {
    throw new BadRequestException('Choose available venues and unlocked automatic visits in this stay.');
  }
  const movable = request.allowMoves ? controls.map(c => c.id) : [];
  const preferred = [...new Set([...wanted.flatMap(v => v.routes.map(r => r.entranceId)), ...movable])];
  const targets: StayTarget[] = [];
  const configured = Number(process.env.SMART_STAY_SEARCH_MS);
  const until = Date.now() + (Number.isFinite(configured) && configured > 0 ? Math.min(configured,20000) : 20000);
  for (const d of response.beforeDays) {
    if (d.protectedBy.length) continue;
    const allowed = wanted.flatMap(v => v.routes.filter(r => r.routeId === d.routeId).map(r => r.entranceId));
    if (!allowed.length && !movable.length) continue;
    const {ids:corridor,graph} = snapshot.corridors.find(c => c.route === d.routeId)!;
    const input = await contexts.load(quote,d.day,undefined,preferred,undefined,undefined,true,trip,preferred,undefined,corridor);
    if (input.planId !== scope.planId || input.day.routeId !== d.routeId || input.day.date !== d.date) throw stale();
    const day = tripDay(input.day,policy.rules);
    const context = await loadDailyRoadContext(day,false,{smartAdd:true,explainAll:true,stayGraph:graph ?? 'auto',deadlineMs:until});
    targets.push({ context, allowed: [...allowed,...movable.filter(id => !d.controls.some(c => c.id === id))],
      canStartEarlier: earlierAllowed(day) });
    if (Date.now() >= until) break;
  }
  const { results, checks, assignments, limited } = searchStay(targets,policy,request.requestedIds,{
    allowProposedMoves: request.allowMoves, allowedReleaseRowIds: request.release.filter(id =>
      targets.some(t => controls.some(c => c.rowId === id && c.route === t.context.day.routeId))),
    allowAutoReplacement: !!request.release.length, exploreEarlierStart: request.earlier, deadlineMs: until });
  const data = pack(results, targets, preferred, stay);
  const run = await db.dvi_destination_planning_runs.create({data:{kind:'stay-options',scope:quote,actor_id:scope.actor,
    context_hash:approvalHash([scope.planId,scope.routeId,snapshot,request]),request:destinationJson(request),
    snapshot:destinationJson(data)},select:{id:true}});
  // Keep the immutable index on each option, even when the first usable result
  // is a small subset. Otherwise the collapsed list can hide every valid route.
  const options = results.map((r,i) => summarize(r,stay,optionName(run.id,i),results));
  const rank = (status: string) => status === 'trial' ? 0 : status === 'conditional' ? 1 : 2;
  options.sort((a,b) => rank(a.status) - rank(b.status) || b.included.length - a.included.length ||
    Number(!!a.variant) - Number(!!b.variant) || a.removed.length - b.removed.length || a.moves.length - b.moves.length ||
    (a.minutes ?? Infinity) - (b.minutes ?? Infinity));
  return { requestVersion: request.requestVersion, requestedIds: request.requestedIds, limited, checks, assignments, options };
}

export async function readOption(db: Prisma.TransactionClient, scope: Scope, quote: string, optionId: string,
  sessionId: number, requestVersion: number) {
  if (!staySmartAddEnabled() || !arrangementsEnabled()) throw new NotFoundException();
  const [runId,index] = optionId.split('-').map(Number);
  if (!Number.isSafeInteger(runId) || runId < 1 || runId > 2147483647 || !Number.isSafeInteger(index) ||
    index < 0 || optionName(runId,index) !== optionId) throw new BadRequestException('Invalid option.');
  const run = await db.dvi_destination_planning_runs.findFirst({where:{id:runId,actor_id:scope.actor,scope:quote,
    kind:'stay-options',created_at:{gt:cutoff()}}});
  const request = run?.request as unknown as StayRequest;
  const data = run?.snapshot as unknown as ReturnType<typeof pack>;
  const trial = data?.trials[index];
  if (!run || !trial || request.sessionId !== sessionId || request.requestVersion !== requestVersion) throw stale();
  return { request, materialize(stay: Prepared) {
    if (run.context_hash !== approvalHash([scope.planId,scope.routeId,stay.snapshot,request])) throw stale();
    const parts = trial.parts.map(({route,...p}) => {
      const context = data.contexts.find(c => c.day.routeId === route);
      if (!context) throw stale();
      return {...p,context};
    });
    const batch: Batch = {parts,release:trial.release};
    const summary = summarize({...trial,status:'provisional',batch,limited:false,reasons:[],starts:[],
      removedRowIds:trial.release},stay,optionId);
    const consent = { optionId, included: trial.included, moves: summary.moves.map(({rowId,to}) => ({rowId,to})) };
    const proof: StayProof = { consent, sessionId, request, omitted: trial.omitted ?? summary.omitted, preferred: data.preferred };
    const anchor = stay.days.find(d => d.day.routeId === scope.routeId)!.day;
    const context: DraftRoadContext = {day:anchor,roads:null,eligible:[],ineligible:[]};
    const selected = parts.flatMap(p => p.added);
    if (!selected.length || new Set(selected.map(venueKey)).size !== selected.length) throw stale();
    return {batch,proof,context,selected};
  }};
}

// V1 validates every transferred visit as an addition on its receiving day.
// V2 also requires a one-to-one link to the original authorized source row.
export function assertStayAllocation(snapshot: Prepared['snapshot'], proof: StayProof, batch: Batch) {
  const { request, consent } = proof;
  const routes = snapshot.routes.filter(d => !d.protectedBy.length);
  const controls = routes.flatMap(d => d.controls);
  const newIds: number[] = [], removed: number[] = [];
  const moves: Consent['moves'] = [];
  for (const p of batch.parts) {
    const d = p.context.day;
    if (!routes.some(r => r.routeId === d.routeId && r.date === d.date)) throw stale();
    for (const id of p.added) {
      if (controls.some(c => c.id === id)) continue;
      const key = venueKey(id);
      if (!request.requestedIds.includes(key) || !snapshot.candidates.some(c => c.id === key &&
        c.routes.some(r => r.routeId === d.routeId && r.entranceId === id))) throw stale();
      newIds.push(key);
    }
    for (const rowId of p.rowIds) {
      const c = controls.find(item => item.rowId === rowId && item.route === d.routeId);
      if (!c || c.locked || !c.auto) throw stale();
      const to = batch.parts.find(part => part.added.includes(c.id));
      if (to) {
        if (!request.allowMoves || to === p) throw stale();
        moves.push({rowId,to:to.context.day.day});
      } else {
        if (!request.release.includes(rowId)) throw stale();
        removed.push(rowId);
      }
    }
  }
  const sorted = (ids: number[]) => [...ids].sort((a,b) => a-b).join();
  if (!newIds.length || sorted(newIds) !== sorted(consent.included) || sorted(removed) !== sorted(batch.release) ||
    moves.length !== consent.moves.length || moves.some(m => !consent.moves.some(c => c.rowId === m.rowId && c.to === m.to))) throw stale();
}

export async function recheckStay(db: Prisma.TransactionClient, quote: string, actor: number, trip: Prepared['trip'],
  routeId: number, baseline: string, proof: StayProof, batch: Batch, policy: Prepared['policy']) {
  if (!staySmartAddEnabled() || !arrangementsEnabled()) throw stale();
  const session = await db.dvi_destination_planning_runs.findFirst({ where: { id:proof.sessionId, scope:quote,
    actor_id:actor, kind:'smart-stay-v2', created_at:{ gt:cutoff() } } });
  const snapshot = session?.snapshot as unknown as Prepared['snapshot'];
  if (!snapshot || snapshot.planId !== trip.planId || snapshot.routeId !== routeId || snapshot.baseline !== baseline ||
    snapshot.mode !== proof.request.mode || snapshot.policy !== policyHash(policy) || snapshot.routingConfig !== routingHash() ||
    session!.context_hash !== approvalHash([actor,quote,snapshot])) throw stale();
  const indexes = stayIndexes(trip.context.travelDays,trip.endpointSources.findIndex(r => r.routeId === routeId),snapshot.mode);
  if (indexes.length !== snapshot.routes.length || indexes.some((i,k) => trip.endpointSources[i].routeId !== snapshot.routes[k].routeId ||
    trip.context.travelDays[i].date !== snapshot.routes[k].date)) throw stale();
  assertStayAllocation(snapshot,proof,batch);
  return snapshot;
}
