import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoVehicleDraftChainEligible, hasNoVehicleInDraftChain } from '../src/modules/itineraries/utils/no-vehicle-draft-chain.util';
const root = { itinerary_plan_ID: 11, itinerary_quote_ID: 'Q11', continuation_root_quote_ID: null, continued_from_plan_ID: 0, agent_id: 7, status: 1, quotation_status: 0, deleted: 0 };
const child = { ...root, itinerary_plan_ID: 12, itinerary_quote_ID: 'Q12', continuation_root_quote_ID: 'Q11', continued_from_plan_ID: 11 };
function fixture(plans: any[] = [root, child], standby: number[] = [12], dependency = 0) {
  const empty = { count: async () => 0 };
  return { dvi_itinerary_plan_details: {
    count: async ({where}: any) => plans.filter(p => p.deleted === 0 && where.continued_from_plan_ID.in.includes(p.continued_from_plan_ID) && !where.itinerary_plan_ID.notIn.includes(p.itinerary_plan_ID)).length,
    findUnique: async ({where}: any) => plans.find(p => p.itinerary_plan_ID === where.itinerary_plan_ID) || null,
    findMany: async ({where}: any) => plans.filter(p => p.deleted === 0 && where.OR.some((q: any) => Object.entries(q).every(([k,v]) => p[k] === v))),
  }, dvi_itinerary_route_details: { count: async ({where}: any) => standby.filter(id => typeof where.itinerary_plan_ID === 'number' ? id === where.itinerary_plan_ID : where.itinerary_plan_ID.in.includes(id)).length },
    dvi_confirmed_itinerary_plan_details: { count: async () => dependency }, dvi_hotel_block_request: empty,
    dvi_itinerary_offline_hotel_booking: empty, tbo_hotel_booking_attempt: empty, dvi_accounts_itinerary_details: empty, public_itinerary_links: empty,
  } as any;
}
test('new child and existing unconfirmed linked drafts pass the scope guard', async () => {
  await assertNoVehicleDraftChainEligible(fixture([root]), 11, 7, 'Q11');
  await assertNoVehicleDraftChainEligible(fixture(), 12, 7);
  await assertNoVehicleDraftChainEligible(fixture(), 12, 7, 'Q11');
  await assert.rejects(() => assertNoVehicleDraftChainEligible(fixture(), 11, 7, 'Q11'), /unconfirmed/);
  await assertNoVehicleDraftChainEligible(fixture(), 11, 7);
});
test('confirmation is blocked for either leg when one leg has No Vehicle', async () => {
  assert.equal(await hasNoVehicleInDraftChain(fixture(), 11), true);
  assert.equal(await hasNoVehicleInDraftChain(fixture([root, child], [11]), 12), true);
  assert.equal(await hasNoVehicleInDraftChain(fixture([root, child], []), 12), false);
});
test('confirmed sibling, different agent, published/booking dependency and wrong root are rejected', async () => {
  for (const tx of [fixture([root, {...child, quotation_status: 1}]), fixture([root, {...child, agent_id: 8}]), fixture([root, child], [], 1)]) {
    await assert.rejects(() => assertNoVehicleDraftChainEligible(tx, 11, 7), /unconfirmed/);
  }
  await assert.rejects(() => assertNoVehicleDraftChainEligible(fixture(), 11, 7, 'OTHER'), /unconfirmed/);
});
test('missing parent, disconnected or forked chain cannot be enabled', async () => {
  await assert.rejects(() => assertNoVehicleDraftChainEligible(fixture([child]), 12, 7), /unconfirmed/);
  await assert.rejects(() => assertNoVehicleDraftChainEligible(fixture([root, {...child, continued_from_plan_ID: 99}]), 11, 7), /unconfirmed/);
  await assert.rejects(() => assertNoVehicleDraftChainEligible(fixture([root, child, {...child, itinerary_plan_ID: 13, itinerary_quote_ID: 'Q13'}]), 11, 7), /unconfirmed/);
});
