/** Versioned wire types. The frontend copy is verified by the contract check. */
export const ELASTIC_CONTRACT_VERSION = 3 as const;
export type ElasticMode = 'stay' | 'day';
export type ElasticPreference = 'neutral' | 'earlier-return' | 'avoid-early' | 'less-waiting' | 'less-driving';
export type ElasticBoundary = 'EARLY_START' | 'LATE_START' | 'LATE_RETURN';
export type ElasticCoverage = 'complete' | 'limited' | 'missing_data';
export type ElasticSource = 'rules' | 'ai_placement' | 'ai_ranked' | 'cached';
export const ELASTIC_PREFERENCES: readonly ElasticPreference[] = [
  'neutral', 'earlier-return', 'avoid-early', 'less-waiting', 'less-driving',
];
export type ElasticConstraint = { routeId: number; start: number | null; cutoff: number | null };
export type ElasticTimelineField = 'visit-start' | 'visit-duration' | 'drive-start' | 'drive-buffer' | 'wait-drive' | 'wait-visit' | 'lunch';
export type ElasticTimelineEdit = { routeId: number; ref: string; field: ElasticTimelineField; value: number };
export type ElasticAction =
  | { type: 'timeline'; routeId: number; ref: string; field: ElasticTimelineField; value: number | null }
  | { type: 'timeline-clear'; routeId: number | null }
  | { type: 'keep-all'; value: boolean }
  | { type: 'place'; venueId: number; routeId: number | null }
  | { type: 'order'; ids: number[] }
  | ({ type: 'hours' } & ElasticConstraint)
  | { type: 'add' | 'remove'; venueId: number }
  | { type: 'preference'; value: ElasticPreference }
  | { type: 'decline'; routeId: number; boundary: ElasticBoundary; declined: boolean }
  | ({ type: 'decline-retiming'; declined: boolean } & ElasticSavedVisit);
export type ElasticSavedVisit = { routeId: number; rowId: number };
export type ElasticRetiming = ElasticSavedVisit & {
  name: string; oldStart: number; oldEnd: number; start: number; end: number; reason?: string;
};
export type ElasticRequest = { venueId: number; sequence: number };
export type ElasticDecline = { routeId: number; boundary: ElasticBoundary };
export type ElasticDraft = {
  keepAll?: boolean;
  id: string;
  version: number;
  stateHash: string;
  requests: ElasticRequest[];
  preference: ElasticPreference;
  declined: ElasticDecline[];
  declinedRetimings?: ElasticSavedVisit[];
  confirmed?: number[];
  placements?: Record<number, number>;
  order?: number[];
  hours?: ElasticConstraint[];
  timeline?: ElasticTimelineEdit[];
};
export type ElasticOpenInput = { mode?: ElasticMode; resumeId?: string; search?: string; offset?: number; limit?: number };
export type ElasticEventsInput = { expectedVersion: number; mutationId: string; actions: ElasticAction[] };
export type ElasticDiscardInput = { expectedVersion: number; mutationId: string };
export type ElasticProofInput = { version: number; stateHash: string };
export type ElasticPreviewInput = ElasticProofInput & { mode: ElasticMode; alternatives?: boolean; deeper?: boolean; lunchOnly?: boolean };
export type ElasticQuickPickInput = ElasticProofInput & { mode: ElasticMode; count: number; search?: string };
export type ElasticQuickPickResponse = ElasticProofInput & { venueIds: number[]; reason?: string };
export type ElasticReviewInput = ElasticProofInput & { draftId: string; previewId: string };
export type ElasticTimeChange = {
  routeId: number;
  oldStart: number;
  newStart: number;
  oldArrival: number | null;
  newArrival: number;
  oldCutoff?: number;
  newCutoff?: number;
  required: ElasticBoundary[];
};
export type ElasticMove = { venueId: number; rowId: number; fromRouteId: number; toRouteId: number };
export type ElasticRemoval = { venueId: number; rowId: number; routeId: number; source: 'auto' | 'manual' | 'legacy'; reason: string;
  name?: string; oldStart?: number; oldEnd?: number };
export type ElasticOmissionReason = { venueId: number; name: string; reason: string };
export type ElasticPlanBlocker = {
  code: 'DAY_CAPACITY' | 'PROTECTED_DAY' | 'SAVED_VISIT_TIME';
  day: number; date: string; reason: string;
};
export type ElasticOption = {
  optionId: string;
  status: 'verified' | 'needs_consent' | 'provisional';
  included: number[];
  omitted: number[];
  omissionReasons?: ElasticOmissionReason[];
  restored?: number[];
  restorationOmissions?: ElasticOmissionReason[];
  removed: ElasticRemoval[];
  moves: ElasticMove[];
  legacyRetiming?: ElasticRetiming;
  legacyRetimings?: ElasticRetiming[];
  timeChanges: ElasticTimeChange[];
  evidenceCodes: string[];
};
export type ElasticPlanKind = 'CURRENT_HOURS' | 'CHANGE_TIME' | 'EXTRA_NIGHT';
export type ElasticComparisonCard = {
  kind: ElasticPlanKind;
  state: 'available' | 'unavailable' | 'unverified' | 'requires_check';
  optionIds: string[];
  preferredOptionId?: string;
  reason?: string;
};
export type ElasticPreview = ElasticProofInput & {
  draftId: string;
  previewId: string;
  mode: ElasticMode;
  lunchOnly?: boolean;
  coverage: ElasticCoverage;
  source: ElasticSource;
  requestedIds: number[];
  options: ElasticOption[];
  recommendedOptionId: string | null;
  expiresAt: string;
};
export type ElasticApproval =
  | { type: 'TIMELINE'; routeId: number; hash: string }
  | { type: ElasticBoundary; routeId: number; value: number }
  | ({ type: 'RETIME_LEGACY' } & ElasticSavedVisit & { start: number; end: number })
  | { type: 'MOVE'; rowId: number; toRouteId: number }
  | { type: 'REMOVE'; rowId: number }
  | { type: 'OMIT'; venueId: number }
  | { type: 'PRICE'; hash: string };
