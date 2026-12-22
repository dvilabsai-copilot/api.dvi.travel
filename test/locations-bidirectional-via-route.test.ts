import assert from 'node:assert/strict';
import test from 'node:test';
import { LocationsService } from '../src/modules/locations/locations.service';

const outward = {
  location_ID: 1n,
  source_location: 'A',
  destination_location: 'B',
  source_location_lattitude: '12.00',
  source_location_longitude: '77.00',
  destination_location_lattitude: '12.75',
  destination_location_longitude: '77.00',
  distance: 100,
  duration: '4 hours 0 mins',
  status: 1,
  deleted: 0,
};

const returnRoute = {
  ...outward,
  location_ID: 2n,
  source_location: 'B',
  destination_location: 'A',
  source_location_lattitude:
    outward.destination_location_lattitude,
  destination_location_lattitude:
    outward.source_location_lattitude,
};

const payload = {
  via_route_location: 'X',
  via_route_location_lattitude: '12.25',
  via_route_location_longitude: '77.00',
  distance_from_source_location: '29',
  duration_from_source_location: '30 mins',
};

type RouteRow = typeof outward;
type WhereInput = Record<string, unknown>;

type ViaRow = Record<string, unknown> & {
  location_id: bigint;
  via_route_location_ID: bigint;
};

function setup(
  routes: RouteRow[] = [
    { ...outward },
    { ...returnRoute },
  ],
  failAtLocationId?: bigint,
) {
  const vias: ViaRow[] = [];

  const matches = (
    row: object,
    where: WhereInput,
  ): boolean =>
    Object.entries(where).every(
      ([key, value]) =>
        (row as Record<string, unknown>)[key] === value,
    );

  const db = {
    dvi_stored_locations: {
      findFirst: async ({
        where,
      }: {
        where: WhereInput;
      }) =>
        routes.find((row) => matches(row, where)),

      findMany: async ({
        where,
        take,
      }: {
        where: WhereInput;
        take?: number;
      }) => {
        const result = routes
          .filter((row) => matches(row, where))
          .sort((a, b) => {
            if (a.status !== b.status) {
              return b.status - a.status;
            }

            return a.location_ID < b.location_ID
              ? -1
              : a.location_ID > b.location_ID
                ? 1
                : 0;
          });

        return take === undefined
          ? result
          : result.slice(0, take);
      },

      create: async ({
        data,
      }: {
        data: Omit<RouteRow, 'location_ID'>;
      }) => {
        const nextId =
          routes.reduce(
            (max, row) =>
              row.location_ID > max
                ? row.location_ID
                : max,
            0n,
          ) + 1n;

        const row: RouteRow = {
          ...data,
          location_ID: nextId,
        };

        routes.push(row);
        return row;
      },
    },

    dvi_stored_location_via_routes: {
      findFirst: async ({
        where,
      }: {
        where: WhereInput;
      }) =>
        vias.find((row) => matches(row, where)),

      create: async ({
        data,
      }: {
        data: Record<string, unknown> & {
          location_id: bigint;
        };
      }) => {
        if (data.location_id === failAtLocationId) {
          throw new Error('via write failed');
        }

        const row: ViaRow = {
          ...data,
          via_route_location_ID:
            BigInt(vias.length + 1),
        };

        vias.push(row);
        return row;
      },
    },

    $queryRawUnsafe: async (
      _sql: string,
      id: string | number | bigint,
    ) =>
      vias.filter(
        (row) => row.location_id === BigInt(id),
      ),

    $transaction: async <T,>(
      operation: (client: unknown) => Promise<T>,
      options: { isolationLevel: string },
    ): Promise<T> => {
      assert.equal(
        options.isolationLevel,
        'Serializable',
      );

      const routeCount = routes.length;
      const viaCount = vias.length;

      try {
        return await operation(db);
      } catch (error) {
        routes.splice(routeCount);
        vias.splice(viaCount);
        throw error;
      }
    },
  };

  return {
    service: new LocationsService(
      db as unknown as ConstructorParameters<
        typeof LocationsService
      >[0],
    ),
    routes,
    vias,
  };
}

test('one via stop is saved under each direction with its own distance and ID', async () => {
  const { service, vias } = setup();

  const saved = await service.addViaRoute(1, payload);

  await service.addViaRoute(1, payload);
  await service.addViaRoute(2, payload);

  assert.equal(saved.data.length, 1);
  assert.equal(vias.length, 2);

  assert.deepEqual(
    vias.map((row) => row.location_id),
    [1n, 2n],
  );

  assert.notEqual(
    vias[0].via_route_location_ID,
    vias[1].via_route_location_ID,
  );

  assert.equal(
    vias[0].distance_from_source_to_via_route,
    '29',
  );

  assert.equal(
    vias[0].duration_from_source_to_via_route,
    '30 mins',
  );

  assert.equal(
    vias[1].distance_from_source_to_via_route,
    '55.597463',
  );

  assert.equal(
    vias[1].duration_from_source_to_via_route,
    '2 hours 13 mins',
  );
});

