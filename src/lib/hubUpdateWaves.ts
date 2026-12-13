import { OTA_ROLLBACK_FREEZE } from '@/lib/hubUpdateFreeze';
import type { Prisma } from '@prisma/client';
import { Stage1AuthError } from '@/lib/stage1Auth';
import { approvalSummary, classifyProgress, otaOffersEnabled, validateOfferEnvelope, type OfferPayload, type Progress } from '@/lib/hubUpdateOffers';

// Rollout waves for signed Hub releases, controlled from the Company Portal Hubs page.
//
// A wave is exactly one Mac-signed manifest: its signed targetHubSerials list IS the wave, so the
// Platform can never widen a wave the release signer did not sign. Starting a wave creates one
// ACTIVATE offer per targeted Hub in one transaction; every targeted Hub then installs on its own
// inside the signed install window with no further staff step ("automatic within an approved wave").
// The next wave needs a new signature and a new, explicit start: waves advance manually.

type Db = Prisma.TransactionClient;
export type WaveAction = 'pause' | 'resume' | 'revoke';

export const WAVE_STOP_PROGRESS: ReadonlySet<Progress> = new Set(['ROLLED_BACK', 'MANUAL_RECOVERY', 'FAILED', 'STALE_UNKNOWN']);

type HubRow = { id: string; homeId: string; serialNumberSnapshot: string; state: string; lifecycleStatus: string; updaterTrustState: string; activeReleaseVersion: string | null;
  updatePhase: string; updateReleaseId: string | null };

export type HubEligibility = { hubSerial: string; hubInstallationId: string | null; eligible: boolean; reason: string | null };

function payloadOf(envelope: unknown): OfferPayload {
  const payload = (envelope as { payload?: unknown } | null)?.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Stage1AuthError(400, 'hub_update_offer_payload_invalid');
  const serials = (payload as OfferPayload).targetHubSerials;
  if (!Array.isArray(serials) || serials.length < 1 || serials.some((serial) => typeof serial !== 'string' || serial.length > 120)
    || new Set(serials).size !== serials.length) throw new Stage1AuthError(400, 'hub_update_offer_hub_not_targeted');
  return payload as OfferPayload;
}

function eligibility(hub: HubRow | undefined, serial: string, payload: OfferPayload, liveHubIds: Set<string>, newestSequence: Map<string, number>): HubEligibility {
  if (!hub) return { hubSerial: serial, hubInstallationId: null, eligible: false, reason: 'hub_not_enrolled' };
  const base = { hubSerial: serial, hubInstallationId: hub.id };
  if (hub.state !== 'ACTIVE' || hub.lifecycleStatus !== 'ACTIVE') return { ...base, eligible: false, reason: 'hub_not_current' };
  if (String(hub.updaterTrustState || '').toUpperCase() !== 'READY') return { ...base, eligible: false, reason: 'hub_trust_not_ready' };
  if (hub.updatePhase === 'active' && hub.updateReleaseId === payload.releaseId && hub.activeReleaseVersion === payload.releaseVersion) return { ...base, eligible: false, reason: 'hub_already_on_release' };
  if (liveHubIds.has(hub.id)) return { ...base, eligible: false, reason: 'hub_has_live_offer' };
  const newest = newestSequence.get(hub.id);
  if (newest !== undefined && payload.sequence <= newest) return { ...base, eligible: false, reason: 'hub_sequence_not_newer' };
  return { ...base, eligible: true, reason: null };
}

