import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dailyRoadEligibility, validateDailyDraft } from '../src/modules/itineraries/services/daily-optimization-scheduler';
import { flexibleMealContext, insertMeal, optimizeFlexibleMeals } from '../src/modules/itineraries/services/whole-trip-meals';
import type { SavedDay } from '../src/modules/itineraries/services/daily-optimization.types';
import { optimizeWholeTrip, planPass, type WholeTripInput } from '../src/modules/itineraries/services/whole-trip-optimizer';

function sample(n: number, saved: number[], ids: number[], minutes: number, edit?: (d: SavedDay) => void): WholeTripInput {
  const refs = ['start', ...ids.map(id => 'h' + id), 'end'];
  const day: SavedDay = {
    quoteId: 'QA', routeId: n + 70, day: n, date: '2027-01-10', savedDate: '2027-01-10',
    route: { from: 'A', to: 'B' }, start: 540, deadline: 540 + minutes, arrival: null, departureKind: null, departure: null,
    lunch: false, vehicle: 'active', sightseeingAllowed: true,
    points: refs.map(ref => ({ ref, name: ref, point: { lat: 10, lon: 79 } })),
    vias: [], fixed: [], approved: [], blockers: [], warnings: [],
    candidates: ids.map(id => ({
      id, name: 'Temple ' + id, membership: ['destination'], type: 'temple', priority: id, rating: 4,
      duration: 60, windows: [{ start: 540, end: 1200 }], weeklyClosures: [], hours: 'official', sources: [], preference: null,
    })),
    saved: { stops: saved.map((id,i) => ({ ref: 'h' + id, name: 'Temple ' + id, kind: 'visit', start: 550 + i*70, end: 610 + i*70 })),
      recordedDriveMinutes: null, scheduledDriveMinutes: null, arrival: null, recordedKm: null, discrepancies: [] },
  };
  edit?.(day);
  const context = dailyRoadEligibility(day, { refs, matrix: refs.map(from => refs.map(to => from === to ? [0,0] : [3,1])) });
  return { context, lockedIds: [], maxKm: 450 };
}
const ids = (days: ReturnType<typeof optimizeWholeTrip>) => days.map(d => d.order.map(s => s.id));

test('tight auto days converge on the same complete order across lunch and repeat planning', () => {
  const day = (order: number[]) => sample(1,order,[1,2],474,d => {
    d.start = 779; // 11:59 pickup plus one hour, then the protected lunch break
    d.lunch = true;
  });
  const a = day([2,1]), b = day([1,2]);
  const unchanged = JSON.stringify(a);
  const [result] = optimizeWholeTrip([a]);
  assert.deepEqual(ids([result]),[[1,2]]);
  assert.equal(result.reordered,true);
  assert.deepEqual(result.validation?.placed.map(v => v.id),[1,2]);
  assert.equal(result.validation?.skipped.length,0);
  assert.deepEqual(ids(optimizeWholeTrip([b])),[[1,2]]);
  assert.equal(optimizeWholeTrip([b])[0].validation,undefined);
  assert.equal(JSON.stringify(a),unchanged);
});

test('equal routes use physical venue order and keep the saved entrance for mapping', () => {
  const reviewed = sample(1,[5,934],[5,934],195,d => {d.candidates[1].physicalVenueId=2;});
  assert.deepEqual(ids(optimizeWholeTrip([reviewed])),[[934,5]]);
  assert.deepEqual(ids(optimizeWholeTrip([sample(1,[5,2],[5,2],195)])),[[2,5]]);
});

