import type { TransportTripType } from './transport-trip-type';

type Route = {
  location_name: string;
  next_visiting_location: string;
  via_route?: string;
  via_routes?: Array<{ itinerary_via_location_name?: string }>;
  vehicle_usage?: string;
};

/** Validate explicit cab modes without altering legacy Tour behavior or fares. */
export async function validateTransportRoutePolicy(
  mode: TransportTripType | undefined,
  pickup: string,
  drop: string,
  routes: readonly Route[],
  resolveCity: (location: string) => Promise<string>,
): Promise<string | null> {
  if (mode !== 'local' && mode !== 'transfer') return null;
  const label = mode === 'local' ? 'Local' : 'One Way';
  if (!pickup.trim() || !drop.trim()) return label + ': pickup and drop locations are required.';
  if (!routes.length) return label + ': at least one route is required.';
  if (mode === 'transfer' && routes.length !== 1) return 'One Way: exactly one pickup-to-drop route is required.';
  const fromCity = await resolveCity(pickup);
  const toCity = await resolveCity(drop);
  if (!fromCity || !toCity) return label + ': pickup and drop cities could not be verified.';
  if (mode === 'local' && fromCity !== toCity) return 'Local: pickup and drop must be within the same city.';
  if (mode === 'transfer' && fromCity === toCity) return 'One Way: pickup and drop must be in different cities.';
  for (const route of routes) {
    if (route.vehicle_usage === 'STANDBY') return label + ': an active vehicle is required.';
    if (!route.location_name?.trim() || !route.next_visiting_location?.trim()) return label + ': route locations are required.';
    const source = await resolveCity(route.location_name);
    const destination = await resolveCity(route.next_visiting_location);
    if (!source || !destination) return label + ': route cities could not be verified.';
    if (source !== fromCity || destination !== toCity) return label + ': route cities do not match the booking cities.';
    if (mode === 'transfer' && (route.via_routes?.length || String(route.via_route || '').trim())) return 'One Way: direct route only; via stops are not supported.';
    if (mode === 'local') {
      const names = route.via_routes?.length
        ? route.via_routes.map(v => String(v.itinerary_via_location_name || '').trim())
        : String(route.via_route || '').split(',').map(v => v.trim()).filter(Boolean);
      for (const name of names) {
        if (!name || await resolveCity(name) !== fromCity) return 'Local: all via stops must be within the pickup city.';
      }
    }
  }
  return null;
}
