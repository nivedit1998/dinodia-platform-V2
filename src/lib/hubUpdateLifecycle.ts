import type { Prisma } from '@prisma/client';

// Offer retirement. A release offer ends in one of three ways: COMPLETED (the Hub reported this exact
// attempt and release active and then completed an authenticated sync), EXPIRED (the signed offer ran
// out), or REVOKED (an operator stopped it). History and sequence numbers are never deleted.
//
// An activation lease already handed to a Hub cannot be recalled: the Hub stops its app and finishes on
// its own. Such an attempt is "unresolved" until the Hub reports what happened, and no new offer may race it.

type Db = Prisma.TransactionClient;

/** Longer than the Hub's own maintenance bound (10 minutes) plus its probation and one sync interval. */
export const OTA_ADMISSION_SETTLE_MS = 15 * 60 * 1000;
/** Lease times are persisted at most this often while a Hub keeps polling. */
export const OTA_AUTHORIZED_WRITE_INTERVAL_MS = 60 * 1000;
export const OTA_RECONCILE_BATCH = 200;

export type HubEvidence = {
  updatePhase: string; updateReleaseId: string | null; updateAttemptId: string | null; activeReleaseVersion: string | null; updateResultCode: string | null;
  updateStatusAt: Date | null; updateBusy: boolean; lastSuccessfulSyncAt: Date | null;
};
export const HUB_EVIDENCE_SELECT = { updatePhase: true, updateReleaseId: true, updateAttemptId: true, activeReleaseVersion: true, updateResultCode: true,
  updateStatusAt: true, updateBusy: true, lastSuccessfulSyncAt: true } as const;

export type OfferOutcome = 'CONFIRMED' | 'ROLLED_BACK' | 'FAILED' | 'MANUAL_RECOVERY';
export type LifecycleRow = {
  state: string; mode: string; releaseId: string; releaseVersion: string; attemptId: string; expiresAt: Date; offerCount?: number; lastOfferedAt: Date | null;
  authorizedAt?: Date | null; outcome?: string | null; expansionOverrideAt?: Date | null;
};

const MANUAL_RECOVERY_CODES = new Set(['ROLLBACK_BLOCKED_STORE_INCOMPATIBLE', 'MANUAL_RECOVERY_REQUIRED', 'INTERRUPTED_RECOVERY_FAILED']);
// A transfer the Hub will resume under "<attempt>-r<n>" is not the end of the attempt.
const RESUMABLE_CODES = new Set(['DOWNLOAD_INTERRUPTED', 'DOWNLOAD_STALLED', 'DOWNLOAD_TIMEOUT', 'ARTIFACT_UNAVAILABLE', 'ARTIFACT_FETCH_FAILED']);

/** Whether the Hub's current report is about THIS offer's attempt and release. */
export function reportMatches(offer: { releaseId: string; attemptId: string }, hub: { updateReleaseId: string | null; updateAttemptId: string | null }): boolean {
  if (hub.updateReleaseId !== offer.releaseId || typeof hub.updateAttemptId !== 'string') return false;
  return hub.updateAttemptId === offer.attemptId
    || (hub.updateAttemptId.startsWith(`${offer.attemptId}-r`) && /^\d{1,3}$/.test(hub.updateAttemptId.slice(offer.attemptId.length + 2)));
}

/** The result this authenticated report proves for the offer, or null. */
export function reportedOutcome(offer: LifecycleRow, hub: HubEvidence): OfferOutcome | null {
  if (!reportMatches(offer, hub)) return null;
  const code = String(hub.updateResultCode || '');
  if (MANUAL_RECOVERY_CODES.has(code)) return 'MANUAL_RECOVERY';
  if (hub.updatePhase === 'active') {
    return hub.activeReleaseVersion === offer.releaseVersion && hub.lastSuccessfulSyncAt && hub.updateStatusAt
      && hub.lastSuccessfulSyncAt.getTime() > hub.updateStatusAt.getTime() ? 'CONFIRMED' : null;
  }
  if (hub.updatePhase === 'rolled_back') return 'ROLLED_BACK';
  if (hub.updatePhase === 'failed' && !RESUMABLE_CODES.has(code)) return 'FAILED';
  return null;
}

