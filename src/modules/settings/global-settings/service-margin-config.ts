export type MarginRate = { percentage: number; gstIncluded: boolean; gstPercentage: number };
export type MarginRule = MarginRate & { fromDate: string; toDate: string };
export type ServiceMarginConfig = { transportDefault: MarginRate; hotelRules: MarginRule[]; transportRules: MarginRule[] };
export const DEFAULT_SERVICE_MARGIN_CONFIG: ServiceMarginConfig = {
  transportDefault: { percentage: 0, gstIncluded: false, gstPercentage: 0 },
  hotelRules: [], transportRules: [],
};
const GST = [0, 5, 12, 18, 28]; // Matches the existing global-settings choices, not a tax-law determination.
function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Margin configuration must be an object.');
  return value as Record<string, unknown>;
}
function percentage(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100 || Math.abs(value * 100 - Math.round(value * 100)) > 1e-7) throw new Error('Margin percentage must be between 0 and 100, with up to 2 decimal places.');
  return value;
}
export function serviceDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Use a valid YYYY-MM-DD service date.');
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString().slice(0,10) !== value || value < '1000-01-01') throw new Error('Use a valid calendar date.');
  return value;
}
function rate(value: unknown): MarginRate {
  const r = obj(value);
  if (typeof r.gstIncluded !== 'boolean') throw new Error('GST type must be Included or Excluded.');
  if (typeof r.gstPercentage !== 'number' || !GST.includes(r.gstPercentage)) throw new Error('Select a valid GST percentage.');
  return { percentage: percentage(r.percentage), gstIncluded: r.gstIncluded, gstPercentage: r.gstPercentage };
}
function rules(value: unknown, category: string): MarginRule[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error(`${category}: enter up to 100 date rules.`);
  const result = value.map(item => {
    const r = obj(item); const fromDate = serviceDate(r.fromDate); const toDate = serviceDate(r.toDate);
    if (fromDate > toDate) throw new Error(`${category}: From Date cannot be after To Date.`);
    return { fromDate, toDate, ...rate(r) };
  }).sort((a,b) => a.fromDate.localeCompare(b.fromDate));
  for (let i=1;i<result.length;i++) if (result[i].fromDate <= result[i-1].toDate) throw new Error(`${category}: date ranges must not overlap (both endpoints are inclusive).`);
  return result;
}
export function validateServiceMarginConfig(value: unknown): ServiceMarginConfig {
  const c = obj(value);
  return { transportDefault: rate(c.transportDefault), hotelRules: rules(c.hotelRules, 'Hotel'), transportRules: rules(c.transportRules, 'Transport') };
}
/** Rule takes precedence over the caller-provided legacy hotel fallback. Transport never reads vendor margin settings. */
export function resolveServiceMargin(config: ServiceMarginConfig, category: 'hotel' | 'transport', date: string, hotelFallback: MarginRate): MarginRate {
  const d = serviceDate(date);
  const list = category === 'hotel' ? config.hotelRules : config.transportRules;
  const match = list.find(rule => rule.fromDate <= d && d <= rule.toDate);
  if (match) return rate(match);
  return category === 'hotel' ? rate(hotelFallback) : rate(config.transportDefault);
}
/** Candidate pricing helper: base must be an authoritative service-day cost (already includes existing vendor charges if transport). All amounts in rupees. */
export function serviceMarginAmounts(base: number, margin: MarginRate) {
  if (!Number.isFinite(base) || base < 0 || !Number.isSafeInteger(Math.round(base * 100))) throw new Error('Invalid service-day base amount.');
  const r = rate(margin);
  const baseCents = Math.round(base * 100);
  // Nonnegative values: half-up, integer arithmetic to avoid binary rounding drift.
  const halfUp = (n: bigint, d: bigint) => (n * 2n + d) / (2n * d);
  const gross = halfUp(BigInt(baseCents) * BigInt(Math.round(r.percentage * 100)), 10000n);
  const tax = r.gstIncluded
    ? halfUp(gross * BigInt(r.gstPercentage), BigInt(100 + r.gstPercentage))
    : halfUp(gross * BigInt(r.gstPercentage), 100n);
  const net = r.gstIncluded ? gross - tax : gross;

const total = BigInt(baseCents) + net + tax;

if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
  throw new Error('Service-day total exceeds safe range.');
}

return {
  base: baseCents / 100,
  marginAmount: Number(net) / 100,
  marginGstAmount: Number(tax) / 100,
  sellingPrice: Number(total) / 100,
};
}

export type ServiceDayCost = {
  date: string;
  baseAmount: number;
};


export function calculateDateWiseServiceMargins(
  config: ServiceMarginConfig,
  category: 'hotel' | 'transport',
  serviceDays: ReadonlyArray<ServiceDayCost>,
  hotelFallback: MarginRate = {
    percentage: 0,
    gstIncluded: false,
    gstPercentage: 0,
  },
) {
  let baseCents = 0n;
  let marginCents = 0n;
  let gstCents = 0n;

  const dailyBreakdown = serviceDays.map((day) => {
    const date = serviceDate(day.date);

    const effectiveMargin = resolveServiceMargin(
      config,
      category,
      date,
      hotelFallback,
    );

    const amounts = serviceMarginAmounts(
      day.baseAmount,
      effectiveMargin,
    );

    baseCents += BigInt(Math.round(amounts.base * 100));

    marginCents += BigInt(
      Math.round(amounts.marginAmount * 100),
    );

    gstCents += BigInt(
      Math.round(amounts.marginGstAmount * 100),
    );

    return {
      date,
      category,
      percentage: effectiveMargin.percentage,
      gstIncluded: effectiveMargin.gstIncluded,
      gstPercentage: effectiveMargin.gstPercentage,
      baseAmount: amounts.base,
      marginAmount: amounts.marginAmount,
      marginGstAmount: amounts.marginGstAmount,
      sellingPrice: amounts.sellingPrice,
    };
  });

  const totalCents =
    baseCents + marginCents + gstCents;

  if (totalCents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      'Total service price exceeds safe range.',
    );
  }

  return {
    baseAmount: Number(baseCents) / 100,
    marginAmount: Number(marginCents) / 100,
    marginGstAmount: Number(gstCents) / 100,
    sellingPrice: Number(totalCents) / 100,
    dailyBreakdown,
  };
}
