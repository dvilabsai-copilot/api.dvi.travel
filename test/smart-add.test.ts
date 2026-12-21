import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingVenues } from '../src/modules/itineraries/services/smart-add-remaining';
import { nestedBookingMatches } from '../src/modules/itineraries/services/daily-optimization-context';
import { SmartAddController } from '../src/modules/itineraries/smart-add.controller';
import { commitmentConflict, decodeRanking, exactAdditions, planSmart, smartChoices } from '../src/modules/itineraries/services/smart-add-planner';
import { dailyRoadEligibility } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import { smartAddEnabled } from '../src/modules/itineraries/services/itinerary-approval-state';
import { recoverSavedViaStops } from '../src/modules/itineraries/services/saved-via-evidence';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { ItineraryApprovalService } from '../src/modules/itineraries/services/itinerary-approval.service';

function fixture() {
  const points = ['start','h1','h2','h3','h4','h5','h6','h7','h8','end'].map((ref,i) =>
    ({ ref, name: ref, point: { lat: 9.9 + i / 100, lon: 78.1 } }));
  const day: SavedDay = { quoteId: 'SMART-QA', routeId: 55, day: 2, savedDate: '2026-12-14', date: '2026-12-14',
    route: { from: 'City', to: 'City' }, start: 540, deadline: 1200, arrival: null, departureKind: null, departure: null,
    lunch: true, vehicle: 'active', sightseeingAllowed: true, points, vias: [], fixed: [], blockers: [], warnings: [], approved: [],
    candidates: Array.from({ length: 8 }, (_,i) => ({ id: i+1, name: 'Temple ' + (i+1), membership: ['source'],
      type: 'temple', priority: 1, rating: 4, duration: 45, windows: [{ start: 540, end: 1200 }],
      weeklyClosures: [], hours: 'master', sources: [], preference: null })),
    saved: { stops: [1,2].map((id,i) => ({ ref: 'h'+id, name: 'Temple '+id, kind: 'visit', start: 560+i*60, end: 605+i*60 })),
      arrival: 700, scheduledDriveMinutes: 60, recordedDriveMinutes: 60, recordedKm: 10, discrepancies: [] } };
  return { day, roads: { refs: points.map(p => p.ref), matrix: points.map((_,i) =>
    points.map((__,j): [number,number] => i === j ? [0,0] : [8,3])) } };
}

test('four or five additions retain both visits in order, with lunch, return margin and no input mutations', () => {
  const { day, roads } = fixture();
  const context = dailyRoadEligibility(day, roads);
  const prior = JSON.stringify(context);
  const ids = smartChoices(context).available.map(c => c.id);
  for (const count of [1,4,5]) {
    const result = planSmart(context, ids, count);
    assert.equal(result.selected.length, count);
    assert.ok(exactAdditions(day, result.validation, result.selected));
    assert.deepEqual(result.validation.placed.filter(s => s.id < 3).map(s => s.id), [1,2]);
    assert.deepEqual(planSmart(context, ids, count), result);
    if (count === 5) assert.ok(result.validation.proposed!.lunchMinutes > 0);
  }
  assert.equal(JSON.stringify(context), prior);
});

test('classic Smart Add verifies all seven A/B/C selections without inserting an unfit visit', () => {
  const { day, roads } = fixture();
  const selections = [[3], [4], [5], [3, 4], [3, 5], [4, 5], [3, 4, 5]];
  const available = dailyRoadEligibility(day, roads);
  for (const ids of selections) {
    const result = planSmart(available, ids, ids.length);
    assert.deepEqual([...result.selected].sort((a, b) => a - b), ids);
    assert.ok(exactAdditions(day, result.validation, ids));
  }
  day.candidates[4].hours = 'closed';
  const closed = dailyRoadEligibility(day, roads);
  for (const ids of selections) {
    const result = planSmart(closed, ids, ids.length);
    assert.equal(result.selected.length === ids.length, !ids.includes(5));
    assert.equal(result.selected.includes(5), false);
  }
});

test('missing roads, closures, split windows, last entry, unconfirmed admission, physical aliases and holds', () => {
  const { day, roads } = fixture();
  day.candidates[2].hours = 'closed';
  day.candidates[3].windows = [{ start: 545, end: 555 }, { start: 770, end: 840, lastEntry: 765 }];
  day.candidates[4].hours = 'admission-unverified';
  day.candidates[5].physicalVenueId = day.candidates[0].physicalVenueId = 91;
  day.candidates[6].routingHold = true;
  assert.deepEqual(smartChoices(dailyRoadEligibility(day, roads)).available.map(c=>c.id), [8]);
  assert.equal(smartChoices(dailyRoadEligibility(day, null)).available.length, 0);
});

