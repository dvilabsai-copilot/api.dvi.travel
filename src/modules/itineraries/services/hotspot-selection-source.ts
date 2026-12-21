import type { RebuildRows } from '../engines/helpers/approved-hotspot-rebuild';

type Row = RebuildRows['timeline'][number];
const automaticSources = new Set(['auto', 'automatic', 'whole-trip', 'retained', 'moved']);

export function automaticVisit(row: Pick<Row, 'hotspot_plan_own_way' | 'selection_locked' | 'selection_source'>) {
  return !row.hotspot_plan_own_way && !row.selection_locked && automaticSources.has(row.selection_source ?? '');
}
