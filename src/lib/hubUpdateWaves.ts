import type { Prisma } from '@prisma/client';
import { Stage1AuthError } from '@/lib/stage1Auth';
import { activationUnresolved, admittedAt, HUB_EVIDENCE_SELECT, reconcileHubUpdateOffers, retirementOf, withSupersession } from '@/lib/hubUpdateLifecycle';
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

const FAILURE_PROGRESS: ReadonlySet<Progress> = new Set(['ROLLED_BACK', 'MANUAL_RECOVERY', 'FAILED']);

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

function eligibility(hub: HubRow | undefined, serial: string, payload: OfferPayload, liveHubIds: Set<string>, newestSequence: Map<string, number>, unresolvedHubIds: Set<string>): HubEligibility {
  if (!hub) return { hubSerial: serial, hubInstallationId: null, eligible: false, reason: 'hub_not_enrolled' };
  const base = { hubSerial: serial, hubInstallationId: hub.id };
  if (hub.state !== 'ACTIVE' || hub.lifecycleStatus !== 'ACTIVE') return { ...base, eligible: false, reason: 'hub_not_current' };
  if (String(hub.updaterTrustState || '').toUpperCase() !== 'READY') return { ...base, eligible: false, reason: 'hub_trust_not_ready' };
  if (hub.updatePhase === 'active' && hub.updateReleaseId === payload.releaseId && hub.activeReleaseVersion === payload.releaseVersion) return { ...base, eligible: false, reason: 'hub_already_on_release' };
  if (liveHubIds.has(hub.id)) return { ...base, eligible: false, reason: 'hub_has_live_offer' };
  if (unresolvedHubIds.has(hub.id)) return { ...base, eligible: false, reason: 'hub_activation_unresolved' };
  const newest = newestSequence.get(hub.id);
  if (newest !== undefined && payload.sequence <= newest) return { ...base, eligible: false, reason: 'hub_sequence_not_newer' };
  return { ...base, eligible: true, reason: null };
}

async function resolveTargets(db: Db, payload: OfferPayload, now: Date) {
  const hubs = await db.hubInstallation.findMany({ where: { serialNumberSnapshot: { in: payload.targetHubSerials } }, select: {
    id: true, homeId: true, serialNumberSnapshot: true, state: true, lifecycleStatus: true, updaterTrustState: true, activeReleaseVersion: true, updatePhase: true, updateReleaseId: true } });
  const bySerial = new Map(hubs.map((hub) => [hub.serialNumberSnapshot, hub as HubRow]));
  const ids = hubs.map((hub) => hub.id);
  // Read-only: an offer that reconciliation would retire is not counted as live, and nothing is written here.
  const all = ids.length ? await db.hubUpdateOffer.findMany({ where: { hubInstallationId: { in: ids } }, include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } } }) : [];
  const open = withSupersession(all, all.filter((row) => row.state === 'COMPLETED' || retirementOf(row, row.hubInstallation, now).outcome === 'CONFIRMED'))
    .filter((row) => row.state !== 'COMPLETED');
  const newest = ids.length ? await db.hubUpdateOffer.groupBy({ by: ['hubInstallationId'], where: { hubInstallationId: { in: ids } }, _max: { sequence: true } }) : [];
  const liveHubIds = new Set<string>();
  const unresolvedHubIds = new Set<string>();
  for (const row of open) {
    const next = retirementOf(row, row.hubInstallation, now);
    if (next.state === 'OFFERED') liveHubIds.add(row.hubInstallationId);
    else if (activationUnresolved({ ...row, ...next }, row.hubInstallation)) unresolvedHubIds.add(row.hubInstallationId);
  }
  const newestSequence = new Map(newest.map((row) => [row.hubInstallationId, Number(row._max.sequence ?? 0)]));
  return { bySerial, targets: payload.targetHubSerials.map((serial) => eligibility(bySerial.get(serial), serial, payload, liveHubIds, newestSequence, unresolvedHubIds)) };
}

type GateRow = Parameters<typeof classifyProgress>[0] & { hubInstallationId: string; offerCount: number; authorizedAt: Date | null; expansionOverrideAt: Date | null;
  hubInstallation: Parameters<typeof classifyProgress>[1] };

/**
 * Hubs on which a release has been tried and not yet proven. Stopping or expiring a wave does not clear
 * this: only cloud confirmation, or an explicit CXO override, does. An offer that never reached its Hub
 * proves and risks nothing, so it is ignored once ended.
 */