test('a saved visit at a via verifies the waypoint without dropping saved visits or the arrival target', () => {
  const { day, roads } = fixture();
  const via = { ref: 'via1', name: 'Kanchipuram, Tamil Nadu, India', point: day.points[1].point };
  day.vias = [via];
  day.points.push(via);
  roads.refs.push(via.ref);
  roads.matrix.forEach(row => row.push([8, 3]));
  roads.matrix.push(roads.refs.map((_, index) => index === roads.refs.length - 1 ? [0, 0] : [8, 3]));
  const original = day.saved.stops;
  const locations = new Map([[1, { hotspot_location: null, hotspot_to_location: 'Railway Station| KANCHIPURAM, Tamil Nadu, India' }]]);
  const recover = () => recoverSavedViaStops(original, day.vias,
    { visits: new Set(original), cityViaRefs: new Set([via.ref]), points: day.points, locations });
  assert.match(smartChoices(dailyRoadEligibility(day, roads)).conflicts.join(), /complete road and via/);
  const result = recover();
  assert.deepEqual(result, recover());
  assert.deepEqual(result.stops.map(stop => stop.ref), ['via1', 'h1', 'h2']);
  assert.equal(result.stops[0].start, null);
  assert.match(result.warnings.join(), /Kanchipuram/);
  const context = dailyRoadEligibility({ ...day, saved: { ...day.saved, stops: result.stops } }, roads);
  assert.ok(smartChoices(context).available.some(candidate => candidate.id === 3));
  const fit = planSmart(context, [3], 1);
  assert.ok(exactAdditions(context.day, fit.validation, [3]));
  assert.deepEqual(fit.validation.proposed!.stops.filter(stop => stop.ref !== 'h3').map(stop => stop.ref), ['via1', 'h1', 'h2', 'end']);
  assert.ok(fit.validation.proposed!.arrival <= fit.validation.policy.target);
  assert.deepEqual(original.map(stop => stop.ref), ['h1', 'h2']);
});

test('via recovery requires nearby, unambiguous saved visits in configured order', () => {
  const { day } = fixture();
  const saved = day.saved.stops;
  const [first, second, far] = [day.points[1], day.points[2], day.points[8]];
  const via1 = { ...first, ref: 'via1', name: 'First city' };
  const via2 = { ...second, ref: 'via2', name: 'Second city' };
  const locations = new Map([
    [1, { hotspot_location: via1.name, hotspot_to_location: null }],
    [2, { hotspot_location: null, hotspot_to_location: via2.name }],
  ]);
  const recover = (vias: typeof day.vias, evidence = new Set(saved), stops = saved,
    cityViaRefs = new Set(vias.map(via => via.ref))) =>
    recoverSavedViaStops(stops, vias, { visits: evidence, cityViaRefs, points: day.points, locations });
  assert.deepEqual(recover([via1, via2]).stops.map(stop => stop.ref), ['via1', 'h1', 'via2', 'h2']);
  assert.equal(recover([via2, via1]).stops, saved);
  assert.equal(recover([via1, { ...via1, ref: 'via2' }]).stops, saved);
  assert.equal(recover([{ ...via1, point: far.point }]).stops, saved);
  assert.equal(recover([{ ...via1, point: null }]).stops, saved);
  assert.equal(recover([via1], new Set(saved), saved, new Set()).stops, saved);
  assert.equal(recover([via1], new Set()).stops, saved);
  const explicit = [{ ref: 'via1', name: via1.name, kind: 'via' as const, start: 550, end: 550 }, ...saved];
  assert.equal(recover([via1], new Set(saved), explicit).stops, explicit);
  assert.deepEqual(recover([via1, via2], new Set(saved), explicit).stops.map(stop => stop.ref), ['via1', 'h1', 'via2', 'h2']);
});

