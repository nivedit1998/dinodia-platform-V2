import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { Stage1AuthError } from '@/lib/stage1Auth';
import { activationUnresolved, admittedAt, HUB_EVIDENCE_SELECT, OTA_AUTHORIZED_WRITE_INTERVAL_MS, reconcileHubUpdateOffers, reportedOutcome, reportMatches } from '@/lib/hubUpdateLifecycle';

// OTA release offers. Platform decides WHO MAY BE SHOWN a signed release; it never builds,
// signs, or serves release bytes (those come from the approved artifact origin) and a Hub
// independently re-verifies every field that matters before it installs anything.

export const OTA_ENVELOPE_MAX_BYTES = 16 * 1024;
export const OTA_MAX_LIFETIME_MS = 72 * 60 * 60 * 1000;
export const OTA_OFFER_WRITE_INTERVAL_MS = 5 * 60 * 1000;
export const OTA_STATUS_STALE_MS = 15 * 60 * 1000;

export function otaOffersEnabled(): boolean { return process.env.DINODIA_NATIVE_OTA_OFFERS_ENABLED === 'true'; }

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const V2_KEYS = ['version', 'releaseId', 'releaseVersion', 'channel', 'targetArch', 'minimumApiVersion', 'apiVersion', 'minimumStoreSchemaVersion',
  'storeSchemaVersion', 'artifactUrl', 'artifactSha256', 'signingKeyId', 'releasedAt', 'expiresAt', 'rollbackPolicy', 'attemptId', 'sequence',
  'sourceCommit', 'artifactSize', 'targetHubSerials', 'minimumPredecessorVersion', 'maximumPredecessorVersion', 'storeWriteCompatibility', 'activation'];

// Only the fields Platform itself reads; the full signed payload is stored verbatim and the Hub re-verifies it.
export type OfferPayload = { version: number; releaseId: string; releaseVersion: string; attemptId: string; sequence: number; channel: string; targetArch: string;
  artifactUrl: string; artifactSha256: string; releasedAt: string; expiresAt: string; targetHubSerials: string[] } & Record<string, unknown>;
export type OfferEnvelope = { payload: OfferPayload; signature: string };
export type ValidatedOffer = { payload: OfferPayload; signature: string; manifestDigest: string; expiresAt: Date };
type Db = Prisma.TransactionClient;

function bad(code: string): never { throw new Stage1AuthError(400, code); }