function unprovenHubs(rows: GateRow[], now: Date): Map<string, Progress> {
  const confirmed = new Set(rows.filter((row) => classifyProgress(row, row.hubInstallation, now) === 'CLOUD_CONFIRMED').map((row) => row.hubInstallationId));
  const unproven = new Map<string, Progress>();
  for (const row of rows) {
    if (confirmed.has(row.hubInstallationId) || row.expansionOverrideAt) continue;
    const progress = classifyProgress(row, row.hubInstallation, now);
    const open = (row.state === 'OFFERED' || row.state === 'PAUSED') && row.expiresAt.getTime() > now.getTime();
    const delivered = row.offerCount > 0 || Boolean(admittedAt({ ...row, mode: row.mode ?? 'ACTIVATE' })) || FAILURE_PROGRESS.has(progress);
    if (!open && !delivered) continue;
    const prior = unproven.get(row.hubInstallationId);
    if (!prior || !FAILURE_PROGRESS.has(prior)) unproven.set(row.hubInstallationId, progress);
  }
  return unproven;
}

/**
 * Earlier waves of the same release must be proven before it reaches any OTHER Hub. Retrying the unproven
 * Hubs themselves stays possible: that is not expansion.
 */
async function earlierWavesBlocker(db: Db, payload: OfferPayload, targetHubIds: Array<string | null>, now: Date): Promise<string | null> {
  const earlier = await db.hubUpdateOffer.findMany({ where: { releaseId: payload.releaseId, attemptId: { not: payload.attemptId } }, include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } } });
  const unproven = unprovenHubs(earlier as GateRow[], now);
  if (!unproven.size || targetHubIds.every((id) => id !== null && unproven.has(id))) return null;
  return [...unproven.values()].some((progress) => WAVE_STOP_PROGRESS.has(progress)) ? 'hub_update_wave_blocked_by_failure' : 'hub_update_wave_previous_not_confirmed';
}

/** What the approver sees before a wave exists: exact Hubs, release, window, validity, digest and per-Hub eligibility. */
export async function previewHubUpdateWave(db: Db, envelope: unknown, now = new Date()) {
  if (!otaOffersEnabled()) throw new Stage1AuthError(503, 'hub_update_offers_disabled');
  const payload = payloadOf(envelope);
  const { targets } = await resolveTargets(db, payload, now);
  let validated: ReturnType<typeof validateOfferEnvelope> | null = null;
  for (const target of targets) validated = validateOfferEnvelope(envelope, target.hubSerial, now);
  if (!validated) throw new Stage1AuthError(400, 'hub_update_offer_hub_not_targeted');
  const blocker = await earlierWavesBlocker(db, payload, targets.map((target) => target.hubInstallationId), now);
  const summary = approvalSummary({ releaseId: payload.releaseId, releaseVersion: payload.releaseVersion, sequence: payload.sequence, mode: 'ACTIVATE', expiresAt: validated.expiresAt,
    manifestDigest: validated.manifestDigest, envelope: { payload } });
  return { summary, waveId: payload.attemptId, targets, canStart: !blocker && targets.every((target) => target.eligible), blocker };
}

/**
 * Start one wave. All-or-nothing: if any signed target is ineligible nothing is created, so the
 * started wave always equals the signed list. CXO only (enforced by the route).
 */
