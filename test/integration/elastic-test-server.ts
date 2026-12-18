import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../src/prisma.service';
import { SmartAddController } from '../../src/modules/itineraries/smart-add.controller';
import { SmartAddService } from '../../src/modules/itineraries/services/smart-add.service';
import { DailyOptimizationContextService } from '../../src/modules/itineraries/services/daily-optimization-context';
import { TripAdvisorContextService } from '../../src/modules/itineraries/services/trip-advisor-context';
import { ItineraryApprovalService } from '../../src/modules/itineraries/services/itinerary-approval.service';
import { ItineraryAccessService } from '../../src/modules/itineraries/services/itinerary-access.service';
import { HotspotEngineService } from '../../src/modules/itineraries/engines/hotspot-engine.service';
import { DestinationIntelligenceService } from '../../src/modules/itineraries/services/destination-intelligence.service';
import { SightseeingTemplatesService } from '../../src/modules/itineraries/services/sightseeing-templates.service';
import { RouteVehicleRestrictionService } from '../../src/modules/route-vehicle-restrictions/route-vehicle-restriction.service';
import { readSelection } from '../../src/modules/itineraries/services/hotspot-selection-evidence';
import { readApprovedRebuildRows } from '../../src/modules/itineraries/engines/helpers/approved-hotspot-rebuild';

const url = new URL(process.env.DATABASE_URL ?? '');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, '33389');
assert.equal(url.pathname, '/elastic_v3_qa');
Object.assign(process.env, { BASE_URL: 'http://127.0.0.1:4185', LISTEN_HOST: '127.0.0.1', NODE_ENV: 'development',
  ITINERARY_SMART_ADD_ENABLED: 'true', ITINERARY_SMART_STAY_V2_ENABLED: 'true', ITINERARY_SMART_SWAPS_ENABLED: 'true',
  ITINERARY_ELASTIC_SMART_ADD_ENABLED: 'true', ITINERARY_ELASTIC_AI_MODE: 'off', OPENAI_API_KEY: '',
  ELASTIC_HOTEL_EARLIEST_MINUTE: '420', ELASTIC_HOTEL_LATEST_CUTOFF_MINUTE: '1200', ELASTIC_HOTEL_MIN_REST_MINUTES: '540',
  ROUTE_OPT_OSRM_TABLE_URL: 'http://127.0.0.1:4187/osrm/table/v1/driving',
  ROUTE_OPT_OSRM_ROUTE_URL: 'http://127.0.0.1:4187/osrm/route/v1/driving', OSRM_BASE_URL: '',
});

const network = global.fetch;
let aiCalls = 0;
global.fetch = (url, init) => {
  const parsed = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
  if (parsed.href === 'https://api.openai.com/v1/responses' && process.env.OPENAI_API_KEY === 'elastic-fake-provider') {
    aiCalls++;
    const input = JSON.parse(String(init?.body));
    const data = JSON.parse(input.input);
    const option = data.options?.find((choice: { optionId: string }) => choice.optionId !== data.defaultOption);
    return Promise.resolve(new Response(JSON.stringify({
      id: 'synthetic-' + randomUUID(), status: 'completed', model: input.model,
      output: [{ type: 'message', content: [{ type: 'output_text',
        text: JSON.stringify(option ? { optionId: option.optionId, reasonCodes: [] } : { proposals: [] }) }] }],
      usage: { input_tokens: 2500, output_tokens: 350 },
    })));
  }
  if (parsed.hostname !== '127.0.0.1' || !['4185', '4187'].includes(parsed.port)) {
    throw new Error('External network is disabled in the Elastic fixture server.');
  }
  return network(url, init);
};
let roadCalls = 0;
let missingRoad = false;
const roadServer = createServer((req, res) => {
  roadCalls++;
  const path = req.url?.split('?')[0] ?? '';
  res.setHeader('content-type', 'application/json');
  const points = path.split('/').at(-1)!.split(';').map(pair => pair.split(',').map(Number));
  if (path.includes('/table/')) {
    res.end(JSON.stringify({ code: 'Ok',
      durations: points.map((_,i) => points.map((__,j) => i === j ? 0 : missingRoad ? null : 360)),
      distances: points.map((_,i) => points.map((__,j) => i === j ? 0 : missingRoad ? null : 2500)) }));
  } else {
    const legs = points.slice(1).map((end,i) => ({ distance: 2500, duration: 360,
      steps: [{ geometry: { type: 'LineString', coordinates: [points[i], end] } }] }));
    res.end(JSON.stringify({ code: 'Ok', routes: [{ legs, geometry: { type: 'LineString', coordinates: points } }] }));
  }
});
roadServer.listen(4187, '127.0.0.1');

