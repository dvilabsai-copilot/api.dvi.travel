export const MAX_VSR_MONTHLY_QUOTE_SEQUENCE = 9999;

export function formatVsrQuoteId(month: string, sequence: number, suffix = ''): string {
  return `VSR${month}${String(sequence).padStart(4, '0')}${suffix}`;
}

export function parseMonthlyQuoteId(quoteId: string) {
  const match = quoteId.trim().match(/^([A-Z]{3,6})(\d{6})(\d+)((?:-R\d+)?(?:-V\d+)?)$/i);
  if (!match) return null;
  const [, prefix, month, sequence, suffix] = match;
  return { prefix: prefix.toUpperCase(), month, sequence: Number(sequence), suffix };
}