test('re-adding a saved stop repairs a missing counterpart and preserves existing data', async () => {
  const { service, vias } = setup();

  const saved = {
    ...payload,
    via_route_location_city: 'Saved city',
  };

  await service.addViaRoute(1, saved);

  const previous = vias.pop();
  assert.ok(previous);

  await service.addViaRoute(1, {
    ...payload,
    via_route_location_city: 'Different city',
  });

  assert.equal(vias.length, 2);

  assert.deepEqual(
    vias[1].via_route_location_city,
    previous.via_route_location_city,
  );

  assert.deepEqual(
    vias[0].via_route_location_city,
    saved.via_route_location_city,
  );
});

test('a missing return route is created with swapped endpoints and the base route distance', async () => {
  const { service, routes, vias } = setup([
    { ...outward },
  ]);

  await service.addViaRoute(1, payload);

  assert.equal(routes[1].source_location, 'B');
  assert.equal(routes[1].destination_location, 'A');

  assert.equal(
    routes[1].source_location_lattitude,
    outward.destination_location_lattitude,
  );

  assert.equal(routes[1].distance, outward.distance);

  assert.deepEqual(
    vias.map((row) => row.location_id),
    [1n, 2n],
  );
});

test('a same-location route saves one stop, and an empty via name creates nothing', async () => {
  const { service, vias } = setup([
    {
      ...outward,
      destination_location: 'A',
    },
  ]);

  await assert.rejects(
    () =>
      service.addViaRoute(1, {
        via_route_location: ' ',
      }),
    /is required/,
  );

  await service.addViaRoute(1, {
    via_route_location: 'X',
  });

  assert.equal(vias.length, 1);

  assert.equal(
    vias[0].distance_from_source_to_via_route,
    '',
  );
});

test('a failed return write leaves no forward stop or newly created return route', async () => {
  const { service, routes, vias } = setup(
    [{ ...outward }],
    2n,
  );

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /via write failed/,
  );

  assert.equal(routes.length, 1);
  assert.equal(vias.length, 0);
});

test('identical active return routes reuse the lowest existing route ID', async () => {
  const { service, routes, vias } = setup([
    { ...outward },
    { ...returnRoute, location_ID: 3n },
    { ...returnRoute },
  ]);

  await service.addViaRoute(1, payload);
  await service.addViaRoute(1, payload);
  await service.addViaRoute(2, payload);

  assert.equal(routes.length, 3);
  assert.equal(vias.length, 2);

  assert.deepEqual(
    vias.map((row) => row.location_id),
    [1n, 2n],
  );
});

test('return routes with different distances remain ambiguous', async () => {
  const { service, vias } = setup([
    { ...outward },
    { ...returnRoute },
    {
      ...returnRoute,
      location_ID: 3n,
      distance: 150,
    },
  ]);

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /ambiguous/,
  );

  assert.equal(vias.length, 0);
});

test('return routes with different coordinates remain ambiguous', async () => {
  const { service, vias } = setup([
    { ...outward },
    { ...returnRoute },
    {
      ...returnRoute,
      location_ID: 3n,
      source_location_lattitude: '13.00',
    },
  ]);

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /ambiguous/,
  );

  assert.equal(vias.length, 0);
});

test('all active return routes are checked before selecting an identical route', async () => {
  const { service, vias } = setup([
    { ...outward },
    { ...returnRoute },
    {
      ...returnRoute,
      location_ID: 3n,
    },
    {
      ...returnRoute,
      location_ID: 4n,
      distance: 200,
    },
  ]);

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /ambiguous/,
  );

  assert.equal(vias.length, 0);
});

test('an inactive return route remains rejected', async () => {
  const { service, routes, vias } = setup([
    { ...outward },
    {
      ...returnRoute,
      status: 0,
    },
  ]);

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /inactive or ambiguous/,
  );

  assert.equal(routes.length, 2);
  assert.equal(vias.length, 0);
});

test('one active return route is reused when another is inactive', async () => {
  const { service, routes, vias } = setup([
    { ...outward },
    { ...returnRoute },
    {
      ...returnRoute,
      location_ID: 3n,
      status: 0,
    },
  ]);

  await service.addViaRoute(1, payload);

  assert.equal(routes.length, 3);
  assert.equal(vias.length, 2);

  assert.deepEqual(
    vias.map((row) => row.location_id),
    [1n, 2n],
  );
});

test('equivalent reverse routes prefer the unique matching forward duration', async () => {
  const { service, routes, vias } = setup([
    { ...outward },
    {
      ...returnRoute,
      duration: '4 hours 3 mins',
    },
    {
      ...returnRoute,
      location_ID: 3n,
      duration: outward.duration,
    },
  ]);

  await service.addViaRoute(1, payload);
  await service.addViaRoute(1, payload);

  assert.equal(routes.length, 3);
  assert.equal(vias.length, 2);

  assert.deepEqual(
    vias.map((row) => row.location_id),
    [1n, 3n],
  );
});

test('different reverse durations without a matching forward duration remain ambiguous', async () => {
  const { service, vias } = setup([
    { ...outward },
    {
      ...returnRoute,
      duration: '4 hours 3 mins',
    },
    {
      ...returnRoute,
      location_ID: 3n,
      duration: '4 hours 6 mins',
    },
  ]);

  await assert.rejects(
    () => service.addViaRoute(1, payload),
    /ambiguous/,
  );

  assert.equal(vias.length, 0);
});
