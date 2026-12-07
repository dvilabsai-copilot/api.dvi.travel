import { strict as assert } from 'node:assert';
import test from 'node:test';
import { ItineraryScenarioSourceService } from '../src/modules/itineraries/itinerary-scenario-source.service';

test('Learn formats saved decisions in IST and lists each schedule in travel order', async () => {
  const first = { id: 1, day: 1, position: 2, kind: 'visit', name: 'Garden', priority: 2, fixed: false, start: 600, end: 630 };
  const last = { id: 2, day: 1, position: 1, kind: 'visit', name: 'Museum', priority: 1, fixed: false, start: 720, end: 780 };
  const service = new ItineraryScenarioSourceService({
    dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_plan_ID: 7, itinerary_quote_ID: 'QA-LEARN' }) },
    dvi_destination_planning_runs: { findMany: async () => [{
      id: 15, kind: 'apply', created_at: new Date('2026-12-07T13:30:00.000Z'), request: { automatic: { source: 'reuse' } },
      result: { learn: [{ day: 1, date: '2026-12-15', before: [last], after: [last, first], changes: [
        { id: 1, type: 'added', name: 'Garden', previous: null, current: first, reason: 'Fits the opening hours.' },
      ], excluded: [], warnings: [], travel: { before: { km: 4, minutes: 8 }, after: { km: 6, minutes: 12 }, basis: 'Current directional road matrix' } }] },
    }] },
  } as any);
  const { markdown } = await service.getScenarioMarkdown('QA-LEARN', 1);
  assert.match(markdown, /7:00 pm IST.*Revalidated saved plan/);
  assert.match(markdown, /1 added/);
  assert.match(markdown, /4.0 km \/ 8 min before.*6.0 km \/ 12 min after/);
  assert.match(markdown, /Final schedule\*\*\n- 10:00.*Garden.*\n- 12:00.*Museum/);
});

test('Learn shows the recorded DVi proposal and the AI timeline even when the quote was kept', async () => {
  const saved = { id: 1, position: 1, kind: 'visit', name: 'Garden', priority: 1, fixed: false, start: 600, end: 630 };
  const stop = (id: number, name: string) => ({ id, name, kind: 'visit', departPrevious: 560, arrive: 575, start: 600, end: 630 });
  const proposed = { stops: [stop(2, 'Museum')], road: { km: 8.5, minutes: 10 } };
  const rules = { stops: [stop(1, 'Garden')], road: { km: 8, minutes: 10 } };
  const service = new ItineraryScenarioSourceService({
    dvi_itinerary_plan_details: { findFirst: async () => ({ itinerary_plan_ID: 7, itinerary_quote_ID: 'QA-LEARN' }) },
    dvi_destination_planning_runs: {
      findMany: async () => [{
        id: 18, kind: 'auto-noop', created_at: new Date('2026-12-08T12:00:00.000Z'),
        request: { automatic: { source: 'ai' }, draft: { kind: 'stay', id: 17 } },
        result: {
          days: [{ day: 1, date: '2026-12-18', before: [saved], after: [saved], changes: [], excluded: [], warnings: [] }],
          comparison: { reason: 'Estimated driving time ties and the proposal increases driving distance.',
            days: [{ day: 1, proposed, savedRoad: rules.road }] },
        },
      }],
      findFirst: async (query: any) => {
        assert.deepEqual(query.where, { id: 17, scope: 'QA-LEARN', kind: 'stay' });
        return { result: { days: [], rulesProposal: [{ day: 1, proposed: rules }] }, snapshot: { days: [] } };
      },
    },
  } as any);
  const response = await service.getScenarioMarkdown('QA-LEARN', 1);
  assert.equal(response.comparison?.decisionId, 18);
  assert.equal(response.comparison?.saved, false);
  assert.equal(response.comparison?.days[0].rules, true);
  assert.equal(response.comparison?.days[0].baseline.stops.at(-1)?.name, 'Garden');
  assert.equal(response.comparison?.days[0].reviewed.stops.at(-1)?.name, 'Museum');
  assert.equal(response.comparison?.after?.km, 8.5);
  assert.match(response.comparison?.reason ?? '', /increases driving distance/);
  assert.match(response.markdown, /No change/);
});