function allowedHosts(): string[] {
  return String(process.env.DINODIA_OTA_ARTIFACT_HOSTS || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
}

/** Platform-side checks on an offer before it is stored. The Hub repeats the security-critical ones. */
export function validateOfferEnvelope(envelope: unknown, hubSerial: string, now: Date): ValidatedOffer {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || Object.keys(envelope as object).sort().join('|') !== 'payload|signature') bad('hub_update_offer_envelope_invalid');
  const { payload, signature } = envelope as OfferEnvelope;
  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > OTA_ENVELOPE_MAX_BYTES) bad('hub_update_offer_envelope_invalid');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).sort().join('|') !== [...V2_KEYS].sort().join('|')
    || payload.version !== 2) bad('hub_update_offer_payload_invalid');
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{80,100}$/.test(signature)) bad('hub_update_offer_signature_invalid');
  if (!Array.isArray(payload.targetHubSerials) || payload.targetHubSerials.length < 1 || payload.targetHubSerials.length > 100
    || !payload.targetHubSerials.includes(hubSerial)) bad('hub_update_offer_hub_not_targeted');
  // The pilot targets one Hub (D29). Widening is a separate, explicitly approved step.
  const maxHubs = Math.max(1, Number(process.env.DINODIA_OTA_MAX_TARGET_HUBS || 1) || 1);
  if (payload.targetHubSerials.length > maxHubs) bad('hub_update_offer_too_many_hubs');
  if (!Number.isSafeInteger(payload.sequence) || payload.sequence < 1) bad('hub_update_offer_payload_invalid');
  if (typeof payload.releaseId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(payload.releaseId)
    || typeof payload.attemptId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(payload.attemptId)
    || typeof payload.releaseVersion !== 'string' || payload.releaseVersion.length > 96) bad('hub_update_offer_payload_invalid');
  if (typeof payload.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(payload.artifactSha256)) bad('hub_update_offer_payload_invalid');
  if (payload.channel !== 'stable' || payload.targetArch !== 'aarch64') bad('hub_update_offer_target_unsupported');
  let url: URL;
  try { url = new URL(String(payload.artifactUrl)); } catch { bad('hub_update_offer_artifact_url_invalid'); }
  const hosts = allowedHosts();
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')
    || !hosts.includes(url.hostname.toLowerCase())) bad('hub_update_offer_artifact_host_not_allowed');
  if (!url.pathname.endsWith(`/${payload.artifactSha256}.tar.gz`)) bad('hub_update_offer_artifact_url_invalid');
  const expiresAt = new Date(String(payload.expiresAt));
  const releasedAt = new Date(String(payload.releasedAt));
  if (!Number.isFinite(expiresAt.getTime()) || !Number.isFinite(releasedAt.getTime())
    || expiresAt.getTime() <= now.getTime() || expiresAt.getTime() - releasedAt.getTime() > OTA_MAX_LIFETIME_MS) bad('hub_update_offer_expiry_invalid');
  const publicKey = String(process.env.DINODIA_OTA_RELEASE_PUBLIC_KEY || '').replaceAll('\\n', '\n');
  if (publicKey) {
    let verified = false;
    try { verified = crypto.verify(null, Buffer.from(canonicalJson(payload), 'utf8'), crypto.createPublicKey(publicKey), Buffer.from(signature, 'base64url')); } catch { verified = false; }
    if (!verified) bad('hub_update_offer_signature_invalid');
  }
  return { payload, signature, manifestDigest: crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex'), expiresAt };
}

export type OfferInput = { hubInstallationId: string; mode: 'STAGE' | 'ACTIVATE'; envelope: unknown };

export async function createHubUpdateOffer(tx: Db, actor: { id: string; role: string }, input: OfferInput, now = new Date()) {
  if (!otaOffersEnabled()) throw new Stage1AuthError(503, 'hub_update_offers_disabled');
  refuseSingleOfferActivation(input.mode);
  const hub = await tx.hubInstallation.findUnique({ where: { id: input.hubInstallationId }, select: { id: true, homeId: true, serialNumberSnapshot: true, state: true } });
  if (!hub) throw new Stage1AuthError(404, 'hub_update_hub_unavailable');
  const offer = validateOfferEnvelope(input.envelope, hub.serialNumberSnapshot, now);
  const existing = await tx.hubUpdateOffer.findUnique({ where: { hubInstallationId_attemptId: { hubInstallationId: hub.id, attemptId: offer.payload.attemptId } } });
  if (existing) {
    if (existing.manifestDigest === offer.manifestDigest) return { offer: summarize(existing), idempotent: true };
    throw new Stage1AuthError(409, 'hub_update_attempt_reused');
  }
  await reconcileHubUpdateOffers(tx, { hubInstallationIds: [hub.id] }, now);
  await assertNoUnresolvedActivation(tx, hub.id);
  const latest = await tx.hubUpdateOffer.findFirst({ where: { hubInstallationId: hub.id }, orderBy: { sequence: 'desc' }, select: { sequence: true } });
  if (latest && offer.payload.sequence <= latest.sequence) throw new Stage1AuthError(409, 'hub_update_sequence_not_newer');
  const live = await tx.hubUpdateOffer.findFirst({ where: { hubInstallationId: hub.id, state: 'OFFERED' }, select: { id: true } });
  if (live) throw new Stage1AuthError(409, 'hub_update_offer_already_active');
  const created = await tx.hubUpdateOffer.create({ data: {
    hubInstallationId: hub.id, releaseId: offer.payload.releaseId, releaseVersion: offer.payload.releaseVersion, attemptId: offer.payload.attemptId,
    sequence: offer.payload.sequence, mode: input.mode, envelope: { payload: offer.payload, signature: offer.signature } as unknown as Prisma.InputJsonValue, manifestDigest: offer.manifestDigest,
    artifactSha256: offer.payload.artifactSha256, expiresAt: offer.expiresAt, createdByEmployeeId: actor.id,
  } });
  await audit(tx, hub.homeId, actor.id, 'hub_update_offer_created', created.id, { hubInstallationId: hub.id, releaseId: created.releaseId, sequence: created.sequence, mode: created.mode, manifestDigest: created.manifestDigest });
  return { offer: summarize(created), idempotent: false };
}