test('fixed visit stays put and a feasible subset never validates for the full request', () => {
  const { day, roads } = fixture();
  day.fixed = [{ ref: 'h1', id: 1, name: 'Temple 1', start: 560, end: 605 }];
  day.saved.stops[0].kind = 'fixed';
  day.deadline = 810;
  const ids = [3,4,5,6,7];
  const { selected, validation } = planSmart(dailyRoadEligibility(day, roads), ids, 5);
  assert.ok(selected.length && selected.length < 5);
  assert.ok(exactAdditions(day, validation, selected));
  assert.ok(!exactAdditions(day, validation, ids));
  assert.ok(!exactAdditions(day, validation, []));
});

test('preserves a booked activity nested inside the saved visit', () => {
  const { day, roads } = fixture();
  day.saved.stops[0].kind = 'fixed';
  day.fixed = [
    { ref: 'h1', id: 1, name: 'Temple 1', start: 560, end: 605 },
    { ref: 'h1', id: 1, name: 'Booked activity', start: 570, end: 595 },
  ];
  const context = dailyRoadEligibility(day, roads);
  const result = planSmart(context, [3], 1);
  assert.deepEqual(result.selected, [3]);
  const saved = result.validation.proposed!.stops.find(stop => stop.id === 1)!;
  assert.deepEqual([saved.start, saved.end], [560, 605]);
  assert.ok(exactAdditions(day, result.validation, [3]));
});

test('joint insertion search finds a valid five-stop route missed by the scoring beam', () => {
  const { day, roads } = fixture();
  day.deadline = 1120;
  day.candidates = day.candidates.slice(0, 7);
  day.points = day.points.filter(point => point.ref !== 'h8');
  const points = [[20,26],[17,20],[21,23],[1,12],[5,21],[6,25],[12,8],[5,11],[18,15]];
  roads.refs = day.points.map(point => point.ref);
  roads.matrix = points.map(([x,y], i) => points.map(([a,b], j) => {
    const offset = Math.abs(x-a) + Math.abs(y-b);
    return i === j ? [0,0] : [3 + offset, Number((offset / 3).toFixed(2))];
  }));
  const windows = [[540,1200],[540,1200],[730,880],[654,1155],[654,770],[692,990],[692,1045]];
  const limits = [[4,65],[2,55],[1,35],[4,35],[1,25],[4,25],[1,45]];
  day.candidates.forEach((candidate, i) => {
    const [start,end] = windows[i];
    const [priority,duration] = limits[i];
    Object.assign(candidate, { windows: [{start,end}], priority, duration });
  });
  const ids = [3,4,5,6,7];
  const result = planSmart(dailyRoadEligibility(day, roads), ids, 5);
  assert.equal(result.selected.length, 5);
  assert.ok(exactAdditions(day, result.validation, ids));
  assert.ok(result.validation.proposed!.arrival <= 1100);
});

test('Pick 5 searches lower-ranked combinations across the entire eligible pool', () => {
  const { day } = fixture();
  day.lunch = false;
  day.deadline = 735;
  day.candidates = Array.from({ length: 10 }, (_, index) => ({
    ...day.candidates[0], id: index + 1, name: 'Stop ' + (index + 1),
    duration: index < 2 ? 10 : index < 5 ? 60 : 15,
  }));
  day.points = [day.points[0], ...day.candidates.map((candidate, i) => ({
    ref: 'h' + candidate.id, name: candidate.name, point: {lat: 10 + i / 100, lon: 78},
  })), day.points.at(-1)!];
  const roads = { refs: day.points.map(point => point.ref),
    matrix: day.points.map((_, i) => day.points.map((__, j): [number,number] => i === j ? [0,0] : [2,1])) };
  const context = dailyRoadEligibility(day, roads);
  const ids = smartChoices(context).available.map(candidate => candidate.id);
  assert.equal(ids.length, 8);
  const result = planSmart(context, ids, 5);
  assert.deepEqual(result.selected, [6,7,8,9,10]);
  assert.ok(exactAdditions(day, result.validation, result.selected));
});

test('an active partial reservation is accepted only inside its exact linked visit', () => {
  const at = (minutes: number) => new Date(minutes * 60000);
  const visit = { route_hotspot_ID: 20, hotspot_ID: 80, hotspot_start_time: at(600), hotspot_end_time: at(660) };
  const booking = { route_hotspot_ID: 20, hotspot_ID: 80, activity_start_time: at(615), activity_end_time: at(645) };
  assert.equal(nestedBookingMatches(visit, booking), true);
  assert.equal(nestedBookingMatches(visit, {...booking, route_hotspot_ID: 21}), false);
  assert.equal(nestedBookingMatches(visit, {...booking, hotspot_ID: 81}), false);
  assert.equal(nestedBookingMatches(visit, {...booking, activity_start_time: at(590)}), false);
  assert.equal(nestedBookingMatches(visit, {...booking, activity_end_time: at(675)}), false);
  assert.equal(nestedBookingMatches(visit, {...booking, activity_end_time: at(615)}), false);
});