test('order search respects road time, distance, locked visits and explicit insertions', () => {
  const run = (day: WholeTripInput) => ids(optimizeWholeTrip([day]))[0];
  const day = sample(1,[1,2],[1,2],195);
  day.context.roads!.matrix[1][2] = [9,1];
  assert.deepEqual(run(day),[2,1]);
  assert.deepEqual(ids(optimizeWholeTrip([day],{onlyAdd:true})),[[1,2]]);
  assert.deepEqual(ids(optimizeWholeTrip([day],{requestedId:9})),[[1,2]]);
  assert.deepEqual(run({...day,checkInsertion:()=>true}),[1,2]);
  assert.deepEqual(run({...day,lockedIds:[2]}),[1,2]);
  assert.deepEqual(run({...day,protectedReason:'Manual'}),[1,2]);
  day.context.roads!.matrix[2][1] = [3,10];
  assert.deepEqual(run({...day,maxKm:5}),[1,2]);
  day.context.roads!.matrix[2][1] = null;
  assert.deepEqual(run(day),[1,2]);
  day.context.roads!.matrix[2][1] = [3,1];
  day.context.day.candidates[0].bookedAdmission = true;
  assert.deepEqual(run(day),[1,2]);
  assert.deepEqual(run(sample(1,[2,1],[1,2],300)),[2,1]);
});

test('preserves both originals and frees a transfer day for a destination stop', () => {
  const input = [sample(1, [7], [7,1], 195), sample(2, [1], [1,2], 125)];
  const before = JSON.stringify(input);
  const result = optimizeWholeTrip(input);
  assert.deepEqual(ids(result).map(day => day.sort()), [[1,7], [2]]);
  assert.ok(result.every(d => d.validation?.status === 'verified'));
  assert.deepEqual(optimizeWholeTrip(input), result);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(ids(optimizeWholeTrip(input, { onlyAdd: true })), [[7], [1]]);
  input[1].lockedIds = [1];
  assert.deepEqual(ids(optimizeWholeTrip(input)), [[7], [1]]);
});

test('one blocked day stays intact and a different day still gains visits', () => {
  const blocked = sample(1,[8],[1,8],300);
  blocked.protectedReason = 'A transfer is locked.';
  const result = optimizeWholeTrip([blocked, sample(2,[],[8,4,2],240)]);
  assert.equal(result[0].reason, blocked.protectedReason);
  assert.equal(result[0].validation, undefined);
  assert.deepEqual(ids(result).map(day => day.sort()), [[8],[2,4]]);
  assert.deepEqual(result[1].validation?.skipped, []);
});

test('a physical alias or a repeated ID is used once across a stay', () => {
  const input = [sample(1, [], [4],150, d => { d.candidates[0].physicalVenueId = 82; }),
    sample(2, [], [5,4],240, d => { d.candidates.forEach(c => {c.physicalVenueId = 82;}); })];
  assert.equal(ids(optimizeWholeTrip(input)).flat().length,1);
  assert.deepEqual(ids(optimizeWholeTrip(input,{ requestedId:5 })), [[],[5]]);
  assert.deepEqual(ids(optimizeWholeTrip(input,{ requestedId:55 })), [[],[]]);
});

test('requires a feasible complete pair to repair a missed deadline', () => {
  const input = [sample(1,[],[1],125),sample(2,[1],[1],88)];
  assert.deepEqual(ids(optimizeWholeTrip(input)), [[1],[]]);
  input[0].maxKm = 1;
  assert.deepEqual(ids(optimizeWholeTrip(input)), [[],[1]]);
  assert.equal(optimizeWholeTrip(input)[1].validation, undefined);
  input[0].maxKm = 0;
  assert.deepEqual(ids(optimizeWholeTrip(input)), [[1],[]]);
});

test('preserves booked hours and ignores a closed optional venue', () => {
  const day = sample(1,[1],[1,2,3],300,d => {
    d.saved.stops[0].kind = 'fixed';
    d.fixed.push({ ref: 'h1', id: 1, name: 'Temple 1', start: 550, end: 610 });
    d.candidates[2].hours = 'closed';
  });
  const [result] = optimizeWholeTrip([day]);
  assert.deepEqual(result.order.map(s => s.id), [2]);
  assert.deepEqual(result.validation?.proposed?.stops.filter(s => s.kind==='fixed').map(s=>[s.id,s.start,s.end]), [[1,550,610]]);
});