/** A fresh offer must never race a lease whose result is still unknown. */
async function assertNoUnresolvedActivation(tx: Db, hubInstallationId: string, resumingOfferId?: string) {
  // Paused counts too: a paused offer can already have leased. Callers reconcile first, which records supersession.
  const rows = await tx.hubUpdateOffer.findMany({ where: { hubInstallationId, state: { in: ['PAUSED', 'EXPIRED', 'REVOKED'] }, mode: 'ACTIVATE', ...(resumingOfferId ? { id: { not: resumingOfferId } } : {}) },
    include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } } });
  if (rows.some((row) => activationUnresolved(row, row.hubInstallation))) throw new Stage1AuthError(409, 'hub_update_activation_unresolved');
}

export type OfferAction = 'pause' | 'resume' | 'revoke';

export async function transitionHubUpdateOffer(tx: Db, actor: { id: string; role: string }, offerId: string, action: OfferAction, now = new Date()) {
  const target = await tx.hubUpdateOffer.findUnique({ where: { id: offerId }, select: { hubInstallationId: true } });
  if (!target) throw new Stage1AuthError(404, 'hub_update_offer_unavailable');
  await reconcileHubUpdateOffers(tx, { hubInstallationIds: [target.hubInstallationId] }, now);
  const offer = await tx.hubUpdateOffer.findUnique({ where: { id: offerId }, include: { hubInstallation: { select: { homeId: true } } } });
  if (!offer) throw new Stage1AuthError(404, 'hub_update_offer_unavailable');
  const next = action === 'pause' ? 'PAUSED' : action === 'resume' ? 'OFFERED' : 'REVOKED';
  if (offer.state === next) return { offer: summarize(offer), idempotent: true };
  const allowed = action === 'pause' ? offer.state === 'OFFERED' : action === 'resume' ? offer.state === 'PAUSED' && offer.expiresAt.getTime() > now.getTime() : offer.state === 'OFFERED' || offer.state === 'PAUSED';
  if (!allowed) throw new Stage1AuthError(409, 'hub_update_offer_transition_invalid');
  if (next === 'OFFERED') {
    refuseSingleOfferActivation(offer.mode);
    const live = await tx.hubUpdateOffer.findFirst({ where: { hubInstallationId: offer.hubInstallationId, state: 'OFFERED' }, select: { id: true } });
    if (live) throw new Stage1AuthError(409, 'hub_update_offer_already_active');
    await assertNoUnresolvedActivation(tx, offer.hubInstallationId, offer.id);
  }
  let updated;
  try {
    updated = await tx.hubUpdateOffer.update({
      where: { id: offer.id, state: offer.state },
      data: { state: next, stateChangedAt: now, stateChangedByEmployeeId: actor.id },
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025') {
      throw new Stage1AuthError(409, 'hub_update_offer_transition_conflict');
    }
    throw error;
  }
  await audit(tx, offer.hubInstallation.homeId, actor.id, `hub_update_offer_${action}`, offer.id, { hubInstallationId: offer.hubInstallationId, releaseId: offer.releaseId, from: offer.state, to: next });
  return { offer: summarize(updated), idempotent: false };
}

async function audit(tx: Db, homeId: string | null, actorId: string, action: string, targetId: string, metadata: Record<string, unknown>) {
  await tx.auditEvent.create({ data: { homeId, actorType: 'EMPLOYEE', actorId, category: 'MANAGEMENT', action, targetType: 'HubUpdateOffer', targetId, metadata: metadata as Prisma.InputJsonObject,
    purgeAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000) } });
}

