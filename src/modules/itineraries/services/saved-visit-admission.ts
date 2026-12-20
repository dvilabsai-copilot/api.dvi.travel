function visitEvidence(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const evidence: unknown = JSON.parse(value);
    return evidence && typeof evidence === 'object' && !Array.isArray(evidence)
      ? evidence as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function withPendingVisitAdmission(value: string | null, date: string) {
  return JSON.stringify({ ...visitEvidence(value), pendingAdmissionDate: date });
}

export function savedVisitAdmissionPending(value: string | null | undefined, date: Date | null) {
  return !!value && !!date && visitEvidence(value).pendingAdmissionDate === date.toISOString().slice(0, 10);
}
