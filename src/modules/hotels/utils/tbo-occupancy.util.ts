import type { PrismaService } from '../../../prisma.service';

export type TboRoomOccupancy = {
  adults: number;
  children: number;
  childrenAges?: number[];
  childWithBedIndices?: number[];
};

export const DEFAULT_TBO_CHILD_AGE = 5;

export const hasTboChildWithBed = (rooms?: readonly TboRoomOccupancy[]): boolean =>
  Array.isArray(rooms) && rooms.some((room) => Boolean(room?.childWithBedIndices?.length));

export const toTboSupplierOccupancy = (room: TboRoomOccupancy): TboRoomOccupancy => {
  const withBed = room.childWithBedIndices ?? [];
  return {
    adults: room.adults + withBed.length,
    children: room.children - withBed.length,
    childrenAges: room.childrenAges?.filter((_, index) => !withBed.includes(index)),
  };
};

export const tboRoomingKey = (rooms?: readonly TboRoomOccupancy[]): string | undefined =>
  Array.isArray(rooms) ? JSON.stringify(rooms.map((room) => [
    room?.adults, room?.children, room?.childrenAges ?? [], room?.childWithBedIndices ?? [],
  ])) : undefined;

/**
 * Resolve the saved traveller ages exactly once per child. Missing or invalid
 * ages keep the existing TBO default (5) instead of becoming age 0 through
 * Number(null).
 */
export const resolveSavedTboChildAges = (
  travellers: Array<{ traveller_age?: unknown }> = [],
  childCount: number,
): number[] => Array.from({ length: Math.max(0, Math.trunc(Number(childCount) || 0)) }, (_, index) => {
  const rawAge = travellers[index]?.traveller_age;
  const ageText = String(rawAge ?? '').trim();
  const parsedAge = ageText === '' ? Number.NaN : Number(rawAge);
  const age = Math.trunc(parsedAge);
  return Number.isFinite(age) && age >= 0 && age <= 11
    ? age
    : DEFAULT_TBO_CHILD_AGE;
});

/**
 * TBO search allocates adults and children evenly across rooms and applies
 * child ages in traveller order. Hold Book requests must use this same
 * allocation so their PaxRooms match the search that produced the rate.
 */
export const distributeTboSearchOccupancies = (
  roomCount: number,
  adultCount: number,
  childCount: number,
  childAges: number[] = [],
): TboRoomOccupancy[] => {
  const rooms = Math.max(Math.trunc(Number(roomCount) || 1), 1);
  let adultsLeft = Math.max(Math.trunc(Number(adultCount) || 0), 0);
  let childrenLeft = Math.max(Math.trunc(Number(childCount) || 0), 0);
  let childAgeIndex = 0;

  return Array.from({ length: rooms }, (_, index) => {
    const roomsLeft = rooms - index;
    const adults = Math.ceil(adultsLeft / roomsLeft);
    const children = Math.ceil(childrenLeft / roomsLeft);
    const ages = childAges.slice(childAgeIndex, childAgeIndex + children);
    adultsLeft -= adults;
    childrenLeft -= children;
    childAgeIndex += children;

    return {
      adults,
      children,
      childrenAges: ages.length > 0 ? ages : undefined,
    };
  });
};

/** Split validated occupancies using a caller-provided supplier request limit. */
export const splitTboRoomOccupancies = (
  occupancies: readonly TboRoomOccupancy[],
  maxRoomsPerRequest: number,
): TboRoomOccupancy[][] => {
  if (!Number.isSafeInteger(maxRoomsPerRequest) || maxRoomsPerRequest < 1) {
    throw new RangeError('Invalid supplier room limit');
  }

  if (!Array.isArray(occupancies) || occupancies.length === 0) {
    throw new RangeError('Room occupancies are required');
  }

  const batches: TboRoomOccupancy[][] = [];
  for (let index = 0; index < occupancies.length; index += maxRoomsPerRequest) {
    batches.push(
      occupancies.slice(index, index + maxRoomsPerRequest).map((room) => ({
        ...room,
        childrenAges: room.childrenAges ? [...room.childrenAges] : undefined,
      })),
    );
  }
  return batches;
};

export type TboRoomBatch = {
  batchIndex: number;
  startRoomIndex: number;
  roomCount: number;
  guestCount: number;
  occupancies: TboRoomOccupancy[];
};

