import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proposedSmartAddRoadShapes, stayRoadGraphs } from '../src/modules/itineraries/services/trip-advisor-road';
import { dailyRoadEligibility, loadDailyRoadContext } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { assertBatch, type Policy } from '../src/modules/itineraries/services/smart-arrangement';
import { compareStay, omissionReason, readOption, stayReasonCode } from '../src/modules/itineraries/services/smart-stay-options';
import { recommendStay, individualStayFit, searchStay, type StayTarget } from '../src/modules/itineraries/services/smart-stay-search';

function date(number: number, visits: number[] = [], deadline = 1200, length = 45) {
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const points = ['start', ...ids.map(id => 'h' + id), 'end'].map((ref, i) =>
    ({ ref, name: ref, point: { lat: 10 + i / 100, lon: 77.1 } }));
  const savedDate = '2099-01-0' + number;
  const day: SavedDay = { quoteId: 'QA', routeId: 50 + number, day: number, savedDate, date: savedDate,
    route: { from: 'Munnar', to: 'Munnar' }, start: 540, deadline, arrival: null, departureKind: null, departure: null,
    lunch: deadline > 825, vehicle: 'active', sightseeingAllowed: true, points, vias: [], fixed: [], blockers: [], warnings: [], approved: [],
    candidates: ids.map(id => ({ id, name: 'Temple ' + id, membership: ['source'],
      type: 'temple', priority: 1, rating: 4, duration: length, windows: [{ start: 300, end: 1200 }],
      weeklyClosures: [], hours: 'official', sources: [], preference: null })),
    saved: { stops: visits.map((id, i) => ({ ref: 'h' + id, name: 'Temple ' + id, kind: 'visit', start: 560 + i * 60, end: 605 + i * 60 })),
      arrival: 700, scheduledDriveMinutes: 60, recordedDriveMinutes: 60, recordedKm: 10, discrepancies: [] } };
  const roads = { refs: points.map(p => p.ref), matrix: points.map((_, i) =>
    points.map((__, j): [number, number] => i === j ? [0, 0] : [8, 3])) };
  const target = (allowed: number[] = ids): StayTarget =>
    ({ context: dailyRoadEligibility(day, roads, undefined, false, true, true), allowed, canStartEarlier: false });
  return { day, roads, target };
}

function controls(ids: number[] = []) {
  return { controls: ids.map(id => ({ id, rowId: id + 200, route: 52, locked: false, auto: true, source: 'whole-trip' })),
    excluded: new Set<number>(), rules: { maxKm: 450 } } as Policy;
}

test('all seven or 31 combinations, stable order, no unrelated additions, no mutation', () => {
  const target = date(2, [1, 2]).target();
  const before = JSON.stringify(target);
  for (const selected of [[3, 4, 5], [3, 4, 5, 6, 7]]) {
    const search = searchStay([target], controls([1, 2]), selected);
    assert.equal(search.results.length, (1 << selected.length) - 1);
    assert.equal(search.limited, false);
    assert.deepEqual(search.results[0].included, selected);
    assert.ok(search.results.some(row => row.included.join() === '4,5'));
    for (const { batch, status, included, missing } of search.results) {
      assert.equal(status, 'provisional');
      assert.deepEqual(batch!.parts[0].added, included);
      assert.deepEqual(batch!.release, []);
      assert.deepEqual(missing, selected.filter(id => !included.includes(id)));
    }
    assert.deepEqual(searchStay([target], controls([1, 2]), [...selected].reverse()), search);
  }
  assert.equal(JSON.stringify(target), before);
});

test('request limits mark incomplete results rather than rejecting them as infeasible', () => {
  const data = [date(2).target(), date(3).target()];
  for (const limit of [{ maxChecks: 1 }, { maxAssignments: 1 }, { deadlineMs: 0 }]) {
    const trial = searchStay(data, controls(), [1, 2, 3, 4, 5], limit);
    assert.equal(trial.results.length, 31);
    assert.ok(trial.limited && trial.results.some(row => row.status === 'limited'));
    assert.ok(trial.checks <= (limit.maxChecks ?? 420) && trial.assignments <= (limit.maxAssignments ?? 256));
    assert.ok(!trial.results.some(row => row.status === 'no-fit'));
  }
});

