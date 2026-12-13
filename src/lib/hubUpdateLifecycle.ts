import type { Prisma } from '@prisma/client';

// Offer retirement. A release offer ends in one of three ways: COMPLETED (the Hub reported this exact
// attempt and release active and then completed an authenticated sync), EXPIRED (the signed offer ran
// out), or REVOKED (an operator stopped it). History and sequence numbers are never deleted.
//
// An activation lease already handed to a Hub cannot be recalled: the Hub stops its app and finishes on
// its own. Such an attempt is "unresolved", and no other activation may race it on that Hub, until one of:
//   TERMINAL   an authenticated report about this exact attempt that the Hub can never re-admit;
//   OBSERVED   an updater status read, provably made after the last lease that could still admit, showing
//              the updater at rest (see recordRestObservation);
//   SUPERSEDED a higher sequence cloud-confirmed on the same Hub, below which the updater admits nothing.
// The CXO expansion override is deliberately NOT one of them: it only widens a release to other Hubs.

type Db = Prisma.TransactionClient;

/** Lease times are persisted at most this often while a Hub keeps polling. */
export const OTA_AUTHORIZED_WRITE_INTERVAL_MS = 60 * 1000;
/** A Hub may enter maintenance only within this long of the poll that carried the lease. */
export const OTA_ACTIVATION_LEASE_MS = 20 * 1000;
/**
 * How long after the recorded lease time an updater reading must have been asked for. The recorded time can
 * lag the last lease by the write interval; the lease then runs; the margin covers server clock differences.
 */
export const OTA_OBSERVATION_SETTLE_MS = OTA_AUTHORIZED_WRITE_INTERVAL_MS + OTA_ACTIVATION_LEASE_MS + 40 * 1000;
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
  authorizedAt?: Date | null; outcome?: string | null; expansionOverrideAt?: Date | null; restProof?: string | null; restProvenAt?: Date | null;
};

const MANUAL_RECOVERY_CODES = new Set(['ROLLBACK_BLOCKED_STORE_INCOMPATIBLE', 'MANUAL_RECOVERY_REQUIRED', 'INTERRUPTED_RECOVERY_FAILED', 'RECOVERY_FAILED']);
// A transfer the Hub will resume under "<attempt>-r<n>" is not the end of the attempt.
const RESUMABLE_CODES = new Set(['DOWNLOAD_INTERRUPTED', 'DOWNLOAD_INCOMPLETE', 'DOWNLOAD_STALLED', 'DOWNLOAD_TIMEOUT', 'ARTIFACT_UNAVAILABLE', 'ARTIFACT_FETCH_FAILED']);
// The updater leaves these failures open: the same signed attempt can be admitted again by a later lease.
const READMISSIBLE_CODES = new Set([...RESUMABLE_CODES, 'INTERRUPTED_ATTEMPT_RESTORED', 'INTERRUPTED_BEFORE_ACTIVATION']);
const AT_REST_PHASES = new Set(['idle', 'staged', 'active', 'failed', 'rolled_back']);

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

/** Whether the Hub's current report ends this attempt for good: the updater cannot admit it again. */
export function terminalReport(offer: LifecycleRow, hub: HubEvidence): boolean {
  const outcome = reportedOutcome(offer, hub);
  if (outcome === 'CONFIRMED' || outcome === 'ROLLED_BACK') return true;
  return outcome === 'FAILED' && !READMISSIBLE_CODES.has(String(hub.updateResultCode || ''));
}

/** A Hub may still be acting on a lease for this attempt, and nothing listed at the top of this file says otherwise. */
export function activationUnresolved(offer: LifecycleRow, hub: HubEvidence): boolean {
  const admitted = admittedAt(offer);
  if (!admitted || offer.state === 'COMPLETED' || offer.outcome === 'CONFIRMED' || offer.outcome === 'ROLLED_BACK') return false;
  if (offer.restProof === 'TERMINAL' || offer.restProof === 'SUPERSEDED') return false;
  // A lease issued after the reading moves `admitted` forward, which voids the reading.
  if (offer.restProof === 'OBSERVED' && offer.restProvenAt && offer.restProvenAt.getTime() > admitted.getTime() + OTA_OBSERVATION_SETTLE_MS) return false;
  return !terminalReport(offer, hub);
}

type SequencedRow = LifecycleRow & { hubInstallationId: string; sequence: number };

/** Mark, without writing, the rows that a confirmed higher sequence on the same Hub has made impossible to admit. */
export function withSupersession<T extends SequencedRow>(rows: T[], confirmed: Array<{ hubInstallationId: string; sequence: number }>): T[] {
  const floor = new Map<string, number>();
  for (const row of confirmed) floor.set(row.hubInstallationId, Math.max(floor.get(row.hubInstallationId) ?? 0, row.sequence));
  return rows.map((row) => (row.sequence < (floor.get(row.hubInstallationId) ?? 0) && row.restProof !== 'TERMINAL' ? { ...row, restProof: 'SUPERSEDED' } : row));
}

