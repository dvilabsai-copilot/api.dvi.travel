import type { PrismaService } from '../../../prisma.service';

type Row = Record<string, unknown>;
const asRow = (value: unknown): Row =>
  value && typeof value === 'object' ? value as Row : {};
const text = (value: unknown): string => String(value ?? '').trim();
const oyoPattern = /(?:^|[^a-z0-9])o[.\s-]*y[.\s-]*o(?=$|[^a-z])/i;

export function isOyoHotel(value: unknown): boolean {
  const row = asRow(value);
  const names = [row.hotelName, row.hotel_name, row.name,
    row.brandName, row.brand_name, row.chainName, row.chain_name,
    row.brand, row.chain, asRow(row.brand).name, asRow(row.chain).name];
  return names.some(name => typeof name === 'string' && oyoPattern.test(name.normalize('NFKC')))
    || (Array.isArray(row.rateOptions) && row.rateOptions.some(option => {
      const rate = asRow(option);
      return [rate.hotelName, rate.hotel_name, rate.brandName, rate.chainName,
        rate.brand_name, rate.chain_name, rate.brand, rate.chain,
        asRow(rate.brand).name, asRow(rate.chain).name]
        .some(name => typeof name === 'string' && oyoPattern.test(name.normalize('NFKC')));
    }));
}

export async function readOyoBlockSetting(prisma: PrismaService): Promise<boolean> {
  const row = await prisma.dvi_global_settings.findFirst({
    where: { deleted: 0 },
    orderBy: { global_settings_ID: 'asc' },
    select: { block_oyo_hotels: true },
  });
  return row?.block_oyo_hotels === true;
}

function key(provider: string, code: unknown): string[] {
  const value = text(code);
  return provider && value && value !== '0' ? [`${provider}|${value}`] : [];
}

function localKey(id: unknown): string[] {
  const n = Number(id);
  return Number.isSafeInteger(n) && n > 0 ? key('local', n) : [];
}

function hotelKeys(value: unknown): string[] {
  const row = asRow(value);
  const raw = text(row.provider ?? row.hotel_provider).toLowerCase();
  const provider = raw === 'vsr' ? 'tbo' : raw === 'ax' ? 'axisrooms' : raw;
  return [
    ...localKey(row.canonicalHotelId ?? row.hotel_id),
    ...(['offline', 'axisrooms', 'staah'].includes(provider)
      ? localKey(row.hotelId) : []),
    ...key(provider, row.providerHotelCode),
    ...key(provider, row.hotelCode ?? row.hotel_code),
  ];
}

function masterKeys(value: unknown): string[] {
  const row = asRow(value);
  return [
    ...localKey(row.hotel_id), ...key('tbo', row.tbo_hotel_code),
    ...key('resavenue', row.resavenue_hotel_code),
    ...key('offline', row.hotel_code), ...key('hobse', row.hotel_code),
    ...key('axisrooms', row.axisrooms_property_id), ...key('staah', row.staah_property_id),
  ];
}

export async function filterOyoHotels<T>(
  prisma: PrismaService, hotels: T[], enabled?: boolean,
): Promise<T[]> {
  if (hotels.length === 0 || !(enabled ?? await readOyoBlockSetting(prisma))) return hotels;

  const keys = new Set(hotels.flatMap(hotelKeys));
  const codes = (provider: string) => [...keys]
    .filter(value => value.startsWith(`${provider}|`))
    .map(value => value.slice(provider.length + 1));
  const blocked = new Set(hotels.filter(isOyoHotel).flatMap(hotelKeys));

  // Use existing hotel master mappings, not client-submitted names alone.
  const masters = keys.size ? await prisma.dvi_hotel.findMany({
      where: { OR: [
        { hotel_id: { in: codes('local').map(Number) } },
        { hotel_code: { in: [...codes('offline'), ...codes('hobse')] } },
        { tbo_hotel_code: { in: codes('tbo') } },
        { resavenue_hotel_code: { in: codes('resavenue') } },
        { axisrooms_property_id: { in: codes('axisrooms') } },
        { staah_property_id: { in: codes('staah') } },
      ] },
      select: { hotel_id: true, hotel_name: true, hotel_code: true,
        tbo_hotel_code: true, resavenue_hotel_code: true,
        axisrooms_property_id: true, staah_property_id: true },
    }) : [];
  const tboCodes = [...new Set([...codes('tbo'), ...masters.map(master => text(master.tbo_hotel_code)).filter(Boolean)])];
  const tboMasters = tboCodes.length ? await prisma.tbo_hotel_master.findMany({
    where: { tbo_hotel_code: { in: tboCodes } },
    select: { tbo_hotel_code: true, hotel_name: true },
  }) : [];

  for (const master of tboMasters) {
    if (isOyoHotel(master)) key('tbo', master.tbo_hotel_code).forEach(k => blocked.add(k));
  }
  for (const master of masters) {
    if (isOyoHotel(master)) masterKeys(master).forEach(k => blocked.add(k));
  }
  // Propagate an identified OYO property's aliases across linked providers.
  let size: number;
  do {
    size = blocked.size;
    for (const master of masters) {
      const aliases = masterKeys(master);
      if (aliases.some(k => blocked.has(k))) aliases.forEach(k => blocked.add(k));
    }
  } while (blocked.size !== size);

  return hotels.filter(hotel => !isOyoHotel(hotel) && !hotelKeys(hotel).some(k => blocked.has(k)));
}

export function filterOyoHotelsByRoute<T>(prisma: PrismaService, rows: Map<number, T[]>, enabled?: boolean): Promise<Map<number, T[]>>;
export function filterOyoHotelsByRoute<T>(prisma: PrismaService, rows: Map<number, T[] | null>, enabled?: boolean): Promise<Map<number, T[] | null>>;
export async function filterOyoHotelsByRoute<T>(
  prisma: PrismaService, rows: Map<number, T[] | null>, enabled?: boolean,
): Promise<Map<number, T[] | null>> {
  const active = enabled ?? await readOyoBlockSetting(prisma);
  if (!active) return rows;
  const allowed = new Set(await filterOyoHotels(prisma, [...rows.values()].flatMap(row => row ?? []), true));
  return new Map([...rows].map(([id, row]) => [id, row === null ? null : row.filter(hotel => allowed.has(hotel))]));
}