test('meeting example keeps six scheduled visits, including #12, with the longer detour to #7 within its short window', () => {
  const original = [1, 12, 11, 6, 4, 9];
  const { day, roads, target } = date(2, original, 1320, 30);
  day.start = 480;
  for (const [id, from, to] of [[1, 8, 17], [4, 14, 17], [6, 13, 19], [9, 14, 22], [11, 8, 17],
    [12, 9, 11], [7, 10, 12], [10, 16, 19], [5, 8, 22]]) {
    day.candidates[id - 1].windows = [{ start: from * 60, end: to * 60 }];
  }
  for (const row of roads.matrix) row[7] = [15, 10];
  const best = searchStay([target()], controls(original), [7, 10, 5]).results[0];
  assert.equal(best.status, 'provisional');
  const schedule = best.batch!.parts[0].validation.proposed!;
  assert.deepEqual(schedule.stops.flatMap(s => s.id ?? []).sort((a,b) => a-b), [1,4,5,6,7,9,10,11,12]);
  for (const stop of schedule.stops) {
    if (stop.id == null) continue;
    const [window] = day.candidates[stop.id - 1].windows;
    assert.ok(stop.start >= window.start && stop.end <= window.end);
  }
  assert.equal(schedule.stops.find(s => s.id === 7)!.km, 10);
});

test('a required split uses exact day-specific entrances and retains other scheduled visits', () => {
  const a = date(2, [1]), b = date(3, [2]);
  b.day.candidates[2].hours = 'closed';
  a.day.candidates[3].windows = [{ start: 540, end: 560 }, { start: 960, end: 1040, lastEntry: 900 }];
  const result = searchStay([b.target(), a.target()], controls([1]), [3, 4]).results[0];
  assert.deepEqual(result.batch!.parts.map(p => [p.context.day.routeId, p.added]), [[52, [3]], [53, [4]]]);
  assert.deepEqual(result.batch!.parts.map(p => p.removed), [[], []]);
});

test('requesting a venue by its canonical ID preserves the authorized entrance and rejects duplicate or occupied aliases', t => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, DVI_SIGHTSEEING_VENUE_ALIASES: '3:7' };
  const day = date(2).target([7]);
  assert.deepEqual(searchStay([day], controls(), [3]).results[0].batch!.parts[0].added, [7]);
  for (const input of [[], [3, 7], [1, 2, 3, 4, 5, 6]]) assert.throws(() => searchStay([day], controls(), input));
  assert.throws(() => searchStay([day], controls([7]), [3]));
  const policy = controls();
  policy.excluded.add(3);
  assert.throws(() => searchStay([day], policy, [3]));
});

test('moves require separate enablement, exact row pairing and a verified destination, without implicit removal', () => {
  const data = [date(2, [1, 2], 720).target([3]), date(3).target([2])];
  const policy = controls([1, 2]);
  policy.controls[0].locked = true;
  assert.equal(searchStay(data, policy, [3]).results[0].status, 'no-fit');
  const row = searchStay(data, policy, [3], { allowProposedMoves: true }).results[0];
  assert.deepEqual(row.moves, [{ id: 2, rowId: 202, fromRouteId: 52, toRouteId: 53 }]);
  assert.deepEqual(row.included, [3]);
  assert.deepEqual(row.removedRowIds, []);
  assert.deepEqual(row.batch!.parts.map(p => [p.added, p.removed, p.rowIds]), [[[3], [2], [202]], [[2], [], []]]);
  const rows = [1, 2].map(id => ({ item_type: 4, hotspot_ID: id, itinerary_route_ID: 52, status: 1, deleted: 0 })) as unknown as Parameters<typeof assertBatch>[3];
  assertBatch(row.batch!, [2, 3], policy, rows);
  policy.controls[1].source = 'unknown';
  assert.equal(searchStay(data, policy, [3], { allowProposedMoves: true }).results[0].status, 'no-fit');
  assert.throws(() => searchStay(data, policy, [3], { allowAutoReplacement: true, allowedReleaseRowIds: [202] }));
});

test('replacements are minimal per subset and respect individual opt-ins and locks', () => {
  const original = date(2, [1, 2, 3], 780).target();
  const policy = controls([1, 2, 3]);
  const run = (ids: number[]) => searchStay([original], policy, [4, 5, 6],
    { allowAutoReplacement: true, allowedReleaseRowIds: ids });
  const trial = run([201, 202, 203]);
  for (const row of trial.results) {
    assert.equal(row.status, 'provisional');
    assert.equal(row.removedRowIds.length, row.included.length);
    assert.deepEqual(row.moves, []);
  }
  const smaller = run([202]);
  assert.equal(smaller.results[0].status, 'no-fit');
  assert.deepEqual(smaller.results.at(-1)!.removedRowIds, [202]);
  policy.controls[0].locked = true;
  assert.throws(() => run([201]));
  assert.throws(() => run([999]));
});