test('prefers destination coverage over a comparable source, and rejects missing road evidence', () => {
  const day = sample(1,[],[2,3],125,d => { d.candidates[0].membership = ['source']; });
  assert.deepEqual(ids(optimizeWholeTrip([day])), [[3]]);
  day.context.roads = null;
  assert.deepEqual(ids(optimizeWholeTrip([day])), [[]]);
  assert.deepEqual(optimizeWholeTrip([]), []);
});

test('unmatched via or saved repeat never disappears to create an artificial fit', () => {
  const via = sample(1, [2], [1,2], 180, d => {
    d.vias = [{ ref: 'via1', name: 'Town', point: { lat: 11, lon: 78 } }];
  });
  assert.deepEqual(ids(optimizeWholeTrip([via])), [[2]]);
  const alias = sample(1,[5],[1,5],240,d => {d.candidates.forEach(c => { c.physicalVenueId = 82; });});
  const next = sample(2,[1],[1],88,d => { d.candidates[0].physicalVenueId = 82; });
  assert.deepEqual(ids(optimizeWholeTrip([alias,next])),[[5],[1]]);
});

test('meal alternatives keep full travel and venue durations without changing the saved route', () => {
  const day = sample(2, [1], [1,2,3], 600, d => {
    d.lunch = true;
    d.start = 660;
  });
  const original = JSON.stringify(day);
  const [proposal] = optimizeFlexibleMeals([day]);
  assert.equal(proposal.start, 630);
  assert.ok(proposal.meal);
  assert.equal(proposal.meal.end - proposal.meal.start,45);
  assert.ok(proposal.meal.start >= 720 && proposal.meal.start <= 900);
  const plan = proposal.validation!.proposed!;
  for (const stop of plan.stops) {
    if (stop.kind === 'visit') assert.equal(stop.end - stop.start,60);
    assert.equal(stop.arrive - stop.departPrevious,stop.bufferedDriveMinutes);
    assert.ok(stop.end <= proposal.meal.start || stop.start >= proposal.meal.end);
    assert.ok(stop.arrive <= proposal.meal.start || stop.departPrevious >= proposal.meal.end);
  }
  assert.equal(JSON.stringify(day),original);
  assert.equal(optimizeFlexibleMeals([{ ...day, protectedReason: 'Locked' }])[0].validation,undefined);
});

test('rejects a meal shift that would miss the closing time, protected arrival or booked day', () => {
  const day = sample(3,[],[1],540,d => { d.lunch = true; d.start = 910; });
  const ctx = flexibleMealContext(day);
  const validation = validateDailyDraft(ctx,[{id:1,preference:null}],undefined,true);
  assert.ok(validation.proposed);
  assert.ok(insertMeal(ctx,validation));
  assert.equal(insertMeal(ctx,{ ...validation, policy: { ...validation.policy, target: validation.proposed.arrival } }),null);
  const shortened = { ...ctx, eligible: ctx.eligible.map(s => ({ ...s, windows:[{start:850,end:954}] })) };
  assert.equal(insertMeal(shortened,validation),null);
  day.context.day.departureKind='flight';
  assert.equal(flexibleMealContext(day),day.context);
});

import { matchesStops } from '../src/modules/itineraries/services/whole-trip.service';
import { protectedDeadline } from '../src/modules/itineraries/services/whole-trip-policy';
import { parseSettings, placeDefaults, globalDefaults } from '../src/modules/itineraries/services/whole-trip-settings';