async function resolveTargets(db: Db, payload: OfferPayload) {
  const hubs = await db.hubInstallation.findMany({ where: { serialNumberSnapshot: { in: payload.targetHubSerials } }, select: {
    id: true, homeId: true, serialNumberSnapshot: true, state: true, lifecycleStatus: true, updaterTrustState: true, activeReleaseVersion: true, updatePhase: true, updateReleaseId: true } });
  const bySerial = new Map(hubs.map((hub) => [hub.serialNumberSnapshot, hub as HubRow]));
  const ids = hubs.map((hub) => hub.id);
  const live = ids.length ? await db.hubUpdateOffer.findMany({ where: { hubInstallationId: { in: ids }, state: 'OFFERED' }, select: { hubInstallationId: true } }) : [];
  const newest = ids.length ? await db.hubUpdateOffer.groupBy({ by: ['hubInstallationId'], where: { hubInstallationId: { in: ids } }, _max: { sequence: true } }) : [];
  const liveHubIds = new Set(live.map((row) => row.hubInstallationId));
  const newestSequence = new Map(newest.map((row) => [row.hubInstallationId, Number(row._max.sequence ?? 0)]));
  return { bySerial, targets: payload.targetHubSerials.map((serial) => eligibility(bySerial.get(serial), serial, payload, liveHubIds, newestSequence)) };
}

/** Earlier waves of the same release must have every Hub cloud-confirmed before the next wave may start. */
async function earlierWavesBlocker(db: Db, payload: OfferPayload, now: Date): Promise<string | null> {
  const earlier = await db.hubUpdateOffer.findMany({ where: { releaseId: payload.releaseId, attemptId: { not: payload.attemptId } }, include: { hubInstallation: { select: {
    updatePhase: true, updateReleaseId: true, updateAttemptId: true, activeReleaseVersion: true, updateResultCode: true, updateStatusAt: true, updateBusy: true, lastSuccessfulSyncAt: true } } } });
  for (const row of earlier) {
    if (row.state === 'REVOKED') continue; // a stopped Hub is the operator's explicit decision, shown separately
    const progress = classifyProgress(row, row.hubInstallation, now);
    if (WAVE_STOP_PROGRESS.has(progress)) return 'hub_update_wave_blocked_by_failure';
    if (progress !== 'CLOUD_CONFIRMED') return 'hub_update_wave_previous_not_confirmed';
  }
  return null;
}

/** What the approver sees before a wave exists: exact Hubs, release, window, validity, digest and per-Hub eligibility. */
export async function previewHubUpdateWave(db: Db, envelope: unknown, now = new Date()) {
  if (!otaOffersEnabled()) throw new Stage1AuthError(503, 'hub_update_offers_disabled');
  const payload = payloadOf(envelope);
  const { targets } = await resolveTargets(db, payload);
  let validated: ReturnType<typeof validateOfferEnvelope> | null = null;
  for (const target of targets) validated = validateOfferEnvelope(envelope, target.hubSerial, now);
  if (!validated) throw new Stage1AuthError(400, 'hub_update_offer_hub_not_targeted');
  const blocker = await earlierWavesBlocker(db, payload, now);
  const summary = approvalSummary({ releaseId: payload.releaseId, releaseVersion: payload.releaseVersion, sequence: payload.sequence, mode: 'ACTIVATE', expiresAt: validated.expiresAt,
    manifestDigest: validated.manifestDigest, envelope: { payload } });
  return { summary, waveId: payload.attemptId, targets, canStart: !blocker && targets.every((target) => target.eligible), blocker };
}

/**
 * Start one wave. All-or-nothing: if any signed target is ineligible nothing is created, so the
 * started wave always equals the signed list. CXO only (enforced by the route).
 */