test('earlier start rechecks the whole request and never changes the saved pickup or bypasses the floor', () => {
  const a = date(2, [], 780);
  a.day.start = 480;
  a.day.candidates[0].windows = [{ start: 300, end: 370 }];
  const target = { ...a.target(), canStartEarlier: true };
  assert.ok(!target.context.eligible.some(c => c.id === 1));
  const run = () => searchStay([target], controls(), [1, 2, 3], { exploreEarlierStart: true });
  const trial = run();
  assert.equal(trial.results[0].status, 'conditional');
  assert.deepEqual(trial.results[0].starts, [{ routeId: 52, from: 480, to: 300 }]);
  assert.deepEqual(trial.results[0].batch!.parts[0].added, [1, 2, 3]);
  assert.equal(a.day.start, 480);
  assert.equal(trial.results.filter(row => row.status === 'conditional').length, 1);
  assert.ok(!searchStay([target], controls(), [2, 3], { exploreEarlierStart: true }).results.some(r => r.starts.length));
  const closed = date(3);
  closed.day.candidates[2].hours = 'closed';
  const failed = searchStay([{ ...target, allowed: [1] }, closed.target([2, 3])], controls(), [1, 2, 3], { exploreEarlierStart: true });
  assert.ok(!failed.results.some(row => row.starts.length));
  assert.equal(searchStay([{ ...target, earliestStart: 330 }], controls(), [1], { exploreEarlierStart: true }).results[0].status, 'no-fit');
  target.canStartEarlier = false;
  assert.equal(run().results[0].status, 'no-fit');
  target.canStartEarlier = true;
  a.day.day = 1;
  assert.equal(run().results[0].status, 'no-fit');
});

test('earlier start combined with a move or release stays conditional', t => {
  const prev = process.env;
  t.after(() => { process.env = prev; });
  process.env = { ...prev, SMART_STAY_EARLIEST_START_MINUTES:'300' };
  const first = date(2,[1,2],720), later = date(3);
  first.day.candidates[2].windows = [{start:300,end:400}];
  for (const visit of first.day.candidates.slice(0,2)) visit.windows = [{start:600,end:675}];
  const days = [{...first.target([3]),canStartEarlier:true}, later.target([2])];
  const policy = controls([1,2]);
  policy.controls[0].locked = true;
  const search = (move:boolean) => searchStay(days,policy,[3],{allowProposedMoves:move,exploreEarlierStart:true,
    allowAutoReplacement:!move,allowedReleaseRowIds:move?[]:[202]}).results[0];
  const moved = search(true);
  assert.equal(moved.status,'conditional');
  assert.equal(stayReasonCode(moved),'EARLIER_START');
  assert.deepEqual(moved.moves.map(m=>m.rowId),[202]);
  assert.deepEqual(moved.removedRowIds,[]);
  assert.equal(moved.starts[0].from,540);
  const replaced = search(false);
  assert.equal(replaced.status,'conditional');
  assert.deepEqual(replaced.removedRowIds,[202]);
  process.env.SMART_STAY_EARLIEST_START_MINUTES='420';
  assert.equal(stayReasonCode(search(true)),'NO_FIT');
  assert.equal(first.day.start,540);
});

test('shorter drive and earlier arrival offer distinct options for the same request', () => {
  const a = date(2), b = date(3);
  a.day.candidates[0].windows = [{start:960,end:1200}];
  b.roads.matrix[0][1] = [12,6];
  const options = searchStay([a.target(),b.target()],controls(),[1]).results;
  assert.equal(options.length,2);
  assert.equal(options[1].variant,'earlier-arrival');
  assert.deepEqual(options.map(o=>o.batch!.parts[0].context.day.day),[2,3]);
  assert.ok(options.every(o=>o.status==='provisional' && o.included.join()==='1'));
  assert.equal(searchStay([date(2).target(),b.target()],controls(),[1]).results.length,1);
});

test('long connected stays retain late eligibility within the same solve budget', () => {
  const days = Array.from({length:16},(_,i)=>date(i+2).target(i===15?[3]:[]));
  const result = searchStay(days,controls(),[3]);
  assert.equal(result.results[0].batch!.parts[0].context.day.day,17);
  assert.ok(result.checks<=420 && result.assignments<=256);
});