const db = new PrismaService();
let injectedFailure = false;
db.$use(async (params, next) => {
  if (injectedFailure && params.model === 'dvi_destination_planning_runs' &&
      params.action === 'create' && params.args.data.kind === 'apply') {
    throw new Error('Synthetic final write failed inside the save transaction.');
  }
  return next(params);
});
const advisor = new TripAdvisorContextService(db);
const contexts = new DailyOptimizationContextService(db, advisor);
const engine = new HotspotEngineService(db);
const intelligence = new DestinationIntelligenceService(db);
const restrictions = new RouteVehicleRestrictionService(db);
const templates = new SightseeingTemplatesService(db, contexts);
const approval = new ItineraryApprovalService(db, engine, intelligence, restrictions, templates);
const smart = new SmartAddService(db, contexts, approval, advisor);
const access = new ItineraryAccessService(db);
Reflect.defineMetadata('design:paramtypes', [SmartAddService, ItineraryAccessService], SmartAddController);

@Module({ controllers: [SmartAddController], providers: [
  { provide: SmartAddService, useValue: smart }, { provide: ItineraryAccessService, useValue: access },
] })
class ElasticQaModule {}

const clock = (hours: number, minutes = 0) => new Date(Date.UTC(1970, 0, 1, hours, minutes));
const future = (day: number, hour = 0) => new Date(Date.UTC(2099, 1, day, hour));
const fixtures = new Map<number, { quote: string; plan: number; routes: number[]; places: number[] }>();
async function seed(conditional = false, gap = false, fourSlots = false) {
  return db.$transaction(async tx => {
    const code = randomUUID().slice(0, 10);
    const city = 'Elastica ' + code;
    const quote = 'ELASTIC-QA-' + code;
    const days = conditional || gap ? 3 : 2;
    const plan = (await tx.dvi_itinerary_plan_details.create({ data: {
      itinerary_quote_ID: quote, itinerary_preference: conditional ? 3 : 2, staff_id: 321, agent_id: 431, status: 1,
      no_of_routes: days, no_of_days: days, no_of_nights: days - 1, arrival_location: city, departure_location: city,
      trip_start_date_and_time: future(1, 8), trip_end_date_and_time: future(days + Number(gap), 18),
      hotel_facilities: '', preferred_hotel_category: '', entry_ticket_required: 1, nationality: 101, total_adult: 2,
    } })).itinerary_plan_ID;
    const latitude = 9 + plan * 0.25;
    const location = await tx.dvi_stored_locations.create({ data: { source_location: city, destination_location: city,
      source_location_city: city, destination_location_city: city, source_location_lattitude: String(latitude),
      source_location_longitude: '77', destination_location_lattitude: String(latitude + 0.12), destination_location_longitude: '77.02',
      status: 1, distance: 5, duration: '00:12:00',
    } });
    const hotel = conditional && await tx.dvi_hotel.create({ data: {
      hotel_name: 'Fixture hotel ' + code, hotel_city: city, hotel_latitude: String(latitude + 0.04),
      hotel_longitude: '77.01', status: 1,
    } });
    if (conditional) await tx.dvi_itinerary_plan_vehicle_details.create({ data: {
      itinerary_plan_id: plan, vehicle_type_id: 1, vehicle_count: 1, status: 1,
    } });
    const places = [];
    for (let i = 1; i <= 20; i++) {
      const place = await tx.dvi_hotspot_place.create({ data: { hotspot_name: 'Elastica Stop ' + String(i).padStart(2, '0'),
        hotspot_location: city, hotspot_to_location: city, hotspot_type: 'museum', hotspot_duration: clock(0, 25),
        hotspot_priority: i, hotspot_latitude: String(latitude + 0.001 * i), hotspot_longitude: String(77.001 + 0.001 * i),
        hotspot_adult_entry_cost: i, status: 1 } });
      const id = place.hotspot_ID;
      places.push(id);
      await tx.dvi_hotspot_timing.createMany({ data: Array.from({ length: 7 }, (_, weekday) => ({
        hotspot_ID: id, hotspot_timing_day: weekday,
        hotspot_start_time: conditional && i === 13 ? clock(7,50) : conditional && i === 14 ? clock(17,40) : clock(8),
        hotspot_end_time: conditional && i === 13 ? clock(8,30) : conditional && i === 14 ? clock(18,15) : clock(19),
        status: 1,
      })) });
    }
    const routes = [];
    for (let day = 1; day <= days; day++) {
      const route = (await tx.dvi_itinerary_route_details.create({ data: { itinerary_plan_ID: plan, location_id: location.location_ID,
        location_name: city, next_visiting_location: city, itinerary_route_date: future(day + Number(gap && day === 3)),
        route_start_time: clock(9), route_end_time: fourSlots ? clock(12, 20) : clock(18), no_of_km: '12.50', status: 1,
        own_transport_confirmed: !conditional, excluded_hotspot_ids: [],
      } })).itinerary_route_ID;
      routes.push(route);
      if (hotel && day < days) await tx.dvi_itinerary_plan_hotel_details.create({ data: {
        itinerary_plan_id: plan, itinerary_route_id: route, hotel_id: hotel.hotel_id, group_type: 1, hotel_required: 1,
        itinerary_route_date: future(day), itinerary_route_location: city, status: 1,
      } });
      for (let i = 0; i < 4; i++) {
        const id = places[(day - 1) * 4 + i];
        await tx.dvi_itinerary_route_hotspot_details.create({ data: { itinerary_plan_ID: plan, itinerary_route_ID: route,
          item_type: 4, hotspot_order: i + 1, hotspot_ID: id, selection_source: 'automatic',
          hotspot_start_time: fourSlots ? clock(9, 14 + 39 * i) : clock(9 + i, 15),
          hotspot_end_time: fourSlots ? clock(9, 39 + 39 * i) : clock(9 + i, 40), status: 1 } });
      }
      await tx.dvi_itinerary_route_hotspot_details.create({ data: { itinerary_plan_ID: plan, itinerary_route_ID: route,
        item_type: day === days ? 7 : 6, hotspot_order: 5,
        hotspot_start_time: clock(fourSlots ? 12 : 13), hotspot_end_time: clock(fourSlots ? 12 : 13), status: 1 } });
    }
    return { quote, plan, routes, places };
  });
}