test('a locked repeated visit is preserved at both times and cannot be a new addition', () => {
  const { day, roads } = fixture();
  day.saved.stops = [
    { ref: 'h1', name: 'Temple', kind: 'fixed', start: 560, end: 605 },
    day.saved.stops[1],
    { ref: 'h1', name: 'Temple', kind: 'fixed', start: 925, end: 965 },
  ];
  day.fixed = [{ ref: 'h1', id: 1, name: 'Temple', start: 560, end: 605 },
    { ref: 'h1', id: 1, name: 'Temple', start: 925, end: 965 }];
  const context = dailyRoadEligibility(day, roads);
  const choices = smartChoices(context).available.map(candidate => candidate.id);
  assert.ok(choices.includes(3));
  assert.ok(!choices.includes(1));
  const result = planSmart(context, [3], 1);
  assert.ok(exactAdditions(day, result.validation, [3]));
  assert.deepEqual(result.validation.proposed?.stops.filter(stop => stop.id === 1).map(stop => [stop.start, stop.end]), [[560,605],[925,965]]);
});

test('a hotel transfer and rest before sightseeing must never disappear from an airport day', () => {
  const { day, roads } = fixture();
  const at = (m: number) => new Date(m * 60000);
  const row = (type: number, start: number, end: number, hotspot = 0) => ({ itinerary_route_ID: day.routeId,
    item_type: type, hotspot_ID: hotspot, hotspot_start_time: at(start), hotspot_end_time: at(end), status: 1, deleted: 0 });
  const normal = [row(1,480,540), row(4,560,605,1),row(4,620,665,2),row(5,665,700),row(6,700,700)] as any[];
  assert.equal(commitmentConflict(day, normal), undefined);
  const split = [...normal.slice(0,3), {...row(5,665,780),hotspot_travelling_distance:50},
    {...row(3,780,825),allow_break_hours:1,via_location_name:'Lunch Break'},
    {...row(5,825,930),hotspot_travelling_distance:60},row(6,930,930)];
  assert.equal(commitmentConflict(day,split),undefined);
  split[4].allow_via_route = 1;
  assert.match(commitmentConflict(day,split)!,/transfer/);
  assert.match(commitmentConflict(day, [...normal,row(1,700,790)])!, /rest period/);
  const conflict = commitmentConflict(day,[row(5,390,450),row(6,450,450),...normal]);
  assert.match(conflict!, /transfer/);
  assert.equal(smartChoices(dailyRoadEligibility(day,roads),conflict).available.length,0);
});

test('AI cannot add an unknown ID, lose, duplicate, reorder or move a visit to another day', () => {
  const { day } = fixture();
  const valid = { day: 2, ranked: [4,3], orders: [[1,4,3,2]] };
  assert.ok(decodeRanking(valid, day, [3,4]));
  for (const order of [[2,3,1],[2,3],[1,2,3,3],[1,2,999]]) assert.equal(decodeRanking({ ...valid, orders: [order] }, day, [3,4]), null);
  assert.equal(decodeRanking({ ...valid, day: 3 }, day, [3,4]), null);
});

