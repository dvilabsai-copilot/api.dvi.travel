export function validateOneWayTariff(body: Record<string, unknown>) {
  function id(key: string): number {
    const raw = body[key];
    const value = Number(raw);
    if (!/^\d+$/.test(String(raw)) || !Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Invalid ${key}`);
    }
    return value;
  }

  function date(key: string): Date {
    const value = String(body[key] ?? '');
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
        !Number.isFinite(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== value) {
      throw new Error(`Invalid ${key}`);
    }
    return parsed;
  }

  const vendor_branch_id = id('vendor_branch_id');
  const vendor_vehicle_type_id = id('vendor_vehicle_type_id');
  const pickup_city_id = id('pickup_city_id');
  const drop_city_id = id('drop_city_id');
  const valid_from = date('valid_from');
  const valid_to = date('valid_to');
  const rawFare = String(body.fixed_fare ?? '').trim();
  const fixed_fare = Number(rawFare);

  if (pickup_city_id === drop_city_id) {
    throw new Error('Pickup and drop cities must differ.');
  }

  if (valid_from > valid_to) {
    throw new Error('Invalid validity period.');
  }

  if (!/^\d{1,10}(\.\d{1,2})?$/.test(rawFare) ||
      !Number.isFinite(fixed_fare) || fixed_fare <= 0) {
    throw new Error('Invalid fixed fare.');
  }

  return {
    vendor_branch_id,
    vendor_vehicle_type_id,
    pickup_city_id,
    drop_city_id,
    valid_from,
    valid_to,
    fixed_fare,
  };
}