test('directions must match all pins and connect intermediate endpoints', () => {
  const pins = [79,80,81].map(lon => ({lon,lat:10}));
  const leg = (a:number,b:number) => ({km:110,minutes:90,coordinates:[[a,10],[b,10]] as [number,number][]});
  assert(matchesStops(pins,[leg(79,80),leg(80,81)]));
  assert(!matchesStops(pins,[leg(79,80),leg(80.01,81)]));
  assert(!matchesStops(pins,[leg(79,80),leg(80,82)]));
  assert(!matchesStops(pins,[leg(79,80)]));
  assert(!matchesStops([null,pins[1]],[leg(79,80)]));
});
test('uses the earlier cutoff and never subtracts reporting lead twice', () => {
  const day = sample(1,[],[],500).context.day;
  assert.equal(protectedDeadline({...day, departureKind:'flight', departure:1100}),980);
  assert.equal(protectedDeadline({...day, deadline:970, departureKind:'flight', departure:1100}),970);
  assert.equal(protectedDeadline({...day, departureKind:'train', departure:1000}),940);
});
test('rejects malformed rules and invalid lunch windows', () => {
  assert.throws(()=>parseSettings({...globalDefaults,earliestLunch:860,latestLunch:850}));
  assert.throws(()=>parseSettings({...placeDefaults,lastEntry:1440},10));
  assert.throws(()=>parseSettings({...globalDefaults,create:1}));
  assert.deepEqual(parseSettings(placeDefaults,10),placeDefaults);
});

test('revisits a newly filled day to find a second linked insertion', () => {
  const input = [sample(1,[],[1,2],125),sample(2,[],[1,3],125),sample(3,[],[3],125)];
  const all = ids(optimizeWholeTrip(input)).flat();
  assert.deepEqual(all.sort(),[1,2,3]);
});

test('lunch comparisons respect the configured window during the search', () => {
  const input = sample(2, [], [1,2], 600, day => { day.lunch = true; day.start = 660; });
  const [proposal] = optimizeFlexibleMeals([input],{}, {earliestLunch:815, latestLunch:815});
  assert.equal(proposal.meal?.start,815);
  assert.equal(proposal.meal?.end,860);
  const approved = sample(2,[1],[1,2],400);
  approved.checkInsertion = order => order[0].id === 1;
  assert.deepEqual(ids(optimizeWholeTrip([approved])), [[1,2]]);
});

test('Learn explains the actual attempted positions and deduplicates reviewed venue IDs', async () => {
  const { skippedVisits } = await import('../src/modules/itineraries/services/whole-trip.service');
  const input = sample(1,[1],[1,2,3,4],130,d => {
    for (const c of d.candidates) if ([1,4].includes(c.id)) c.physicalVenueId = 1;
  });
  const [trial] = optimizeWholeTrip([input]);
  assert.deepEqual(trial.order.map(s=>s.id),[1]);
  const skipped = skippedVisits(input,[[1],[3]],0,trial,false,650);
  assert.deepEqual(skipped.map(s=>s.id),[2,3]);
  assert.match(skipped[0].reason,/2 positions.*60 min visit.*priority 2.*10:50/);
  assert.equal(skipped[1].reason,'Scheduled on Day 2.');
  assert.equal(skippedVisits(input,[[1],[],[3]],0,trial,false,650)[1].reason,'Scheduled on Day 3.');
});

test('explain-all names missing road legs without relaxing eligibility or changing Smart Add defaults', () => {
  const {day} = sample(1,[],[7],300).context;
  const normal = dailyRoadEligibility(day,null);
  const detailed = dailyRoadEligibility(day,null,undefined,false,true,true);
  assert.deepEqual(normal.eligible,detailed.eligible);
  assert.equal(normal.ineligible[0].reason,'Road travel is unavailable.');
  assert.match(detailed.ineligible[0].reason,/from start to h7/);
  const roads = {refs:['start','h7','end'],matrix:[[[0,0],[50,40],[10,5]],[[50,40],[0,0],[50,40]],[[10,5],[50,40],[0,0]]]} as any;
  assert.match(dailyRoadEligibility(day,roads,undefined,false,true,true).ineligible[0].reason,/90 min.*75 km/);
});