export async function startHubUpdateWave(tx: Db, actor: { id: string; role: string }, envelope: unknown, confirmManifestDigest: string, now = new Date()) {
  // Retire what is finished or expired first, inside this transaction, so the single live slot is accurate.
  const serials = payloadOf(envelope).targetHubSerials;
  const targeted = await tx.hubInstallation.findMany({ where: { serialNumberSnapshot: { in: serials } }, select: { id: true } });
  if (targeted.length) await reconcileHubUpdateOffers(tx, { hubInstallationIds: targeted.map((hub) => hub.id) }, now);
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
  await reconcileHubUpdateOffers(tx, { releaseId }, now);
  const rows = await tx.hubUpdateOffer.findMany({ where: { releaseId, attemptId: waveId }, include: { hubInstallation: { select: { homeId: true, ...HUB_EVIDENCE_SELECT } } } });
  if (!rows.length) throw new Stage1AuthError(404, 'hub_update_wave_unavailable');
  const next = action === 'pause' ? 'PAUSED' : action === 'resume' ? 'OFFERED' : 'REVOKED';
  let changed = 0;
  let admitted = 0; // Hubs that may still be installing on a lease issued before this action: it cannot be recalled.
  for (const row of rows) {
    const leasedAt = admittedAt(row);
    if (action !== 'resume' && leasedAt && activationUnresolved(row, row.hubInstallation)) admitted += 1;
    if (row.state === next || (row.state !== 'OFFERED' && row.state !== 'PAUSED')) continue;
    if (action === 'pause' && row.state !== 'OFFERED') continue;
    if (action === 'resume' && (row.state !== 'PAUSED' || row.expiresAt.getTime() <= now.getTime())) continue;
    if (action === 'resume' && await tx.hubUpdateOffer.findFirst({ where: { hubInstallationId: row.hubInstallationId, state: 'OFFERED' }, select: { id: true } })) {
      throw new Stage1AuthError(409, 'hub_update_offer_already_active');
    }
    if (action === 'resume') {
      const others = await tx.hubUpdateOffer.findMany({ where: { hubInstallationId: row.hubInstallationId, id: { not: row.id }, state: { in: ['PAUSED', 'EXPIRED', 'REVOKED'] }, mode: 'ACTIVATE' }, include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } } });
      if (others.some((other) => activationUnresolved(other, other.hubInstallation))) throw new Stage1AuthError(409, 'hub_update_activation_unresolved');
    }
    const result = await tx.hubUpdateOffer.updateMany({ where: { id: row.id, state: row.state }, data: { state: next, stateChangedAt: now, stateChangedByEmployeeId: actor.id } });
    if (result.count !== 1) throw new Stage1AuthError(409, 'hub_update_offer_transition_conflict');
    changed += 1;
    await tx.auditEvent.create({ data: { homeId: row.hubInstallation.homeId, actorType: 'EMPLOYEE', actorId: actor.id, category: 'MANAGEMENT', action: `hub_update_wave_${action}`,
      targetType: 'HubUpdateOffer', targetId: row.id, metadata: { hubInstallationId: row.hubInstallationId, releaseId, waveId, from: row.state, to: next },
      purgeAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000) } });
  }
  return { releaseId, waveId, action, changed, admitted };
}

/**
 * The only way past the expansion gate without confirmation: an explicit CXO decision with a reason, on a
 * wave that is no longer open. It is recorded on each row and in the audit log. (Recent sign-in and
 * same-origin are enforced by the route.)
 */
export async function overrideHubUpdateExpansion(tx: Db, actor: { id: string; role: string }, releaseId: string, waveId: string, reason: string, now = new Date()) {
  if (actor.role !== 'CXO') throw new Stage1AuthError(403, 'employee_role_denied');
  const why = reason.trim();
  if (why.length < 10 || why.length > 500) throw new Stage1AuthError(400, 'hub_update_override_reason_required');
  await reconcileHubUpdateOffers(tx, { releaseId }, now);
  const all = await tx.hubUpdateOffer.findMany({ where: { releaseId }, include: { hubInstallation: { select: { homeId: true, ...HUB_EVIDENCE_SELECT } } } });
  const rows = all.filter((row) => row.attemptId === waveId);
  if (!rows.length) throw new Stage1AuthError(404, 'hub_update_wave_unavailable');
  if (rows.some((row) => (row.state === 'OFFERED' || row.state === 'PAUSED') && row.expiresAt.getTime() > now.getTime())) throw new Stage1AuthError(409, 'hub_update_override_wave_still_open');
  const unproven = unprovenHubs(all as GateRow[], now);
  let overridden = 0;
  for (const row of rows) {
    if (row.expansionOverrideAt || !unproven.has(row.hubInstallationId)) continue;
    const result = await tx.hubUpdateOffer.updateMany({ where: { id: row.id, expansionOverrideAt: null }, data: { expansionOverrideAt: now, expansionOverrideByEmployeeId: actor.id, expansionOverrideReason: why } });
    if (result.count !== 1) throw new Stage1AuthError(409, 'hub_update_offer_transition_conflict');
    overridden += 1;
    await tx.auditEvent.create({ data: { homeId: row.hubInstallation.homeId, actorType: 'EMPLOYEE', actorId: actor.id, category: 'MANAGEMENT', action: 'hub_update_expansion_override',
      targetType: 'HubUpdateOffer', targetId: row.id, metadata: { hubInstallationId: row.hubInstallationId, releaseId, waveId, reason: why, progress: unproven.get(row.hubInstallationId) ?? null },
      purgeAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000) } });
  }
  if (!overridden) throw new Stage1AuthError(409, 'hub_update_override_not_needed');
  return { releaseId, waveId, overridden };
}

const PROGRESS_ORDER: Progress[] = ['MANUAL_RECOVERY', 'ROLLED_BACK', 'FAILED', 'STALE_UNKNOWN', 'AWAITING_CONFIRMATION', 'INSTALLING', 'DEFERRED', 'DOWNLOADED', 'OFFERED', 'PAUSED', 'LOCALLY_HEALTHY', 'CLOUD_CONFIRMED', 'EXPIRED', 'REVOKED'];