async function main() {
  const app = await NestFactory.create(ElasticQaModule, { logger: ['error', 'warn'] });
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: 'http://127.0.0.1:4186' });
  app.use(async (req: any, res: any, next: () => void) => {
    const identity = req.headers['x-elastic-fixture-actor'];
    req.user = identity === 'agent' ? { userId: 431, agentId: 431, roleId: 4 }
      : identity === 'other' ? { userId: 322, roleId: 1 } : { userId: 321, roleId: 1, isImpersonating: identity === 'impersonated' };
    try {
      if (req.path === '/fixture/ready') return res.json({ isolated: true });
      if (req.path === '/fixture/seed' && req.method === 'POST') {
        const fixture = await seed(req.query.conditional === 'true', req.query.gap === 'true', req.query.fifo === 'true');
        fixtures.set(fixture.plan, fixture);
        return res.json(fixture);
      }
      const planId = Number(req.query.plan);
      if (req.path === '/fixture/flag' && req.method === 'POST') {
        process.env.ITINERARY_ELASTIC_SMART_ADD_ENABLED = req.query.enabled === 'true' ? 'true' : 'false';
        return res.json({ enabled: process.env.ITINERARY_ELASTIC_SMART_ADD_ENABLED });
      }
      if (req.path === '/fixture/ai' && req.method === 'POST') {
        const mode = req.query.mode === 'assist' ? 'assist' : req.query.mode === 'shadow' ? 'shadow' : 'off';
        process.env.ITINERARY_ELASTIC_AI_MODE = mode;
        process.env.OPENAI_API_KEY = mode === 'off' ? '' : 'elastic-fake-provider';
        return res.json({ mode, aiCalls });
      }
      if (req.path === '/fixture/roads' && req.method === 'POST') {
        missingRoad = req.query.missing === 'true';
        process.env.ROUTE_OPT_OSRM_TABLE_URL = 'http://127.0.0.1:4187/' + (missingRoad ? 'missing' : 'osrm') + '/table/v1/driving';
        process.env.ROUTE_OPT_OSRM_ROUTE_URL = 'http://127.0.0.1:4187/' + (missingRoad ? 'missing' : 'osrm') + '/route/v1/driving';
        return res.json({ missingRoad, roadCalls });
      }
      const fixture = fixtures.get(planId);
      if (req.path === '/fixture/state' && fixture) {
        return res.json({ rows: await readApprovedRebuildRows(db, planId, fixture.routes), roadCalls,
          learn: await readSelection(db, fixture.quote, Number(req.query.day ?? 1)),
          approvals: await db.dvi_elastic_time_approval.findMany({ where: { plan_id: planId }, orderBy: { id: 'asc' } }) });
      }
      if (req.path === '/fixture/expire' && fixture && req.method === 'POST') {
        const preview = await db.dvi_destination_planning_runs.findFirstOrThrow({ where: {
          kind: 'elastic-preview', scope: fixture.quote,
        }, orderBy: { id: 'desc' } });
        const snapshot = preview.snapshot as { response: { expiresAt: string } };
        snapshot.response.expiresAt = new Date(0).toISOString();
        await db.dvi_destination_planning_runs.update({ where: { id: preview.id }, data: { snapshot } });
        return res.json({ expired: true });
      }
      if (req.path === '/fixture/fail-save' && fixture && req.method === 'POST') {
        injectedFailure = req.query.enabled === 'true';
        return res.json({ enabled: injectedFailure });
      }
      next();
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Synthetic fixture failed.' });
    }
  });
  await app.listen(4185, '127.0.0.1');
  console.log('Elastic QA ready on 127.0.0.1:4185');
}

main().catch(error => { console.error(error); process.exitCode = 1; roadServer.close(); });