/** When a Hub was last permitted to switch. Offers delivered before this was recorded use the delivery time. */
export function admittedAt(offer: LifecycleRow): Date | null {
  if (offer.mode !== 'ACTIVATE') return null;
  if (offer.authorizedAt) return offer.authorizedAt;
  // lastOfferedAt is written at most every five minutes, so allow for that lag.
  return offer.lastOfferedAt ? new Date(offer.lastOfferedAt.getTime() + 5 * 60 * 1000) : null;
}

/**
 * A Hub may still be acting on a lease: it was authorised, it has not reported a result, and it has not
 * since completed a sync (after the settle bound) showing that its updater is at rest.
 */
export function activationUnresolved(offer: LifecycleRow, hub: HubEvidence): boolean {
  const admitted = admittedAt(offer);
  if (!admitted || offer.outcome || offer.state === 'COMPLETED' || offer.expansionOverrideAt || reportedOutcome(offer, hub)) return false;
  const atRest = !hub.updateBusy && ['idle', 'staged', 'active', 'failed', 'rolled_back'].includes(hub.updatePhase);
  return !(atRest && hub.lastSuccessfulSyncAt && hub.lastSuccessfulSyncAt.getTime() > admitted.getTime() + OTA_ADMISSION_SETTLE_MS);
}

/** What the row becomes once reconciled. Pure, so previews and lists can show it without writing. */
export function retirementOf(offer: LifecycleRow, hub: HubEvidence, now: Date): { state: string; outcome: string | null } {
  const proven = reportedOutcome(offer, hub);
  // A confirmed result is history: nothing later may replace it.
  const outcome = offer.outcome === 'CONFIRMED' ? 'CONFIRMED' : proven ?? offer.outcome ?? null;
  let state = offer.state;
  if (state !== 'REVOKED' && outcome === 'CONFIRMED') state = 'COMPLETED';
  else if ((state === 'OFFERED' || state === 'PAUSED') && offer.expiresAt.getTime() <= now.getTime()) state = 'EXPIRED';
  return { state, outcome };
}

/**
 * Apply retirement with compare-and-set, so a concurrent start, resume or stop is never overwritten.
 * Bounded. Called by the Hub's authenticated sync (atomically with the evidence), by every staff action
 * that could create or re-open an offer, and by maintenance. Reads and previews never call it.
 */
export async function reconcileHubUpdateOffers(db: Db, scope: { hubInstallationIds?: string[]; releaseId?: string } = {}, now = new Date()) {
  const rows = await db.hubUpdateOffer.findMany({
    where: {
      ...(scope.hubInstallationIds ? { hubInstallationId: { in: scope.hubInstallationIds } } : {}),
      ...(scope.releaseId ? { releaseId: scope.releaseId } : {}),
      // Open offers, plus ended ones still waiting for their late report.
      OR: [{ state: { in: ['OFFERED', 'PAUSED'] } }, { state: { in: ['EXPIRED', 'REVOKED'] }, outcome: null, createdAt: { gt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) } }],
    },
    orderBy: { createdAt: 'desc' }, take: OTA_RECONCILE_BATCH,
    include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } },
  });
  let changed = 0;
  for (const row of rows) {
    const next = retirementOf(row, row.hubInstallation, now);
    if (next.state === row.state && next.outcome === (row.outcome ?? null)) continue;
    const newOutcome = next.outcome !== (row.outcome ?? null);
    const result = await db.hubUpdateOffer.updateMany({
      where: { id: row.id, state: row.state, outcome: row.outcome ?? null },
      data: {
        ...(next.state !== row.state ? { state: next.state, stateChangedAt: now, stateChangedByEmployeeId: null } : {}),
        ...(newOutcome ? { outcome: next.outcome, outcomeAt: now, outcomeEvidence: evidenceOf(row.hubInstallation) } : {}),
      },
    });
    changed += result.count;
  }
  return { examined: rows.length, changed };
}

function evidenceOf(hub: HubEvidence): Prisma.InputJsonObject {
  return { phase: hub.updatePhase, releaseId: hub.updateReleaseId, attemptId: hub.updateAttemptId, activeReleaseVersion: hub.activeReleaseVersion, resultCode: hub.updateResultCode,
    reportedAt: hub.updateStatusAt?.toISOString() ?? null, syncedAt: hub.lastSuccessfulSyncAt?.toISOString() ?? null };
}