export const buildTboRoomBatches = (
  occupancies: readonly TboRoomOccupancy[],
  maxRoomsPerRequest: number,
): TboRoomBatch[] => {
  const groups = splitTboRoomOccupancies(
    occupancies,
    maxRoomsPerRequest,
  );

  let startRoomIndex = 0;

  return groups.map((group, batchIndex) => {
    const batch: TboRoomBatch = {
      batchIndex,
      startRoomIndex,
      roomCount: group.length,
      guestCount: group.reduce(
        (sum, room) => sum + room.adults + room.children,
        0,
      ),
      occupancies: group,
    };

    startRoomIndex += group.length;
    return batch;
  });
};

export async function loadSavedTboRooming(
  prisma: Pick<PrismaService, 'dvi_itinerary_traveller_details'>,
  planId: number,
  roomCount: number,
  adultCount: number,
  childCount: number,
): Promise<{
  occupancies?: Array<TboRoomOccupancy & { childrenAges: number[] }>;
  childAges: number[];
}> {
  const travellers = await prisma.dvi_itinerary_traveller_details.findMany({
    where: {
      itinerary_plan_ID: planId,
      traveller_type: { in: [1, 2] },
      deleted: 0,
    },
    orderBy: [{ room_id: 'asc' }, { traveller_details_ID: 'asc' }],
    select: {
      room_id: true,
      traveller_type: true,
      traveller_age: true,
      child_bed_type: true,
    },
  });

  const resolveChildAge = (traveller: (typeof travellers)[number]): number => {
    const ageText = String(traveller.traveller_age ?? '').trim();
    const age = ageText === '' ? Number.NaN : Number(ageText);
    return Number.isFinite(age) && age >= 0 && age <= 11 ? Math.trunc(age) : 5;
  };
  const childAges = travellers
    .filter((traveller) => Number(traveller.traveller_type) === 2)
    .map(resolveChildAge);

  // Multi-batch requests must use the child's recorded age, not the legacy
  // default. A fabricated age changes the supplier occupancy/quote.
  const hasExactChildAges = travellers.every((traveller) => {
    if (Number(traveller.traveller_type) !== 2) return true;
    const raw = String(traveller.traveller_age ?? '').trim();
    const age = Number(raw);
    return /^\d+$/.test(raw) && Number.isInteger(age) && age >= 0 && age <= 11;
  });

  const rooms = Math.max(Math.trunc(Number(roomCount) || 1), 1);
  const byRoom = new Map<number, { adults: number; childrenAges: number[]; childWithBedIndices: number[] }>();
  for (const traveller of travellers) {
    const roomIdValue = Number(traveller.room_id);
    const roomId = Number.isInteger(roomIdValue) && roomIdValue > 0 ? roomIdValue : 1;
    if (!byRoom.has(roomId)) byRoom.set(roomId, { adults: 0, childrenAges: [], childWithBedIndices: [] });
    const occupancy = byRoom.get(roomId)!;
    if (Number(traveller.traveller_type) === 1) {
      occupancy.adults += 1;
    } else if (Number(traveller.traveller_type) === 2) {
      if (Number(traveller.child_bed_type) === 2) {
        occupancy.childWithBedIndices.push(occupancy.childrenAges.length);
      }
      occupancy.childrenAges.push(resolveChildAge(traveller));
    }
  }

  const occupancies = Array.from({ length: rooms }, (_, index) => {
    const room = byRoom.get(index + 1) || { adults: 0, childrenAges: [], childWithBedIndices: [] };
    return {
      adults: room.adults,
      children: room.childrenAges.length,
      childrenAges: [...room.childrenAges],
      ...(room.childWithBedIndices.length ? { childWithBedIndices: room.childWithBedIndices } : {}),
    };
  });
  const validRooming =
    (rooms <= 6 || hasExactChildAges) &&
    travellers.length === Math.max(Number(adultCount) || 0, 0) + Math.max(Number(childCount) || 0, 0) &&
    byRoom.size <= rooms &&
    occupancies.every((room) => room.adults > 0) &&
    occupancies.reduce((total, room) => total + room.adults, 0) === Number(adultCount) &&
    occupancies.reduce((total, room) => total + room.children, 0) === Number(childCount);

  return {
    occupancies: validRooming ? occupancies : undefined,
    childAges,
  };
}