export type ElasticConfirmInput = {
  version: number;
  mutationId: string;
  fingerprint: string;
  confirmed: true;
  approvals: ElasticApproval[];
};
export type ElasticPreviewDay = {
  routeId: number; day: number; start: number; arrival: number; target: number; cutoff: number; waiting: number;
  date?: string; pickup?: string; destination?: string; previousArrival?: number | null;
  lunchRequired?: boolean; timelineEditable?: boolean;
  lunch?: { start: number; end: number }; visitMinutes?: number; warnings?: string[];
  roadKm: number; roadMinutes: number; previousKm: number | null; previousMinutes: number | null;
  stops: { id: number | null; ref?: string; editableVisit?: boolean; name: string; kind: string; start: number; end: number;
    venueId?: number; roadMinutes?: number; bufferedDriveMinutes?: number;
    departPrevious: number; arrive: number; km: number }[];
};
export type ElasticPreviewResponse = Omit<ElasticPreview, 'options'> & {
  options: (ElasticOption & { days: ElasticPreviewDay[] })[];
  comparisonCards?: ElasticComparisonCard[];
  blockers?: ElasticPlanBlocker[];
  reasons: { venueId: number; code: 'MISSING_DATA' | 'LIMITED' | 'UNAVAILABLE' | 'NO_FIT' | 'GROUP_CONFLICT'; reason: string }[];
  detourDays?: { venueId: number; routes: { routeId: number; day: number; date: string }[] }[];
  checks: { states: number; evaluated: number; cached: number };
};
export type ElasticDetourDetails = {
  venueId: number; routeId: number; day: number; date: string; name: string; reason: string;
  visitMinutes: number | null;
  windows: { start: number; end: number; lastEntry?: number }[];
  groupDrive?: { from: string; to: string; departure: number; arrival: number; minutes: number; km: number };
  gap?: { start?: number; end?: number; minutes: number; shortfall: number };
  insertion?: {
    from: string; to: string; minutes: number; km: number;
    visit?: { start: number; end: number };
    conflicts: { name: string; start: number; end: number; reason: string }[];
  };
};
export type ElasticReviewResponse = ElasticProofInput & {
  reviewId: string;
  previewId: string;
  optionId: string;
  fingerprint: string;
  required: ElasticApproval[];
  legacyRetiming?: ElasticRetiming;
  legacyRetimings?: ElasticRetiming[];
  omissionReasons?: ElasticOmissionReason[];
  expiresAt: string;
  days: ElasticPreviewDay[];
  maps?: { routeId: number; legs: ElasticMapLeg[] }[];
  price?: { entryBefore: number; entryAfter: number; parkingBefore: number; parkingAfter: number;
    vehicleBefore?: number; vehicleAfter?: number };
};
export type ElasticUsageTotals = {
  attempts: number; localReuses: number; adopted: number; unknown: number; knownNanoUsd: string;
  unresolvedNanoUsd: string; input: number; cachedRead: number; cacheWrite: number; output: number;
};
export type ElasticUsageResponse = {
  revision: ElasticUsageTotals; family: ElasticUsageTotals; budgetNanoUsd: string; callLimit: number;
  rateVersion: string; rates: { model: string; input: number; read: number; write: number; output: number }[];
  fx: { inrPerUsd: number; source: string; date: string } | null;
  breakdown: (ElasticUsageTotals & { operation: string; mode: string; model: string; dayGroup: string;
    rateVersion: string; revision: boolean })[];
};

export type NightRequest = ElasticProofInput & { draftId: string };
export type NightConsent = NightRequest & { fingerprint: string; operationId: string; confirmed: true };
export type NightEdit = NightConsent & { planId: number; routeId: number; routePlan: NightRoutePlan };
export type ElasticMapLeg = { coordinates: [number, number][]; km: number; minutes: number };
export type NightRoutePlan = {
  departureTime: number;
  routes: { day: number; date: string; from: string; to: string; added?: true }[];
};
export type NightOffer = {
  nights: number; from: string; oldEnd: string; newEnd: string; days: ElasticPreviewDay[];
  expiresAt: string;
  movedVisits?: { id: number; name: string; fromDay: number; toDay: number }[];
  departurePickupFloor?: number;
  pendingAdmissions?: { id: number; name: string; date: string }[];
  routePlan?: NightRoutePlan;
  maps?: { date: string; legs: ElasticMapLeg[] }[];
};
export type NightPreview = { reason: string; routePlan?: NightRoutePlan } |
  (NightOffer & { fingerprint: string });
export type NightPriceComparison = {
  hotel?: { before?: number; after: number; addedNight: { date: string; name: string; amount: number } };
  vehicle?: { before: number; after: number };
};
export type NightReceipt = { child: number; quote: string; operationId: string; addedRoute: number;
  overallCost?: string; priceComparison?: NightPriceComparison; pendingAdmissions?: NightOffer['pendingAdmissions'] };
export type NightUndoReceipt = { planId: number; routeId: number; quote: string; receipt: NightReceipt };