type OfferRow = { id: string; hubInstallationId: string; releaseId: string; releaseVersion: string; attemptId: string; sequence: number; mode: string; state: string;
  manifestDigest: string; artifactSha256: string; expiresAt: Date; createdAt: Date; stateChangedAt: Date; firstOfferedAt: Date | null; lastOfferedAt: Date | null; offerCount: number };
function summarize(offer: OfferRow) {
  return { id: offer.id, hubInstallationId: offer.hubInstallationId, releaseId: offer.releaseId, releaseVersion: offer.releaseVersion, attemptId: offer.attemptId,
    sequence: offer.sequence, mode: offer.mode, state: offer.state, manifestDigest: offer.manifestDigest, artifactSha256: offer.artifactSha256,
    expiresAt: offer.expiresAt.toISOString(), createdAt: offer.createdAt.toISOString(), stateChangedAt: offer.stateChangedAt.toISOString(),
    firstOfferedAt: offer.firstOfferedAt ? offer.firstOfferedAt.toISOString() : null, lastOfferedAt: offer.lastOfferedAt ? offer.lastOfferedAt.toISOString() : null, offerCount: offer.offerCount };
}

/**
 * The offer to attach to ONE Hub's authenticated poll, or null. Cheap by design: one indexed read,
 * and a bounded write at most every five minutes per offer. Eligibility is stable Hub identity,
 * an OFFERED (not paused/revoked) offer that has not expired, and a Hub that reported trust ready.
 */
export async function selectOfferForHub(db: Db, hub: { id: string }, now = new Date()) {
  if (!otaOffersEnabled()) return null;
  const offer = await db.hubUpdateOffer.findFirst({ where: { hubInstallationId: hub.id, state: 'OFFERED', expiresAt: { gt: now } }, orderBy: { sequence: 'desc' } });
  if (!offer) return null; // the common case: one indexed read, no write
  const trust = await db.hubInstallation.findUnique({ where: { id: hub.id }, select: { updaterTrustState: true, updatePhase: true, updateReleaseId: true, updateAttemptId: true, activeReleaseVersion: true } });
  if (!trust || String(trust.updaterTrustState || '').toUpperCase() !== 'READY') return null;
  // An activation the expansion policy would refuse today is withheld, however it was created.
  if (offer.mode === 'ACTIVATE' && await expansionBlocker(db, offer, [hub.id], now, offer.createdAt)) return null;
  // Once the Hub reports this exact release active there is nothing left to offer: stop the
  // per-poll bandwidth and the bounded offer-bookkeeping writes.
  if (trust.updatePhase === 'active' && trust.activeReleaseVersion === offer.releaseVersion && reportMatches(offer, trust)) return null;
  // This conditional step is the issuance point: a stop or retirement that committed first wins. A lease
  // already issued cannot be recalled, so its time is recorded for the unresolved-activation rule.
  if (offer.mode === 'ACTIVATE') {
    const open = { id: offer.id, hubInstallationId: hub.id, state: 'OFFERED', expiresAt: { gt: now } };
    const recent = offer.authorizedAt && now.getTime() - offer.authorizedAt.getTime() < OTA_AUTHORIZED_WRITE_INTERVAL_MS;
    const issued = recent
      ? Boolean(await db.hubUpdateOffer.findFirst({ where: open }))
      : (await db.hubUpdateOffer.updateMany({ where: open, data: { authorizedAt: now } })).count === 1;
    if (!issued) return null;
  }
  // Delivery is recorded only for an offer that really goes out: a poll that lost to Pause or Stop must not
  // leave a row that looks delivered, because that would hold the Hub as possibly installing.
  if (!offer.lastOfferedAt || now.getTime() - offer.lastOfferedAt.getTime() >= OTA_OFFER_WRITE_INTERVAL_MS) {
    await db.hubUpdateOffer.update({ where: { id: offer.id }, data: { lastOfferedAt: now, offerCount: { increment: 1 }, ...(offer.firstOfferedAt ? {} : { firstOfferedAt: now }) } });
  }
  return { offerId: offer.id, mode: offer.mode === 'ACTIVATE' ? 'activate' : 'stage', envelope: offer.envelope, activationLeaseMs: offer.mode === 'ACTIVATE' ? Math.min(20_000, offer.expiresAt.getTime() - now.getTime()) : null };
}