test('recorded venue opening stays distinct from the pickup-constrained arrival window', async () => {
  const { recordedVenueHours } = await import('../src/modules/itineraries/services/whole-trip.service');
  const {context} = sample(1,[],[26],360,day=>{
    day.start = 585;
    day.candidates[0].windows = [{start:300,end:750},{start:960,end:1320}];
  });
  assert.equal(context.eligible[0].windows[0].start,585);
  assert.deepEqual(recordedVenueHours(context.day,26),{date:'2027-01-10',source:'official',
    windows:[{start:300,end:750},{start:960,end:1320}]});
});

test('a blocked saved admission is named instead of being attributed to other candidates', () => {
  const day = sample(1,[1],[1,2],300,d=>{d.candidates[0].hours='admission-unverified';});
  const [result]=optimizeWholeTrip([day]);
  assert.match(result.reason!,/saved visit Temple 1.*admission/);
});

test('Learn includes stops excluded before routing without expanding the road matrix', async () => {
  const {skippedVisits}=await import('../src/modules/itineraries/services/whole-trip.service');
  const input=sample(2,[1],[1],240);
  input.context.day.skippedBeforeRouting=[{id:2,name:'Park',reason:'A valid map pin is needed.'}];
  const trial=optimizeWholeTrip([input])[0];
  assert.deepEqual(skippedVisits(input,[[],[1]],1,trial,false,760),input.context.day.skippedBeforeRouting);
  assert.deepEqual(input.context.roads?.refs,['start','h1','end']);
});

test('a two-way exchange must unlock an additional visit and respect locks on either day', () => {
  const durations = (d: SavedDay) => {
    for(const c of d.candidates) c.duration = c.id === 1 ? 90 : 45;
  };
  const a = sample(1,[1],[1,2,3],157,durations);
  const b = sample(2,[2],[1,2],157,durations);
  const run = () => ids(optimizeWholeTrip([a,b])).map(day => day.sort());
  assert.deepEqual(run(),[[2,3],[1]]);
  assert.deepEqual(run(),[[2,3],[1]]);
  assert.deepEqual(ids(optimizeWholeTrip([a,b],{onlyAdd:true})),[[1],[2]]);
  a.lockedIds=[1];
  assert.deepEqual(run(),[[1],[2]]);
  a.lockedIds=[];
  b.lockedIds=[2];
  assert.deepEqual(run(),[[1],[2]]);
  b.lockedIds=[];
  b.protectedReason='Manual selection';
  assert.deepEqual(run(),[[1],[2]]);
  assert.deepEqual(ids(optimizeWholeTrip([sample(1,[1],[1,2],157,durations),
    sample(2,[2],[1,2],157,durations)])),[[1],[2]]);
});

test('a late estimate with unchanged order needs a measured fit and a movable visit', () => {
  const day = sample(1,[1],[1],180,d => { d.saved.arrival=d.deadline; });
  const retimed = optimizeWholeTrip([day])[0].validation;
  assert.ok(retimed?.proposed && retimed.proposed.arrival <= retimed.policy.target);
  day.lockedIds=[1];
  assert.equal(optimizeWholeTrip([day])[0].validation,undefined);
  day.lockedIds=[];
  day.context.day.saved.arrival=600;
  assert.equal(optimizeWholeTrip([day])[0].validation,undefined);
});

test('equivalent exchanges move the trial addition before displacing a second saved visit', () => {
  const durations = (d: SavedDay) => {
    for (const c of d.candidates) c.duration = c.id === 1 ? 90 : 45;
  };
  const a = sample(1,[1],[1,2,3,4],157,durations);
  const original = sample(2,[2],[1,2,4],200,durations);
  const trial = sample(2,[2,4],[1,2,4],200,durations);
  const result = planPass([a,trial],{},[a,original]);
  assert.deepEqual(ids(result).map(day => day.sort()),[[3,4],[1,2]]);
});
