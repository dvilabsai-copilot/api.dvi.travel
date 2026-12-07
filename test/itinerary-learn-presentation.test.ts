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
