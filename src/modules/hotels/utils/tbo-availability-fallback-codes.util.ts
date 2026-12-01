export function readTboAvailabilityFallbackCodes(): Map<string, string> {
  const raw = process.env.TBO_AVAILABILITY_FALLBACK_HOTEL_CODES;
  if (!raw) return new Map();

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
  const entries = Object.entries(parsed).filter(([current, fallback]) =>
    /^\d+$/.test(current) && typeof fallback === 'string' && /^\d+$/.test(fallback) && current !== fallback,
  ) as Array<[string, string]>;
  const currentCodes = new Set(entries.map(([current]) => current));
  const fallbackCodes = new Set(entries.map(([, fallback]) => fallback));
  if (fallbackCodes.size !== entries.length || entries.some(([, fallback]) => currentCodes.has(fallback))) {
    throw new Error('Conflicting TBO fallback hotel codes');
  }
  return new Map(entries);
}

/** Verify a saved rate against today's configuration before disclosing its supplier identity. */
export function verifyTboAvailabilityFallbackCode(
  currentCode: unknown,
  ...references: unknown[]
): string | undefined {
  const propertyCode = String(currentCode ?? '').trim();
  const source = references
    .map(reference => String(reference ?? '').trim().match(/^(\d+)!TB!/i)?.[1])
    .find(Boolean);
  if (!propertyCode || !source || source === propertyCode) return undefined;
  try {
    return readTboAvailabilityFallbackCodes().get(propertyCode) === source ? source : undefined;
  } catch {
    return undefined;
  }
}