test('trusted rollout origin, direct authorized actor, strict IDs, no client override, agent costs hidden', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env = { ...env, BASE_URL: 'https://dvi.travel.example.com', NODE_ENV: 'production', ITINERARY_SMART_ADD_ENABLED: 'true' };
  assert.equal(smartAddEnabled(), false);
  process.env.BASE_URL = 'https://dvi.travel';
  assert.equal(smartAddEnabled(), true);
  const controller = new SmartAddController({ preview: (scope: any) => scope } as any, { assertCanEditPlan: async () => {} } as any);
  const req = { user: { userId: 4, roleID: 4 } };
  const body = { sessionId: 1, selectedHotspotIds: [3], requestVersion: 1 };
  assert.equal((await controller.preview(req, 1, 55, body) as any).costs, false);
  for (const ids of [[3,3],[-1],[],[1.5],Array.from({length:9},(_,i)=>i+1)]) {
    await assert.rejects(controller.preview(req,1,55,{...body, selectedHotspotIds: ids}));
  }
  await assert.rejects(controller.preview(req,1,55,{...body, force: true} as any));
  await assert.rejects(controller.preview({user:{...req.user,isImpersonating:true}},1,55,body));
  await assert.rejects(controller.preview({user:{...req.user,roleID:2}},1,55,body));
  const row = { request: { planId: 1, draft: { kind: 'smart-add', routeId: 55, actor: 4 } }, actor_id: 4, snapshot: {} };
  const approval = new ItineraryApprovalService({ dvi_destination_planning_runs: { findFirst: async () => row } } as any,null!,null!,null!,null!);
  await assert.rejects(approval.apply('Q',1,4), /Not Found/);
  await assert.rejects(approval.apply('Q',1,4,false,{ planId: 1, routeId: 66 }), /Not Found/);
  await assert.rejects(approval.rollback('Q',1,3,{ planId: 1, routeId: 55 }), /Not Found/);
  await assert.rejects(approval.rollback('Q',1,4), /Not Found/);
});

test('remaining cards cover skipped and scheduled venues once and never grant selection', () => {
  const { day, roads } = fixture();
  day.skippedBeforeRouting = [{id:9,name:'Market',reason:'Missing pin'}, {id:10,name:'Park',reason:'Excluded'}];
  const context = dailyRoadEligibility(day, roads);
  const options = smartChoices(context);
  const days = [{day:3,timeline:[{kind:'hotspot visit',hotspotId:10}]}];
  const cards = remainingVenues(context,options,[3,4,5,6,7,8],days);
  assert.deepEqual(cards.map(c=>c.id),[9,10]);
  assert.equal(cards[0].reason,'Missing pin');
  assert.deepEqual(cards[1].scheduledDays,[3]);
  const blocked = smartChoices(context,'Saved transfer');
  assert.deepEqual(blocked.available,[]);
  const all = remainingVenues(context,blocked,[],days);
  assert.equal(all.length,8);
  assert.match(all.find(c=>c.id===3)!.reason,/Saved transfer/);
  assert.deepEqual(remainingVenues(context,blocked,[],days),all);
});

import { fitRequested, assertBatch, exactPart, type Policy } from '../src/modules/itineraries/services/smart-arrangement';

test('Smart Add tries keeping all before an approved replacement and rejects a changed lock',()=>{
  const {day,roads}=fixture();
  day.lunch=false;
  day.deadline=720; // 160 minutes to target. Two visits need 148 minutes including buffered drives.
  const controls=[1,2].map(id=>({id,route:55,rowId:id+10,locked:id===1,auto:id===2,source:'whole-trip'}));
  const policy={controls,excluded:new Set<number>(),rules:{maxKm:0}} as Policy;
  const ctx=dailyRoadEligibility(day,roads,undefined,false,true,true);
  const budget={left:100};
  const rows=controls.map(c=>({item_type:4,hotspot_ID:c.id,itinerary_route_ID:55,status:1,deleted:0})) as any;
  assert.equal(fitRequested(ctx,[3],[],[],policy,budget),undefined);
  assert.equal(fitRequested(ctx,[3],[],[11],policy,budget),undefined);
  const change=fitRequested(ctx,[3],[],[12],policy,budget)!;
  assert.deepEqual(change.removed,[2]);
  assertBatch({parts:[change],release:[12]},[3],policy,rows);
  assert.throws(()=>assertBatch({parts:[change],release:[]},[3],policy,rows));
  assert.throws(()=>assertBatch({parts:[change],release:[12]},[4],policy,rows));
  controls[1].locked=true;
  assert.throws(()=>assertBatch({parts:[change],release:[12]},[3],policy,rows));
  assert.equal(exactPart(change,{...change.validation,proposed:{...change.validation.proposed!,arrival:day.deadline}}),false);
  day.deadline=1150;
  const full=fitRequested(dailyRoadEligibility(day,roads),[3,4],[],[12],policy,budget)!;
  assert.deepEqual(full.removed,[]);
  assert.deepEqual(full.added,[3,4]);
  assert.equal(fitRequested(ctx,[8],[1],[],policy,budget),undefined);
});