test('alternative IDs reopen distinct frozen routes without recomputing the winner', async t => {
  const env = process.env;
  t.after(()=>{process.env=env;});
  process.env = {...env, NODE_ENV:'production', BASE_URL:'https://staging.dvi.travel',
    ITINERARY_SMART_ADD_ENABLED:'true', ITINERARY_SMART_STAY_V2_ENABLED:'true', ITINERARY_SMART_SWAPS_ENABLED:'true',
    ROUTE_OPT_OSRM_TABLE_URL:'https://variant.invalid/table/v1/driving'};
  const a = date(2), b = date(3);
  a.day.candidates[0].windows = [{start:960,end:1200}];
  b.day.points[1].point = {lat:11,lon:78};
  const days = [a.day,b.day];
  const routes = days.map(day=>({routeId:day.routeId,entranceId:1}));
  let record:unknown;
  const db = {dvi_destination_planning_runs:{
    create:async ({data}:{data:unknown}) => {record=data;return {id:90};},
    findFirst:async () => record,
  }} as unknown as Parameters<typeof compareStay>[0];
  const contexts = {load:async (_:string,i:number)=>({planId:1,day:days[i-2]})} as unknown as Parameters<typeof compareStay>[1];
  const scope = {planId:1,routeId:52,actor:2,costs:false};
  const stay = {snapshot:{corridors:days.map(d=>({route:d.routeId,ids:[]})),candidates:[{id:1,routes}]},
    days:days.map(day=>({day})),policy:{...controls(),rules:{entries:new Map(),places:new Map(),maxKm:450}},
    response:{beforeDays:days.map(d=>({...d,controls:[],protectedBy:[],timeline:[]}))}} as unknown as Parameters<typeof compareStay>[4];
  t.mock.method(globalThis,'fetch', async (url:string)=>{
    const {matrix} = url.includes('78.000000,11.000000') ? b.roads : a.roads;
    return {ok:true,json:async()=>({code:'Ok',durations:matrix.map(r=>r.map(([m])=>m*60)),distances:matrix.map(r=>r.map(([,km])=>km*1000))})};
  });
  b.roads.matrix[0][1] = [12,6];
  const result = await compareStay(db,contexts,scope,'QA',stay,
    {sessionId:99,requestVersion:4,requestedIds:[1],mode:'stay',release:[],allowMoves:false,earlier:false});
  assert.equal(result.options.length,2);
  assert.equal(new Set(result.options.map(o=>o.optionId)).size,2);
  for (const option of result.options) {
    const cached = await readOption(db,scope,'QA',option.optionId,99,4);
    const {batch,proof} = cached.materialize(stay);
    assert.equal(batch.parts[0].context.day.day,option.days[0].day);
    assert.equal(proof.consent.optionId,option.optionId);
    assert.equal(option.reasonCode,'TRIAL');
    assert.equal(option.limited,false);
  }
});

test('V2 measures repeated points once, preserves distinct refs and pins the responding graph', async t => {
  const prev = process.env;
  t.after(()=>{process.env=prev;});
  process.env = {...prev,ROUTE_OPT_OSRM_TABLE_URL:'https://first.invalid/table/v1/driving',
    OSRM_BASE_URL:'https://second.invalid/route/v1/driving'};
  delete process.env.ROUTE_OPT_OSRM_ROUTE_URL;
  const f = date(3);
  f.day.points[2].point=f.day.points[1].point;
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch', async (url:string)=>{
    calls.push(url);
    if (!url.startsWith('https://second.invalid/table/')) return {ok:false};
    const n = url.split('?')[0].split(';').length;
    const values = Array.from({length:n},(_,i)=>Array.from({length:n},(_,j)=>i===j?0:300));
    return {ok:true,json:async()=>({code:'Ok',durations:values,distances:values})};
  });
  const context = await loadDailyRoadContext(f.day,true,{smartAdd:true,stayGraph:'auto'});
  assert.equal(context.roads!.graph,stayRoadGraphs()[1]);
  assert.equal(calls.length,2);
  assert.equal(calls[1].split('?')[0].split(';').length,f.day.points.length-1);
  assert.deepEqual(context.roads!.refs,f.roads.refs);
  assert.deepEqual(context.roads!.matrix[1],context.roads!.matrix[2]);
  await proposedSmartAddRoadShapes(f.day.points.map(p=>p.point),undefined,context.roads!.graph);
  assert.equal(calls.length,3);
  assert.ok(calls[2].startsWith('https://second.invalid/route/'));
  const missing = await loadDailyRoadContext(f.day,true,{smartAdd:true,stayGraph:'not-a-configured-graph'});
  assert.equal(missing.roads,null);
  assert.equal(calls.length,3);
});