export async function startHubUpdateWave(tx: Db, actor: { id: string; role: string }, envelope: unknown, confirmManifestDigest: string, now = new Date()) {
  const preview = await previewHubUpdateWave(tx, envelope, now);
  if (preview.summary.manifestDigest !== confirmManifestDigest) throw new Stage1AuthError(409, 'hub_update_wave_confirmation_mismatch');
  const existing = await tx.hubUpdateOffer.findMany({ where: { releaseId: preview.summary.releaseId, attemptId: preview.waveId } });
  if (existing.length) {
    if (existing.every((row) => row.manifestDigest === preview.summary.manifestDigest) && existing.length === preview.targets.length) return { waveId: preview.waveId, offers: existing.length, idempotent: true };
    throw new Stage1AuthError(409, 'hub_update_attempt_reused');
  }
  if (preview.blocker) throw new Stage1AuthError(409, preview.blocker);
  const blocked = preview.targets.find((target) => !target.eligible);
  if (blocked) throw new Stage1AuthError(409, `hub_update_wave_target_${blocked.reason}`);
  const payload = payloadOf(envelope);
  const signature = String((envelope as { signature?: unknown }).signature);
  for (const target of preview.targets) {
    const hub = await tx.hubInstallation.findUniqueOrThrow({ where: { id: target.hubInstallationId! }, select: { id: true, homeId: true } });
    const created = await tx.hubUpdateOffer.create({ data: {
      hubInstallationId: hub.id, releaseId: payload.releaseId, releaseVersion: payload.releaseVersion, attemptId: payload.attemptId, sequence: payload.sequence, mode: 'ACTIVATE',
      envelope: { payload, signature } as unknown as Prisma.InputJsonValue, manifestDigest: preview.summary.manifestDigest, artifactSha256: payload.artifactSha256,
      expiresAt: new Date(String(payload.expiresAt)), createdByEmployeeId: actor.id,
    } });
    await tx.auditEvent.create({ data: { homeId: hub.homeId, actorType: 'EMPLOYEE', actorId: actor.id, category: 'MANAGEMENT', action: 'hub_update_wave_started', targetType: 'HubUpdateOffer',
      targetId: created.id, metadata: { hubInstallationId: hub.id, releaseId: payload.releaseId, waveId: payload.attemptId, sequence: payload.sequence, manifestDigest: preview.summary.manifestDigest, waveSize: preview.targets.length },
      purgeAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000) } });
  }
  return { waveId: preview.waveId, offers: preview.targets.length, idempotent: false };
}

/** Pause, resume or stop every offer in one wave. Stop (revoke) and pause are allowed to CXO and Senior Operations Manager. */
export async function transitionHubUpdateWave(tx: Db, actor: { id: string; role: string }, releaseId: string, waveId: string, action: WaveAction, now = new Date()) {
  // Resuming re-opens a path to production Homes: CXO only (also enforced by the route).
  if (action === 'resume' && actor.role !== 'CXO') throw new Stage1AuthError(403, 'employee_role_denied');
  const rows = await tx.hubUpdateOffer.findMany({ where: { releaseId, attemptId: waveId }, include: { hubInstallation: { select: { homeId: true } } } });
  if (!rows.length) throw new Stage1AuthError(404, 'hub_update_wave_unavailable');
  const next = action === 'pause' ? 'PAUSED' : action === 'resume' ? 'OFFERED' : 'REVOKED';
  let changed = 0;
  for (const row of rows) {
    // Only open offers change. REVOKED, COMPLETED and EXPIRED are history.
    if (row.state === next || (row.state !== 'OFFERED' && row.state !== 'PAUSED')) continue;
    if (action === 'resume' && OTA_ROLLBACK_FREEZE) throw new Stage1AuthError(503, 'hub_update_offers_disabled');
    if (action === 'pause' && row.state !== 'OFFERED') continue;
    if (action === 'resume' && (row.state !== 'PAUSED' || row.expiresAt.getTime() <= now.getTime())) continue;
    if (action === 'resume' && await tx.hubUpdateOffer.findFirst({ where: { hubInstallationId: row.hubInstallationId, state: 'OFFERED' }, select: { id: true } })) {
      throw new Stage1AuthError(409, 'hub_update_offer_already_active');
    }
    const result = await tx.hubUpdateOffer.updateMany({ where: { id: row.id, state: row.state }, data: { state: next, stateChangedAt: now, stateChangedByEmployeeId: actor.id } });
    if (result.count !== 1) throw new Stage1AuthError(409, 'hub_update_offer_transition_conflict');
    changed += 1;
    await tx.auditEvent.create({ data: { homeId: row.hubInstallation.homeId, actorType: 'EMPLOYEE', actorId: actor.id, category: 'MANAGEMENT', action: `hub_update_wave_${action}`,
      targetType: 'HubUpdateOffer', targetId: row.id, metadata: { hubInstallationId: row.hubInstallationId, releaseId, waveId, from: row.state, to: next },
      purgeAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000) } });
  }
  return { releaseId, waveId, action, changed };
}