test('batch approval requires both sides of a move and no duplicated requested venue',()=>{
  const {day,roads}=fixture();
  const other=structuredClone(day);
  other.day=3;other.routeId=56;
  other.saved.stops=[{ref:'h3',name:'Temple 3',kind:'visit',start:600,end:645}];
  const policy={controls:[{id:3,rowId:333,route:56,auto:false,locked:false,source:'unknown'}],excluded:new Set(),rules:{maxKm:0}} as Policy;
  const a=fitRequested(dailyRoadEligibility(day,roads),[3],[],[],policy,{left:30})!;
  const b=fitRequested(dailyRoadEligibility(other,roads),[],[3],[],policy,{left:30})!;
  const rows=[1,2,3].map(id=>({item_type:4,hotspot_ID:id,itinerary_route_ID:id===3?56:55,status:1,deleted:0})) as any;
  assert.throws(()=>assertBatch({parts:[a],release:[]},[3],policy,rows));
  assert.throws(()=>assertBatch({parts:[a,b],release:[]},[3,3],policy,rows));
  assertBatch({parts:[a,b],release:[]},[3],policy,rows);
  policy.excluded.add(3);
  assert.throws(()=>assertBatch({parts:[a,b],release:[]},[3],policy,rows));
});

test('legacy Learn separates present fit, closure, other days and omissions without mutating the route', async () => {
  const { checkedSkips, needsSkipCheck } = await import('../src/modules/itineraries/services/learn-skipped-history');
  const {day,roads}=fixture();
  day.skippedBeforeRouting=[{id:9,name:'Market',reason:'Location missing.'}];
  day.candidates[4].hours='closed';
  const context=dailyRoadEligibility(day,roads);
  const baseline=JSON.stringify(context);
  const rows=checkedSkips(context,[{day:3,timeline:[{kind:'hotspot visit',hotspotId:4}]}]);
  assert.deepEqual(rows.map(r=>r.id).sort(),[3,4,5,6,7,8,9]);
  assert.match(rows.find(r=>r.id===3)!.reason,/Fits individually.*original reason was not saved/);
  assert.equal(rows.find(r=>r.id===4)!.reason,'Already scheduled on Day 3.');
  assert.equal(rows.find(r=>r.id===5)!.reason,'Closed on this date.');
  assert.equal(rows.find(r=>r.id===9)!.reason,'Location missing.');
  assert.equal(JSON.stringify(context),baseline);
  assert.equal(needsSkipCheck({rejected:[],version:null} as any),true);
  for(const version of ['swap-1','3','stay-v2'])assert.equal(needsSkipCheck({rejected:[],version} as any),false);
  assert.equal(needsSkipCheck({rejected:rows,version:null} as any),false);
});

test('Learn rechecks use the protected V2 day and never promise unavailable driving legs', async () => {
  const { checkedStaySkips } = await import('../src/modules/itineraries/services/learn-skipped-history');
  const {day,roads} = fixture();
  const policy = {controls:[],excluded:new Set([8]),rules:{maxKm:450}} as unknown as
    import('../src/modules/itineraries/services/smart-arrangement').Policy;
  const pins = new Set([1,2,3,4,5,6,8]);
  const other = [{day:3,timeline:[{kind:'hotspot visit',hotspotId:4}]}];
  day.candidates[4].hours='closed';
  const context = dailyRoadEligibility(day,roads,undefined,false,true,true);
  const checked = (blocked:string[],available=true) => checkedStaySkips(
    {...context,roads:available?roads:null},other,policy,blocked,pins,new Set([6]));
  const rows = checked([]);
  assert.deepEqual(rows.map(c=>c.id),[3,4,5,6,7,8]);
  assert.match(rows[0].reason,/Fits individually/);
  assert.deepEqual(rows.map(r => r.reasonCode), ['FITS_ALONE','OTHER_DAY','CLOSED','RESERVED','PIN','EXCLUDED']);
  assert.deepEqual(rows[1].evidence?.scheduledDays,[3]);
  assert.equal(rows[2].evidence?.hours,'closed');
  assert.equal(checked([],false)[0].reasonCode,'ROAD_UNAVAILABLE');
  assert.equal(rows[1].reason,'Already scheduled on Day 3.');
  assert.match(rows[2].reason,/Closed/);
  assert.match(rows[3].reason,/reserved/);
  assert.match(rows[4].reason,/pin/);
  assert.match(rows[5].reason,/Excluded/);
  assert.match(checked([],false)[0].reason,/could not be verified/);
  assert.equal(checked(['Set actual hotels'])[0].reason,'Set actual hotels');
  policy.rules.maxKm=1;
  assert.doesNotMatch(checked([])[0].reason,/Fits individually/);
});

