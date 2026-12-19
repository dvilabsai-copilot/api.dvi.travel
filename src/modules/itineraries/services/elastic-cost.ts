export const elasticRateVersion = '2026-12-19-standard-text';
export const elasticRates = {
  'gpt-6-luna': { input: 100n, read: 10n, write: 125n, output: 500n },
  'gpt-5.6-luna': { input: 200n, read: 20n, write: 250n, output: 1200n },
} as const;

export type TokenUsage = { input: number; read: number; write: number; output: number };
export function elasticRate(model: string) {
  const name = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return Object.prototype.hasOwnProperty.call(elasticRates, name) ? elasticRates[name as keyof typeof elasticRates] : undefined;
}
const validCount = (quantity: unknown): quantity is number =>
  typeof quantity === 'number' && Number.isSafeInteger(quantity) && quantity >= 0 && quantity <= 2_147_483_647;

export function elasticNanoUsd(model: string, usage?: TokenUsage) {
  const rate = elasticRate(model);
  return rate ? calculateNanoUsd(rate, usage) : null;
}

export function calculateNanoUsd(rate: Record<'input'|'read'|'write'|'output', bigint>, usage?: TokenUsage) {
  if (Object.values(rate).some(value=>value<0n) || !usage || !Object.values(usage).every(validCount) ||
    usage.input > 272_000 || usage.read + usage.write > usage.input) return null;
  return BigInt(usage.input - usage.read - usage.write) * rate.input +
    BigInt(usage.read) * rate.read + BigInt(usage.write) * rate.write + BigInt(usage.output) * rate.output;
}
export function normalizeElasticUsage(usage: {
  input_tokens?: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens?: number;
} | undefined): TokenUsage | undefined {
  if (!validCount(usage?.input_tokens) || !validCount(usage?.output_tokens)) return;
  const read = usage.input_tokens_details?.cached_tokens ?? 0;
  const write = usage.input_tokens_details?.cache_write_tokens ?? 0;
  if (!validCount(read) || !validCount(write) || read + write > usage.input_tokens) return;
  return { input: usage.input_tokens, read, write, output: usage.output_tokens };
}