/** An updater reading as the Hub sends it. `askedAt` is this server's own clock, never the Hub's. */
export type RestObservation = { askedAt: Date; busy: boolean; manualRecovery: boolean; phase: string; phaseDetail: string; deferred: boolean; resultCode: string | null };

export function atRest(reading: RestObservation): boolean {
  if (reading.busy !== false || reading.manualRecovery !== false) return false;
  if (!AT_REST_PHASES.has(reading.phase) || !AT_REST_PHASES.has(reading.phaseDetail)) return false;
  // "staged" without a deferred release is a half-finished attempt the updater has still to recover.
  if (reading.phaseDetail === 'staged' && !reading.deferred) return false;
  return !MANUAL_RECOVERY_CODES.has(String(reading.resultCode || '').toUpperCase());
}

/**
 * Record that an authenticated Hub's updater was at rest after its last possible admission. Compare-and-set
 * on the lease time, so a lease issued while this runs leaves the row unresolved.
 */
export async function recordRestObservation(db: Db, hubInstallationId: string, reading: RestObservation) {
  if (!atRest(reading)) return { proven: 0 };
  const rows = await db.hubUpdateOffer.findMany({ where: { hubInstallationId, mode: 'ACTIVATE', state: { in: ['OFFERED', 'PAUSED', 'EXPIRED', 'REVOKED'] } },
    orderBy: { createdAt: 'desc' }, take: OTA_RECONCILE_BATCH });
  let proven = 0;
  for (const row of rows) {
    const admitted = admittedAt(row);
    if (!admitted || row.restProof === 'TERMINAL' || row.restProof === 'SUPERSEDED') continue;
    if (row.restProof === 'OBSERVED' && row.restProvenAt && row.restProvenAt.getTime() > admitted.getTime() + OTA_OBSERVATION_SETTLE_MS) continue;
    if (reading.askedAt.getTime() <= admitted.getTime() + OTA_OBSERVATION_SETTLE_MS) continue;
    const result = await db.hubUpdateOffer.updateMany({
      where: { id: row.id, authorizedAt: row.authorizedAt ?? null, lastOfferedAt: row.lastOfferedAt ?? null },
      data: { restProof: 'OBSERVED', restProvenAt: reading.askedAt },
    });
    proven += result.count;
  }
  return { proven };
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
      // Open offers, plus ended ones still waiting for their late report or for proof the Hub is at rest.
      OR: [{ state: { in: ['OFFERED', 'PAUSED'] } }, { state: { in: ['EXPIRED', 'REVOKED'] }, outcome: null, createdAt: { gt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) } },
        { state: { in: ['EXPIRED', 'REVOKED'] }, restProof: null, authorizedAt: { not: null } }],
    },
    orderBy: { createdAt: 'desc' }, take: OTA_RECONCILE_BATCH,
    include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } },
  });
  let changed = 0;
  for (const row of rows) {
    const next = retirementOf(row, row.hubInstallation, now);
    // Kept on the row because the Hub's next attempt overwrites the report that proved it.
    const terminal = row.restProof !== 'TERMINAL' && Boolean(admittedAt(row)) && terminalReport(row, row.hubInstallation);
    if (next.state === row.state && next.outcome === (row.outcome ?? null) && !terminal) continue;
    const newOutcome = next.outcome !== (row.outcome ?? null);
    const result = await db.hubUpdateOffer.updateMany({
      where: { id: row.id, state: row.state, outcome: row.outcome ?? null },
      data: {
        ...(next.state !== row.state ? { state: next.state, stateChangedAt: now, stateChangedByEmployeeId: null } : {}),
        ...(newOutcome ? { outcome: next.outcome, outcomeAt: now, outcomeEvidence: evidenceOf(row.hubInstallation) } : {}),
        ...(terminal ? { restProof: 'TERMINAL', restProvenAt: now } : {}),
      },
    });
    changed += result.count;
  }
  const hubIds = [...new Set(rows.map((row) => row.hubInstallationId))];
  const confirmed = hubIds.length ? await db.hubUpdateOffer.findMany({ where: { hubInstallationId: { in: hubIds }, outcome: 'CONFIRMED' }, select: { hubInstallationId: true, sequence: true } }) : [];
  for (const row of confirmed) {
    changed += (await db.hubUpdateOffer.updateMany({ where: { hubInstallationId: row.hubInstallationId, sequence: { lt: row.sequence }, restProof: null, authorizedAt: { not: null } },
      data: { restProof: 'SUPERSEDED', restProvenAt: now } })).count;
  }
  return { examined: rows.length, changed };
}

function evidenceOf(hub: HubEvidence): Prisma.InputJsonObject {
  return { phase: hub.updatePhase, releaseId: hub.updateReleaseId, attemptId: hub.updateAttemptId, activeReleaseVersion: hub.activeReleaseVersion, resultCode: hub.updateResultCode,
    reportedAt: hub.updateStatusAt?.toISOString() ?? null, syncedAt: hub.lastSuccessfulSyncAt?.toISOString() ?? null };
}
