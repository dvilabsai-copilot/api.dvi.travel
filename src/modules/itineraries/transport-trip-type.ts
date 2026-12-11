/** Transport-only Cabs routing mode, shared by the save DTO and read response. */
export const TRANSPORT_TRIP_TYPES = ['local', 'outstation', 'transfer'] as const;
export type TransportTripType = (typeof TRANSPORT_TRIP_TYPES)[number];

export function isTransportTripType(value: unknown): value is TransportTripType {
  return typeof value === 'string' && TRANSPORT_TRIP_TYPES.some((mode) => mode === value);
}

/** Do not overwrite a previously saved selection when a legacy client omits it. */
export function buildTransportTripTypeWriteData(value: unknown): { transport_trip_type?: TransportTripType } {
  if (value == null) return {};
  if (!isTransportTripType(value)) throw new Error('Invalid transport_trip_type');
  return { transport_trip_type: value };
}

/** Older records (or old read responses) are Out Station. */
export function readTransportTripType(value: unknown): TransportTripType {
  return isTransportTripType(value) ? value : 'outstation';
}