export type Progress = 'PAUSED' | 'REVOKED' | 'EXPIRED' | 'AWAITING_CONFIRMATION' | 'OFFERED' | 'DOWNLOADED' | 'DEFERRED' | 'INSTALLING' | 'LOCALLY_HEALTHY' | 'CLOUD_CONFIRMED'
  | 'ROLLED_BACK' | 'MANUAL_RECOVERY' | 'FAILED' | 'STALE_UNKNOWN';

type HubStatus = { updatePhase: string; updateReleaseId: string | null; updateAttemptId: string | null; activeReleaseVersion: string | null; updateResultCode: string | null;
  updateStatusAt: Date | null; updateBusy: boolean; lastSuccessfulSyncAt: Date | null };
type ProgressOffer = { state: string; releaseId: string; releaseVersion: string; attemptId: string; expiresAt: Date; lastOfferedAt: Date | null;
  mode?: string; authorizedAt?: Date | null; outcome?: string | null; expansionOverrideAt?: Date | null; restProof?: string | null; restProvenAt?: Date | null };

/**
 * Honest per-Hub progress. A stale report is never read as proof of anything, and "locally
 * healthy" (the Hub says its new build is serving) stays distinct from "cloud confirmed" (the
 * Hub then completed an authenticated sync after the install). A recorded result is history:
 * a later report about something else does not change it.
 */
export function classifyProgress(offer: ProgressOffer, hub: HubStatus, now = new Date()): Progress {
  const row = { ...offer, mode: offer.mode ?? 'ACTIVATE' };
  if (row.outcome === 'CONFIRMED' || row.state === 'COMPLETED' || reportedOutcome(row, hub) === 'CONFIRMED') return 'CLOUD_CONFIRMED';
  const recorded = (row.outcome && row.outcome !== 'CONFIRMED' ? row.outcome : null) as Progress | null;
  const ended = row.state === 'REVOKED' || row.state === 'EXPIRED' || row.expiresAt.getTime() <= now.getTime();
  const mine = reportMatches(row, hub);
  const fresh = hub.updateStatusAt && now.getTime() - hub.updateStatusAt.getTime() <= OTA_STATUS_STALE_MS;
  const code = String(hub.updateResultCode || '');
  if (mine) {
    const proven = reportedOutcome(row, hub);
    if (proven && proven !== 'CONFIRMED') return proven;
    if (hub.updatePhase === 'active' && hub.activeReleaseVersion === row.releaseVersion) return fresh ? 'LOCALLY_HEALTHY' : 'STALE_UNKNOWN';
  }
  if (recorded) return recorded;
  if (ended && activationUnresolved(row, hub) && !(mine && fresh)) return 'AWAITING_CONFIRMATION';
  if (row.state === 'REVOKED') return 'REVOKED';
  if (mine) {
    if (hub.updatePhase === 'failed') return 'FAILED';
    if (code.startsWith('DEFERRED_')) return fresh ? 'DEFERRED' : 'STALE_UNKNOWN';
    if (hub.updatePhase === 'staged') return fresh ? 'DOWNLOADED' : 'STALE_UNKNOWN';
    if (['downloading', 'verifying', 'maintenance', 'activating', 'health_check'].includes(hub.updatePhase)) return fresh ? 'INSTALLING' : 'STALE_UNKNOWN';
  }
  if (row.state === 'PAUSED' && !ended) return 'PAUSED';
  if (ended) return 'EXPIRED';
  return 'OFFERED';
}

