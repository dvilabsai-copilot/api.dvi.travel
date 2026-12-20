import type { ElasticComparisonCard, ElasticPreviewResponse } from './elastic-contract';

type Preview = Pick<ElasticPreviewResponse, 'options' | 'recommendedOptionId' | 'coverage' | 'reasons' | 'blockers'>;

// A card describes a decision. Only exact routes have reviewable option IDs.
export function elasticComparisonCards(preview: Preview, timingLimit?: string): ElasticComparisonCard[] {
  const current = preview.options.filter(option => !option.timeChanges.length && !option.legacyRetiming);
  const timing = preview.options.filter(option => option.timeChanges.length || option.legacyRetiming);
  const reason = [...(preview.blockers ?? []), ...preview.reasons][0]?.reason;
  const incomplete = preview.coverage === 'limited'
    ? 'The search is incomplete. More routes may fit.'
    : 'More road or venue evidence is needed to verify this route.';
  const card = (kind: 'CURRENT_HOURS' | 'CHANGE_TIME', candidates: Preview['options'], empty: string): ElasticComparisonCard => {
    const reviewable = candidates.filter(option => option.status !== 'provisional');
    const preferred = reviewable.find(option => option.optionId === preview.recommendedOptionId) ?? reviewable[0];
    return {
      kind,
      state: reviewable.length ? 'available' : candidates.length || preview.coverage !== 'complete' ? 'unverified' : 'unavailable',
      optionIds: candidates.map(option => option.optionId),
      ...(preferred ? { preferredOptionId: preferred.optionId } : {
        reason: preview.coverage !== 'complete' ? incomplete : empty,
      }),
    };
  };
  return [
    card('CURRENT_HOURS', current, reason ?? 'No verified route fits within the saved hours.'),
    card('CHANGE_TIME', timing, timingLimit ?? reason ?? 'No permitted timing change produced a different verified route.'),
    { kind: 'EXTRA_NIGHT', state: 'requires_check', optionIds: [] },
  ];
}
