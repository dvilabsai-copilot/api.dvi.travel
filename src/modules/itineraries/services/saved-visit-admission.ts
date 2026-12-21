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

export function withNightVisitDecision(value: string | null, date: string, reason: string) {
  return JSON.stringify({ ...visitEvidence(value), nightDecision: { date, reason } });
}

export function savedNightVisitDecision(value: string | null, date: Date | null) {
  const decision = visitEvidence(value).nightDecision as { date?: string; reason?: string } | undefined;
  return date && decision?.date === date.toISOString().slice(0, 10) && typeof decision.reason === 'string'
    ? decision.reason : undefined;
}
