import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { admissionUnconfirmed } from './daily-optimization-scheduler';
import type { FixedStop, SavedDay } from './daily-optimization.types';

export type AdmissionConfirmation = { date: string; start: number; reference: string };
type AppliedAdmission = AdmissionConfirmation & { routeId: number; hotspotId: number };

export function parseAdmissionConfirmation(value: unknown): AdmissionConfirmation | undefined {
  if (value === undefined) return;
  const input = value as { date?: unknown; startTime?: unknown; reference?: unknown } | null;
  const date = input?.date;
  const time = input?.startTime;
  const reference = typeof input?.reference === 'string' ? input.reference.trim() : '';
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
      !reference || reference.length > 100 || /[\x00-\x1f\x7f]/.test(reference)) {
    throw new BadRequestException('Enter a reservation reference and the confirmed local entry time.');
  }
  return { date, start: Number(time.slice(0, 2)) * 60 + Number(time.slice(3)), reference };
}

export function withManualFitAdmission(day: SavedDay, hotspotId: number, admission: AdmissionConfirmation): SavedDay {
  if (admission.date !== day.date || day.date !== day.savedDate) {
    throw new ConflictException('The reservation date must match the selected itinerary day. Reopen the preview.');
  }
  const venue = day.candidates.find(candidate => candidate.id === hotspotId);
  if (!venue || venue.hours === 'closed' || !admissionUnconfirmed(venue)) {
    throw new ConflictException('This hotspot does not need admission confirmation on the selected day. Reopen the preview.');
  }
  return { ...day, candidates: day.candidates.map(candidate => candidate === venue ? {
    ...candidate, bookedAdmission: true, admissionStart: admission.start,
    hours: !candidate.windows.length ? 'unknown' : candidate.sources.length ? 'official' : 'master',
  } : candidate) };
}

export async function appliedAdmissionIds(db: Prisma.TransactionClient, scope: string, planId: number, routeId: number,
  date: string, fixed: FixedStop[]) {
  if (!fixed.length) return new Set<number>();
  // Only an applied, still present visit can reuse the operator's entry confirmation.
  const rows = await db.dvi_destination_planning_runs.findMany({ where: {
    scope, request: { path: '$.planId', equals: planId },
    OR: [{ kind: 'apply', request: { path: '$.admission.routeId', equals: routeId } }, { kind: 'apply-rollback' }],
  }, select: { id: true, kind: true, request: true } });
  const undone = new Set(rows.flatMap(row => row.kind === 'apply-rollback' ?
    [(row.request as { applicationId?: number } | null)?.applicationId] : []));
  return new Set(rows.flatMap(row => {
    const admission = (row.request as { admission?: AppliedAdmission } | null)?.admission;
    if (row.kind !== 'apply' || undone.has(row.id) || !admission || admission.date !== date || admission.routeId !== routeId) return [];
    return fixed.filter(stop => stop.id === admission.hotspotId && stop.start === admission.start).map(stop => stop.id);
  }));
}