test('stay decisions keep movement, archived reasons and physical venue links across the final trip', async t => {
  const {stayRejections} = await import('../src/modules/itineraries/services/hotspot-selection-evidence');
  const env = process.env;
  t.after(()=>{process.env=env;});
  process.env={...env,DVI_SIGHTSEEING_VENUE_ALIASES:'26:934'};
  const stops = [{id:26,name:'A',reason:'Outside the requested group.'},{id:2,name:'B',reason:'Moved to Day 2 by request.'},
    {id:3,name:'C',reason:'Closed on this day.'},{id:4,name:'D',reason:'Outside the first 30 routing candidates.'}];
  const displayed = stayRejections(1,stops,[{day:2,id:934},{day:2,id:2},{day:3,id:4}]);
  assert.deepEqual(displayed.map(s=>s.reason),['Scheduled on Day 2.','Moved to Day 2 by request.',
    'Closed on this day.','Scheduled on Day 3.']);
  assert.equal(stops[0].reason,'Outside the requested group.');
});

test('approved stay evidence records the actual window, route detour and omitted option diagnosis', async () => {
  const {arrangementEvidence,fitRequested} = await import('../src/modules/itineraries/services/smart-arrangement');
  const {day,roads}=fixture();
  const policy = {controls:[],excluded:new Set(),rules:{maxKm:450}} as unknown as
    import('../src/modules/itineraries/services/smart-arrangement').Policy;
  const part=fitRequested(dailyRoadEligibility(day,roads),[3],[],[],policy,{left:30});
  assert.ok(part);
  const outcome=arrangementEvidence({parts:[part],release:[]},1,policy,{
    sessionId:1,preferred:[3,4],consent:{optionId:'2-1',included:[3],moves:[]},
    request:{mode:'day',sessionId:1,requestVersion:1,requestedIds:[3,4],release:[],allowMoves:false,earlier:true},
    omitted:[{id:4,name:'Temple 4',reason:'Adding this visit requires an earlier pickup and a new review.'}]});
  const approval=outcome.days[0],stop=approval.selected.find(v=>v.id===3)!;
  assert.equal(stop.source,'requested');
  assert.deepEqual(stop.evidence?.hours,{date:day.date,source:'master',windows:day.candidates[2].windows});
  assert.deepEqual(stop.evidence?.detour,{minutes:8,km:3});
  assert.match(approval.rejected.find(v=>v.id===4)!.reason,/1 of 2.*earlier pickup/);
  const omitted = approval.rejected.find(v=>v.id===4)!;
  assert.equal(omitted.reasonCode,'REQUEST_OMITTED');
  assert.equal(omitted.evidence?.date,day.date);
  assert.deepEqual(omitted.evidence?.included,[3]);
  assert.deepEqual(omitted.evidence?.requested,[3,4]);
  assert.equal(omitted.evidence?.optionId,'2-1');
});

test('skip checks require staging, quote access, a direct authenticated actor and a valid day', async t => {
  const {ItineraryScenarioSourceController}=await import('../src/modules/itineraries/itinerary-scenario-source.controller');
  const env=process.env;
  t.after(()=>{process.env=env;});
  process.env={...env,NODE_ENV:'production',BASE_URL:'https://staging.dvi.travel'};
  const calls:unknown[]=[];
  const controller=new ItineraryScenarioSourceController({getLearnDay:(...args:unknown[])=>calls.push(args)} as any,
    null as any,{getQuoteAccessDecision:async(q:string)=>({exists:true,allowed:q==='QA'})} as any,null as any,null as any);
  const req:any={user:{userId:42}};
  await assert.rejects(controller.checkSkipped('QA',0,req));
  await assert.rejects(controller.checkSkipped('QA',2,{...req,user:{userId:42,isImpersonating:true}}));
  await assert.rejects(controller.checkSkipped('QA',2,{...req,user:undefined}));
  await assert.rejects(controller.checkSkipped('OTHER',2,req));
  await controller.checkSkipped('QA',2,req);
  process.env.BASE_URL='https://dvi.travel';
  await assert.rejects(controller.checkSkipped('QA',2,req));
  assert.deepEqual(calls,[['QA',2,42]]);
});