const PROGRESS_ORDER: Progress[] = ['MANUAL_RECOVERY', 'ROLLED_BACK', 'FAILED', 'STALE_UNKNOWN', 'INSTALLING', 'DEFERRED', 'DOWNLOADED', 'OFFERED', 'PAUSED', 'LOCALLY_HEALTHY', 'CLOUD_CONFIRMED', 'EXPIRED', 'REVOKED'];

/** Rollouts grouped by release, then wave (one signed manifest), newest first, bounded. */
export async function listHubUpdateRollouts(db: Db, now = new Date()) {
  const rows = await db.hubUpdateOffer.findMany({ orderBy: { createdAt: 'desc' }, take: 200, include: { hubInstallation: { select: {
    id: true, serialNumberSnapshot: true, updatePhase: true, updateReleaseId: true, updateAttemptId: true, activeReleaseVersion: true, updateResultCode: true,
    updateStatusAt: true, updateBusy: true, lastSuccessfulSyncAt: true, lastSeenAt: true } } } });
  type Wave = { waveId: string; sequence: number; createdAt: string; expiresAt: string; state: 'LIVE' | 'PAUSED' | 'STOPPED' | 'ENDED'; canStop: boolean; approval: ReturnType<typeof approvalSummary>;
    counts: Partial<Record<Progress, number>>; stopRecommended: boolean;
    hubs: Array<{ offerId: string; hubInstallationId: string; hubSerial: string; offerState: string; progress: Progress; resultCode: string | null; updateStatusAt: string | null; lastSeenAt: string | null }> };
  const releases = new Map<string, { releaseId: string; releaseVersion: string; waves: Map<string, Wave> }>();
  for (const row of rows) {
    const release = releases.get(row.releaseId) ?? { releaseId: row.releaseId, releaseVersion: row.releaseVersion, waves: new Map() };
    releases.set(row.releaseId, release);
    const wave = release.waves.get(row.attemptId) ?? { canStop: false, waveId: row.attemptId, sequence: row.sequence, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
      state: 'ENDED', approval: approvalSummary(row), counts: {}, stopRecommended: false, hubs: [] } as Wave;
    release.waves.set(row.attemptId, wave);
    const progress = classifyProgress(row, row.hubInstallation, now);
    wave.counts[progress] = (wave.counts[progress] ?? 0) + 1;
    if (WAVE_STOP_PROGRESS.has(progress)) wave.stopRecommended = true;
    wave.hubs.push({ offerId: row.id, hubInstallationId: row.hubInstallationId, hubSerial: row.hubInstallation.serialNumberSnapshot, offerState: row.state, progress,
      resultCode: row.hubInstallation.updateResultCode, updateStatusAt: row.hubInstallation.updateStatusAt?.toISOString() ?? null, lastSeenAt: row.hubInstallation.lastSeenAt?.toISOString() ?? null });
  }
  return [...releases.values()].map((release) => ({ releaseId: release.releaseId, releaseVersion: release.releaseVersion, waves: [...release.waves.values()].map((wave) => {
    const states = new Set(wave.hubs.map((hub) => hub.offerState));
    const live = states.has('OFFERED') && new Date(wave.expiresAt).getTime() > now.getTime();
    const state: Wave['state'] = live ? 'LIVE' : states.has('PAUSED') && new Date(wave.expiresAt).getTime() > now.getTime() ? 'PAUSED' : states.size === 1 && states.has('REVOKED') ? 'STOPPED' : 'ENDED';
    wave.hubs.sort((a, b) => PROGRESS_ORDER.indexOf(a.progress) - PROGRESS_ORDER.indexOf(b.progress) || a.hubSerial.localeCompare(b.hubSerial));
    // An offer stays OFFERED after it expires or succeeds, and still blocks a new wave for that Hub.
    const canStop = states.has('OFFERED') || states.has('PAUSED');
    return { ...wave, state, canStop };
  }).sort((a, b) => b.sequence - a.sequence || b.createdAt.localeCompare(a.createdAt)) }));
}