/** The exact target Hub, release and window an approver must be shown before an offer exists or is resumed. */
export function approvalSummary(offer: { releaseId: string; releaseVersion: string; sequence: number; mode: string; expiresAt: Date; manifestDigest: string; envelope: unknown }) {
  const payload = ((offer.envelope as { payload?: Record<string, unknown> } | null)?.payload ?? {}) as Record<string, unknown>;
  const activation = (payload.activation ?? {}) as { notBefore?: string; window?: { timeZone: string; startMinute: number; endMinute: number } | null };
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  const window = activation.window ? `${activation.window.timeZone} ${hhmm(activation.window.startMinute)}-${hhmm(activation.window.endMinute)}` : 'ANY TIME (no window)';
  return { targetHubSerials: payload.targetHubSerials ?? [], releaseId: offer.releaseId, releaseVersion: offer.releaseVersion, sequence: offer.sequence, mode: offer.mode,
    installWindow: window, notBefore: activation.notBefore ?? null, offerValidUntil: offer.expiresAt.toISOString(), manifestDigest: offer.manifestDigest };
}

const FAILURE_PROGRESS: ReadonlySet<Progress> = new Set(['ROLLED_BACK', 'MANUAL_RECOVERY', 'FAILED']);
export const WAVE_STOP_PROGRESS: ReadonlySet<Progress> = new Set(['ROLLED_BACK', 'MANUAL_RECOVERY', 'FAILED', 'STALE_UNKNOWN']);

export type GateRow = Parameters<typeof classifyProgress>[0] & { hubInstallationId: string; offerCount: number; authorizedAt: Date | null; expansionOverrideAt: Date | null;
  hubInstallation: Parameters<typeof classifyProgress>[1] };

/**
 * Hubs on which a release has been tried and not yet proven. Stopping or expiring a wave does not clear
 * this: only cloud confirmation, or an explicit CXO override, does. An offer that never reached its Hub
 * proves and risks nothing, so it is ignored once ended.
 */
export function unprovenHubs(rows: GateRow[], now: Date): Map<string, Progress> {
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
 * THE expansion policy, used when an activation is started, resumed and delivered: earlier attempts at the
 * same release must be proven before it reaches any OTHER Hub. Retrying the unproven Hubs themselves stays
 * possible: that is not expansion. `before` limits "earlier" to offers made no later than the one asking.
 */
export async function expansionBlocker(db: Db, offer: { releaseId: string; attemptId: string }, targetHubIds: Array<string | null>, now: Date, before?: Date): Promise<string | null> {
  const found = await db.hubUpdateOffer.findMany({ where: { releaseId: offer.releaseId, attemptId: { not: offer.attemptId } }, include: { hubInstallation: { select: HUB_EVIDENCE_SELECT } } });
  const earlier = before ? found.filter((row) => row.createdAt.getTime() <= before.getTime()) : found;
  const unproven = unprovenHubs(earlier as GateRow[], now);
  if (!unproven.size || targetHubIds.every((id) => id !== null && unproven.has(id))) return null;
  return [...unproven.values()].some((progress) => WAVE_STOP_PROGRESS.has(progress)) ? 'hub_update_wave_blocked_by_failure' : 'hub_update_wave_previous_not_confirmed';
}

/**
 * The single-offer path predates waves and has none of their eligibility checks, so it can no longer start
 * or resume an activation. It still stages, pauses and stops. Activation goes through a signed wave.
 */
function refuseSingleOfferActivation(mode: string): void {
  if (mode === 'ACTIVATE') throw new Stage1AuthError(409, 'hub_update_activation_requires_wave');
}
