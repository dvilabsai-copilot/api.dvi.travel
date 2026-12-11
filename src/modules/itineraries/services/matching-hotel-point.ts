import type { Prisma } from '@prisma/client';
import { tripPoint } from './trip-advisor-road';

export async function matchingHotelPoint(db: Prisma.TransactionClient, hotelId: number | null, routeCity: string) {
  if (!hotelId) return null;
  const selected = await db.dvi_hotel.findUnique({ where: { hotel_id: hotelId },
    select: { hotel_name: true, hotel_address: true, hotel_latitude: true, hotel_longitude: true, hotel_place: true } });
  const direct = tripPoint(selected?.hotel_latitude, selected?.hotel_longitude);
  if (direct || !selected?.hotel_name?.trim() || !selected.hotel_address?.trim()) return direct;
  // Local hotel masters can contain multiple supplier rows for the very same property.
  // Use only a full address and name match, and require the matching rows to agree on the location.
  const matches = await db.dvi_hotel.findMany({ where: {
    hotel_name: selected.hotel_name, hotel_address: selected.hotel_address,
    deleted: false, status: 1, hotel_latitude: { not: null }, hotel_longitude: { not: null },
  }, orderBy: { hotel_id: 'asc' }, select: { hotel_latitude: true, hotel_longitude: true } });
  const valid = matches.flatMap(row => {
    const point = tripPoint(row.hotel_latitude, row.hotel_longitude);
    return point ? [point] : [];
  });
  const city = String(selected.hotel_place || routeCity).split(/[|,]/)[0].trim();
  const postcode = selected.hotel_address.match(/\b\d{6}\b/)?.[0];
  if (!valid.length && city && postcode) {
    const name = selected.hotel_name.trim();
    const supplier = await db.tbo_hotel_master.findMany({ where: {
      status: 1, city_name: city, hotel_name: { in: [name, `${name} ${city}`] },
      hotel_address: { contains: postcode },
    }, orderBy: { id: 'asc' }, select: { hotel_address: true, hotel_latitude: true, hotel_longitude: true } });
    const localWords = new Set(selected.hotel_address.toLowerCase().match(/[a-z]{4,}/g));
    for (const row of supplier) {
      const common = [...new Set(row.hotel_address?.toLowerCase().match(/[a-z]{4,}/g))].filter(word => localWords.has(word));
      const point = common.length >= 2 ? tripPoint(row.hotel_latitude, row.hotel_longitude) : null;
      if (point) valid.push(point);
    }
  }
  const locations = new Set(valid.map(point => `${point.lat.toFixed(4)},${point.lon.toFixed(4)}`));
  return locations.size === 1 ? valid[0] : null;
}