export type WaveState = 'LIVE' | 'PAUSED' | 'STOPPED' | 'COMPLETED' | 'EXPIRED' | 'AWAITING_CONFIRMATION' | 'ENDED';

/** Rollouts grouped by release, then wave (one signed manifest), newest first, bounded. Read-only. */
export async function listHubUpdateRollouts(db: Db, now = new Date()) {
  const rows = await db.hubUpdateOffer.findMany({ orderBy: { createdAt: 'desc' }, take: 200, include: { hubInstallation: { select: {
    id: true, serialNumberSnapshot: true, lastSeenAt: true, ...HUB_EVIDENCE_SELECT } } } });
  type Wave = { waveId: string; sequence: number; createdAt: string; expiresAt: string; state: WaveState; canStop: boolean; approval: ReturnType<typeof approvalSummary>;
    counts: Partial<Record<Progress, number>>; stopRecommended: boolean;
    /** Why this release cannot yet go to other Hubs because of this wave, or null. */
    expansionBlock: string | null; canOverride: boolean; overriddenReason: string | null;
    hubs: Array<{ offerId: string; hubInstallationId: string; hubSerial: string; offerState: string; progress: Progress; resultCode: string | null; updateStatusAt: string | null; lastSeenAt: string | null }> };
  const releases = new Map<string, { releaseId: string; releaseVersion: string; waves: Map<string, Wave>; rows: typeof rows }>();
  for (const row of rows) {
    const release = releases.get(row.releaseId) ?? { releaseId: row.releaseId, releaseVersion: row.releaseVersion, waves: new Map(), rows: [] as typeof rows };
    releases.set(row.releaseId, release);
    release.rows.push(row);
    const wave = release.waves.get(row.attemptId) ?? { canStop: false, waveId: row.attemptId, sequence: row.sequence, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(),
      state: 'ENDED', approval: approvalSummary(row), counts: {}, stopRecommended: false, expansionBlock: null, canOverride: false, overriddenReason: null, hubs: [] } as Wave;
    release.waves.set(row.attemptId, wave);
    const effective = { ...row, ...retirementOf(row, row.hubInstallation, now) };
    const progress = classifyProgress(effective, row.hubInstallation, now);
    wave.counts[progress] = (wave.counts[progress] ?? 0) + 1;
    if (WAVE_STOP_PROGRESS.has(progress) && !row.expansionOverrideAt) wave.stopRecommended = true;
    if (row.expansionOverrideReason) wave.overriddenReason = row.expansionOverrideReason;
    wave.hubs.push({ offerId: row.id, hubInstallationId: row.hubInstallationId, hubSerial: row.hubInstallation.serialNumberSnapshot, offerState: effective.state, progress,
      resultCode: row.hubInstallation.updateResultCode, updateStatusAt: row.hubInstallation.updateStatusAt?.toISOString() ?? null, lastSeenAt: row.hubInstallation.lastSeenAt?.toISOString() ?? null });
  }
  return [...releases.values()].map((release) => {
    const unproven = unprovenHubs(release.rows as unknown as GateRow[], now);
    return { releaseId: release.releaseId, releaseVersion: release.releaseVersion, waves: [...release.waves.values()].map((wave) => {
      const states = new Set(wave.hubs.map((hub) => hub.offerState));
      // Effective states: an expired or confirmed offer is already retired here, even before the next write.
      const state: Wave['state'] = states.has('OFFERED') ? 'LIVE' : states.has('PAUSED') ? 'PAUSED'
        : wave.hubs.every((hub) => hub.progress === 'CLOUD_CONFIRMED') ? 'COMPLETED'
          : wave.hubs.some((hub) => hub.progress === 'AWAITING_CONFIRMATION') ? 'AWAITING_CONFIRMATION'
            : states.has('REVOKED') ? 'STOPPED' : states.has('EXPIRED') ? 'EXPIRED' : 'ENDED';
      const open = state === 'LIVE' || state === 'PAUSED';
      const blocked = wave.hubs.filter((hub) => unproven.has(hub.hubInstallationId));
      wave.expansionBlock = !blocked.length ? null : blocked.some((hub) => WAVE_STOP_PROGRESS.has(unproven.get(hub.hubInstallationId)!)) ? 'failed' : 'not_confirmed';
      wave.hubs.sort((a, b) => PROGRESS_ORDER.indexOf(a.progress) - PROGRESS_ORDER.indexOf(b.progress) || a.hubSerial.localeCompare(b.hubSerial));
      return { ...wave, state, canStop: open, canOverride: !open && blocked.length > 0 };
    }).sort((a, b) => b.sequence - a.sequence || b.createdAt.localeCompare(a.createdAt)) };
  });
}