test('a dedicated directions endpoint without a table override serves both V2 times and geometry', async t => {
  const prev = process.env;
  t.after(()=>{process.env=prev;});
  process.env = {...prev,ROUTE_OPT_OSRM_ROUTE_URL:'https://dedicated.invalid/route/v1/driving/',
    OSRM_BASE_URL:'https://other.invalid/route/v1/driving'};
  delete process.env.ROUTE_OPT_OSRM_TABLE_URL;
  const f = date(3);
  const calls:string[] = [];
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    calls.push(url);
    const n=url.split('?')[0].split(';').length;
    const values=Array.from({length:n},(_,i)=>Array.from({length:n},(_,j)=>i===j?0:300));
    return {ok:true,json:async()=>({code:'Ok',durations:values,distances:values})};
  });
  const context=await loadDailyRoadContext(f.day,true,{smartAdd:true,stayGraph:'auto'});
  assert.equal(context.roads!.graph,stayRoadGraphs()[0]);
  await proposedSmartAddRoadShapes(f.day.points.map(p=>p.point),undefined,context.roads!.graph);
  assert.deepEqual(calls.map(url=>url.split('/v1/')[0]),['https://dedicated.invalid/table','https://dedicated.invalid/route']);
  const graphs=stayRoadGraphs();
  process.env.ROUTE_OPT_OSRM_TABLE_URL='https://dedicated.invalid/table/v1/driving';
  assert.deepEqual(stayRoadGraphs(),graphs);
});

test('missing roads, reservation, excess detour and hard fleet km cannot become verified', () => {
  const fixture = date(2);
  const missing = fixture.target();
  missing.context = dailyRoadEligibility(fixture.day, null);
  assert.equal(searchStay([missing], controls(), [1]).results[0].status, 'unavailable');
  fixture.day.candidates[1].hours = 'admission-unverified';
  fixture.roads.matrix[0][1] = [90, 90];
  const trial = searchStay([fixture.target()], controls(), [1, 2]);
  assert.ok(trial.results.every(r => !r.batch));
  assert.match(trial.results[0].reasons.join(' '), /detour.*admission/);
  const policy = controls();
  policy.rules.maxKm = 4;
  assert.equal(searchStay([fixture.target()], policy, [3]).results[0].status, 'no-fit');
});

test('Pick 4 and 5 look past five unsuitable priorities to a measured group without mutating the stay', () => {
  const f = date(2);
  for (let i = 1; i <= 5; i++) f.roads.matrix[0][i] = [90,90];
  const target = f.target();
  const ranked = target.allowed;
  const before = JSON.stringify(target);
  const hints = recommendStay([target], controls(), ranked, Date.now()+4000);
  assert.deepEqual(hints.recommendedIds, [6,7,8,9,10]);
  assert.equal(hints.recommendedFitCount, 5);
  for (const size of [4,5]) {
    const trial = searchStay([target], controls(), hints.recommendedIds.slice(0,size));
    assert.equal(trial.results.length, 2**size-1);
    assert.equal(trial.results[0].status, 'provisional');
  }
  assert.equal(hints.checks.find(h => h.entranceId === 6)?.detourMinutes, 8);
  assert.equal(JSON.stringify(target), before);
  assert.equal(recommendStay([target], controls(), ranked, 0).recommendedFitCount,0);
});

test('single-venue recommendation obeys the same stay policy, expiry, and exclusions', () => {
  const f = date(2);
  const target = f.target();
  const p = controls();
  assert.equal(individualStayFit(target.context,p,1).status,'provisional');
  assert.equal(individualStayFit(target.context,p,1,0).status,'limited');
  p.rules.maxKm = 4;
  assert.equal(individualStayFit(target.context,p,1).status,searchStay([target],p,[1]).results[0].status);
  p.excluded.add(1);
  assert.equal(individualStayFit(target.context,p,1).status,'unavailable');
});

test('partial options explain the next larger group without claiming that feasible alternatives failed', () => {
  const f = date(2);
  const reason = (cap = 420) => omissionReason([1],2,'Temple 2',searchStay([f.target()],controls(),[1,2],{maxChecks:cap}).results);
  assert.match(reason(),/Also fits.*Day 2/);
  assert.match(reason(0),/not fully checked/);
  f.roads.matrix[0][2] = [90,90];
  assert.match(reason(),/detour/);
});

test('a long high-priority singleton cannot hide five shorter visits that fit together', () => {
  const f = date(2, [], 720, 10);
  // 16 + 116 + 26 = 158 minutes. The arrival target allows 160.
  f.day.candidates[0].duration = 116;
  const target = f.target([1,2,3,4,5,6]);
  assert.equal(individualStayFit(target.context,controls(),1).status,'provisional');
  const hints = recommendStay([target],controls(),target.allowed,Date.now()+4000);
  assert.deepEqual(hints.recommendedIds, [2,3,4,5,6]);
  assert.equal(hints.recommendedFitCount,5);
});
