import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), ts = require('typescript');
class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const load = (file, deps) => {
  const module = { exports: {} };
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText)((id) => deps[id] ?? require(id), module, module.exports);
  return module.exports;
};
const lifecycle = load('src/lib/hubUpdateLifecycle.ts', {});
const offers = load('src/lib/hubUpdateOffers.ts', { '@/lib/stage1Auth': { Stage1AuthError: AuthError }, '@/lib/hubUpdateLifecycle': lifecycle });
const observation = load('src/lib/hubUpdateObservation.ts', {});
const waves = load('src/lib/hubUpdateWaves.ts', { '@/lib/stage1Auth': { Stage1AuthError: AuthError }, '@/lib/hubUpdateOffers': offers, '@/lib/hubUpdateLifecycle': lifecycle });

const NOW = new Date('2026-12-05T12:00:00Z');
const CXO = { id: '33333333-3333-4333-8333-333333333333', role: 'CXO' };
const OPS = { id: '44444444-4444-4444-8444-444444444444', role: 'SENIOR_OPERATIONS_MANAGER' };
const keys = crypto.generateKeyPairSync('ed25519');
const hub = (n, extra = {}) => ({ id: `hub-${n}`, homeId: `home-${n}`, serialNumberSnapshot: `PI-${n}`, state: 'ACTIVE', lifecycleStatus: 'ACTIVE', updaterTrustState: 'READY',
  activeReleaseVersion: '2.0.2', updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null, updateResultCode: null, updateStatusAt: null, updateBusy: false, lastSuccessfulSyncAt: null, lastSeenAt: NOW, ...extra });

function envelope(overrides = {}) {
  const sha = 'b'.repeat(64);
  const payload = {
    version: 2, releaseId: 'native-v2-aaaaaaaaaaaaaaaaaaaaaaaa', releaseVersion: '2.0.3', channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2,
    minimumStoreSchemaVersion: 10, storeSchemaVersion: 10, artifactUrl: `https://hub-releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha,
    signingKeyId: 'DINODIA-RELEASE-1', releasedAt: '2026-12-05T11:00:00Z', expiresAt: '2026-12-06T11:00:00Z', rollbackPolicy: 'restore-previous-release-keep-store', attemptId: 'wave-1',
    sequence: 5, sourceCommit: 'c'.repeat(40), artifactSize: 9_000_000, targetHubSerials: ['PI-1'], minimumPredecessorVersion: '2.0.2', maximumPredecessorVersion: '2.0.2',
    storeWriteCompatibility: 'backward-compatible-writes', activation: { notBefore: '2026-12-05T11:00:00Z', jitterSeconds: 0, window: { timeZone: 'Europe/London', startMinute: 60, endMinute: 240 } }, ...overrides,
  };
  return { payload, signature: crypto.sign(null, Buffer.from(offers.canonicalJson(payload)), keys.privateKey).toString('base64url') };
}
const ON = { DINODIA_NATIVE_OTA_OFFERS_ENABLED: 'true', DINODIA_OTA_ARTIFACT_HOSTS: 'hub-releases.example.invalid', DINODIA_OTA_MAX_TARGET_HUBS: '3',
  DINODIA_OTA_RELEASE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }) };
async function withEnv(vars, run) {
  const prior = {};
  for (const [key, value] of Object.entries(vars)) { prior[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await run(); } finally { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

function fakeDb(hubs, seed = []) {
  const rows = [...seed]; const audits = []; let counter = 0;
  const byId = (id) => hubs.find((h) => h.id === id);
  const match = (r, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return v.some((branch) => match(r, branch));
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    if (v && typeof v === 'object' && 'not' in v) return r[k] !== v.not;
    if (v && typeof v === 'object' && 'gt' in v) return r[k] > v.gt;
    if (v && typeof v === 'object' && 'lt' in v) return r[k] < v.lt;
    return (r[k] ?? null) === v;
  });
  const withHub = (r) => ({ ...r, hubInstallation: byId(r.hubInstallationId) });
  return { rows, audits,
    hubInstallation: {
      findMany: async ({ where }) => hubs.filter((h) => where.serialNumberSnapshot.in.includes(h.serialNumberSnapshot)),
      findUniqueOrThrow: async ({ where }) => byId(where.id),
    },
    hubUpdateOffer: {
      findMany: async ({ where = {}, include } = {}) => rows.filter((r) => match(r, where)).map((r) => (include ? withHub(r) : r)),
      findFirst: async ({ where }) => rows.find((r) => match(r, where)) || null,
      groupBy: async ({ where }) => [...new Set(rows.filter((r) => match(r, where)).map((r) => r.hubInstallationId))]
        .map((id) => ({ hubInstallationId: id, _max: { sequence: Math.max(...rows.filter((r) => r.hubInstallationId === id).map((r) => r.sequence)) } })),
      create: async ({ data }) => {
        if (rows.some((r) => r.hubInstallationId === data.hubInstallationId && r.attemptId === data.attemptId)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        counter += 1; const row = { id: `offer-${counter}`, createdAt: NOW, stateChangedAt: NOW, firstOfferedAt: null, lastOfferedAt: null, offerCount: 0, state: 'OFFERED', ...data }; rows.push(row); return row;
      },
      updateMany: async ({ where, data }) => { const found = rows.filter((r) => match(r, where)); found.forEach((r) => Object.assign(r, data)); return { count: found.length }; },
    },
    auditEvent: { create: async ({ data }) => { audits.push(data); } },
  };
}

test('a wave is exactly the signed Hub list: preview shows every target and starts all of them atomically as ACTIVATE offers', () => withEnv(ON, async () => {
  const db = fakeDb([hub(1), hub(2)]);
  const env = envelope({ targetHubSerials: ['PI-1', 'PI-2'] });
  const preview = await waves.previewHubUpdateWave(db, env, NOW);
  assert.equal(preview.canStart, true);
  assert.deepEqual(preview.targets.map((t) => [t.hubSerial, t.eligible]), [['PI-1', true], ['PI-2', true]]);
  assert.equal(preview.summary.installWindow, 'Europe/London 01:00-04:00');
  const result = await waves.startHubUpdateWave(db, CXO, env, preview.summary.manifestDigest, NOW);
  assert.deepEqual([result.offers, result.idempotent], [2, false]);
  assert.deepEqual(db.rows.map((r) => [r.hubInstallationId, r.mode, r.attemptId]), [['hub-1', 'ACTIVATE', 'wave-1'], ['hub-2', 'ACTIVATE', 'wave-1']]);
  assert.equal(db.audits.filter((a) => a.action === 'hub_update_wave_started').length, 2);
  // Replaying the identical start is idempotent and creates nothing new.
  const replay = await waves.startHubUpdateWave(db, CXO, env, preview.summary.manifestDigest, NOW);
  assert.equal(replay.idempotent, true); assert.equal(db.rows.length, 2);
}));

test('nothing starts unless the approver echoes the exact digest, and one ineligible Hub blocks the whole wave', () => withEnv(ON, async () => {
  const env = envelope({ targetHubSerials: ['PI-1', 'PI-2'] });
  const db = fakeDb([hub(1), hub(2, { updaterTrustState: 'UNPROVISIONED' })]);
  const preview = await waves.previewHubUpdateWave(db, env, NOW);
  assert.equal(preview.canStart, false);
  assert.equal(preview.targets.find((t) => t.hubSerial === 'PI-2').reason, 'hub_trust_not_ready');
  await assert.rejects(() => waves.startHubUpdateWave(db, CXO, env, 'f'.repeat(64), NOW), { code: 'hub_update_wave_confirmation_mismatch' });
  await assert.rejects(() => waves.startHubUpdateWave(db, CXO, env, preview.summary.manifestDigest, NOW), { code: 'hub_update_wave_target_hub_trust_not_ready' });
  assert.equal(db.rows.length, 0);
  // An unknown serial in the signed list is also refused as a whole.
  const unknown = envelope({ targetHubSerials: ['PI-1', 'PI-9'] });
  const db2 = fakeDb([hub(1)]);
  const p2 = await waves.previewHubUpdateWave(db2, unknown, NOW);
  assert.equal(p2.targets.find((t) => t.hubSerial === 'PI-9').reason, 'hub_not_enrolled');
  await assert.rejects(() => waves.startHubUpdateWave(db2, CXO, unknown, p2.summary.manifestDigest, NOW), { code: 'hub_update_wave_target_hub_not_enrolled' });
  assert.equal(db2.rows.length, 0);
}));

test('the pilot cap and the signature still apply to every target, and a tampered manifest is refused', () => withEnv({ ...ON, DINODIA_OTA_MAX_TARGET_HUBS: '1' }, async () => {
  const db = fakeDb([hub(1), hub(2)]);
  await assert.rejects(() => waves.previewHubUpdateWave(db, envelope({ targetHubSerials: ['PI-1', 'PI-2'] }), NOW), { code: 'hub_update_offer_too_many_hubs' });
  const tampered = envelope(); tampered.payload.targetHubSerials = ['PI-2'];
  await assert.rejects(() => waves.previewHubUpdateWave(db, tampered, NOW), { code: 'hub_update_offer_signature_invalid' });
  await withEnv({ DINODIA_NATIVE_OTA_OFFERS_ENABLED: undefined }, () => assert.rejects(() => waves.previewHubUpdateWave(db, envelope(), NOW), { code: 'hub_update_offers_disabled' }));
}));

test('waves advance manually: the next wave waits until every Hub in earlier waves is cloud confirmed, and any failure blocks it', () => withEnv(ON, async () => {
  const first = envelope({ attemptId: 'wave-1', targetHubSerials: ['PI-1'] });
  const second = envelope({ attemptId: 'wave-2', sequence: 6, targetHubSerials: ['PI-2'] });
  const h1 = hub(1); const db = fakeDb([h1, hub(2)]);
  const p1 = await waves.previewHubUpdateWave(db, first, NOW);
  await waves.startHubUpdateWave(db, CXO, first, p1.summary.manifestDigest, NOW);
  // Wave 1 still installing: wave 2 cannot start.
  let p2 = await waves.previewHubUpdateWave(db, second, NOW);
  assert.deepEqual([p2.canStart, p2.blocker], [false, 'hub_update_wave_previous_not_confirmed']);
  await assert.rejects(() => waves.startHubUpdateWave(db, CXO, second, p2.summary.manifestDigest, NOW), { code: 'hub_update_wave_previous_not_confirmed' });
  // A rollback on wave 1 is a stop signal.
  Object.assign(h1, { updatePhase: 'rolled_back', updateReleaseId: first.payload.releaseId, updateAttemptId: 'wave-1', updateStatusAt: NOW });
  p2 = await waves.previewHubUpdateWave(db, second, NOW);
  assert.equal(p2.blocker, 'hub_update_wave_blocked_by_failure');
  // Cloud confirmed (active on the release, then an authenticated sync after the report): wave 2 may start.
  Object.assign(h1, { updatePhase: 'active', activeReleaseVersion: '2.0.3', updateStatusAt: new Date(NOW.getTime() - 60_000), lastSuccessfulSyncAt: NOW });
  p2 = await waves.previewHubUpdateWave(db, second, NOW);
  assert.deepEqual([p2.canStart, p2.blocker], [true, null]);
  await waves.startHubUpdateWave(db, CXO, second, p2.summary.manifestDigest, NOW);
  const rollouts = await waves.listHubUpdateRollouts(db, NOW);
  assert.equal(rollouts.length, 1);
  assert.deepEqual(rollouts[0].waves.map((w) => [w.waveId, w.state]), [['wave-2', 'LIVE'], ['wave-1', 'COMPLETED']]);
  assert.equal(rollouts[0].waves[1].hubs[0].progress, 'CLOUD_CONFIRMED');
}));

test('pause and stop act on the whole wave for CXO and operations manager; stopped stays stopped', () => withEnv(ON, async () => {
  const env = envelope({ targetHubSerials: ['PI-1', 'PI-2'] });
  const db = fakeDb([hub(1), hub(2)]);
  const p = await waves.previewHubUpdateWave(db, env, NOW);
  await waves.startHubUpdateWave(db, CXO, env, p.summary.manifestDigest, NOW);
  const paused = await waves.transitionHubUpdateWave(db, OPS, env.payload.releaseId, 'wave-1', 'pause', NOW);
  assert.equal(paused.changed, 2); assert.ok(db.rows.every((r) => r.state === 'PAUSED'));
  let list = await waves.listHubUpdateRollouts(db, NOW);
  assert.equal(list[0].waves[0].state, 'PAUSED');
  await assert.rejects(() => waves.transitionHubUpdateWave(db, OPS, env.payload.releaseId, 'wave-1', 'resume', NOW), { code: 'employee_role_denied' }, 'Senior Ops cannot resume, even if called outside the route');
  assert.equal((await waves.transitionHubUpdateWave(db, CXO, env.payload.releaseId, 'wave-1', 'resume', NOW)).changed, 2);
  assert.equal((await waves.transitionHubUpdateWave(db, OPS, env.payload.releaseId, 'wave-1', 'revoke', NOW)).changed, 2);
  assert.ok(db.rows.every((r) => r.state === 'REVOKED'));
  assert.equal((await waves.transitionHubUpdateWave(db, CXO, env.payload.releaseId, 'wave-1', 'resume', NOW)).changed, 0);
  list = await waves.listHubUpdateRollouts(db, NOW);
  assert.equal(list[0].waves[0].state, 'STOPPED');
  assert.equal(db.audits.filter((a) => a.action === 'hub_update_wave_revoke').length, 2);
  await assert.rejects(() => waves.transitionHubUpdateWave(db, CXO, env.payload.releaseId, 'missing', 'pause', NOW), { code: 'hub_update_wave_unavailable' });
}));

test('routes: start is CXO-only with recent sign-in, stop is CXO or operations manager, resume is CXO-only, all same-origin and bounded', () => {
  const start = fs.readFileSync('src/app/api/company/hub-updates/waves/route.ts', 'utf8');
  assert.match(start, /requireEmployeeRecentAuth\(request, \['CXO'\]\)/);
  assert.match(start, /isolationLevel: 'Serializable'/);
  const action = fs.readFileSync('src/app/api/company/hub-updates/waves/action/route.ts', 'utf8');
  assert.match(action, /requireEmployeeRecentAuth\(request, \['CXO', 'SENIOR_OPERATIONS_MANAGER'\]\)/);
  assert.match(action, /action === 'resume' && actor.role !== 'CXO'/);
  const shared = fs.readFileSync('src/app/api/company/hub-updates/waves/shared.ts', 'utf8');
  assert.match(shared, /hub_update_origin_required/);
  const preview = fs.readFileSync('src/app/api/company/hub-updates/waves/preview/route.ts', 'utf8');
  assert.match(preview, /requireEmployee\(request, \['CXO'\]\)/);
});

// ---- retirement, unresolved activations and the expansion gate (OTA hardening) ----------------

const at = (iso) => new Date(iso);
const LATER = at('2026-12-07T12:00:00Z'); // after wave-1 expired
const nextEnvelope = (extra = {}) => envelope({ attemptId: 'wave-2', sequence: 6, releasedAt: '2026-12-07T11:00:00Z', expiresAt: '2026-12-08T11:00:00Z',
  activation: { notBefore: '2026-12-07T11:00:00Z', jitterSeconds: 0, window: { timeZone: 'Europe/London', startMinute: 60, endMinute: 240 } }, ...extra });
async function started(hubs, env = envelope()) {
  const db = fakeDb(hubs);
  const preview = await waves.previewHubUpdateWave(db, env, NOW);
  await waves.startHubUpdateWave(db, CXO, env, preview.summary.manifestDigest, NOW);
  return db;
}
const deliver = (row, when = NOW) => Object.assign(row, { offerCount: 1, firstOfferedAt: when, lastOfferedAt: when, authorizedAt: when });
const report = (h, phase, extra = {}) => Object.assign(h, { updatePhase: phase, updateReleaseId: envelope().payload.releaseId, updateAttemptId: 'wave-1', updateStatusAt: at('2026-12-05T12:05:00Z'),
  activeReleaseVersion: phase === 'active' ? '2.0.3' : '2.0.2', updateBusy: false, lastSuccessfulSyncAt: at('2026-12-05T12:06:00Z'), updateResultCode: phase === 'active' ? 'ACTIVATED' : null, ...extra });
const start = async (db, env, now) => waves.startHubUpdateWave(db, CXO, env, (await waves.previewHubUpdateWave(db, env, now)).summary.manifestDigest, now);
const onlyWave = async (db, now, id = 'wave-1') => (await waves.listHubUpdateRollouts(db, now))[0].waves.find((w) => w.waveId === id);

test('a confirmed offer is retired to COMPLETED with its evidence, and a later report cannot erase it', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1]);
  deliver(db.rows[0]); report(h1, 'active');
  const before = JSON.stringify(db.rows);
  assert.equal((await onlyWave(db, NOW)).state, 'COMPLETED');
  assert.equal(JSON.stringify(db.rows), before, 'listing writes nothing');
  await lifecycle.reconcileHubUpdateOffers(db, { hubInstallationIds: ['hub-1'] }, at('2026-12-05T12:06:00Z'));
  assert.deepEqual([db.rows[0].state, db.rows[0].outcome], ['COMPLETED', 'CONFIRMED']);
  assert.equal(db.rows[0].outcomeEvidence.attemptId, 'wave-1');
  report(h1, 'failed', { updateAttemptId: 'something-else', updateReleaseId: 'native-v2-bbbbbbbbbbbbbbbbbbbbbbbb', updateResultCode: 'DOWNLOAD_INTERRUPTED' });
  await lifecycle.reconcileHubUpdateOffers(db, {}, LATER);
  const wave = await onlyWave(db, LATER);
  assert.deepEqual([db.rows[0].state, wave.state, wave.hubs[0].progress, wave.canStop], ['COMPLETED', 'COMPLETED', 'CLOUD_CONFIRMED', false]);
}));

test('stale or mismatched evidence never completes an offer', () => withEnv(ON, async () => {
  for (const [label, extra] of [
    ['no sync after the report', { lastSuccessfulSyncAt: at('2026-12-05T12:04:00Z') }],
    ['another attempt', { updateAttemptId: 'wave-0' }],
    ['another release', { updateReleaseId: 'native-v2-bbbbbbbbbbbbbbbbbbbbbbbb' }],
    ['another installed version', { activeReleaseVersion: '2.0.2' }],
  ]) {
    const h1 = hub(1); const db = await started([h1]);
    deliver(db.rows[0]); report(h1, 'active', extra);
    await lifecycle.reconcileHubUpdateOffers(db, {}, at('2026-12-05T12:10:00Z'));
    assert.deepEqual([db.rows[0].state, db.rows[0].outcome ?? null], ['OFFERED', null], label);
  }
}));

test('an undelivered offer that expires frees its Hub automatically; nothing is written until a start', () => withEnv(ON, async () => {
  const db = await started([hub(1)]);
  const wave = await onlyWave(db, LATER);
  assert.deepEqual([wave.state, wave.canStop, wave.expansionBlock], ['EXPIRED', false, null]);
  const preview = await waves.previewHubUpdateWave(db, nextEnvelope(), LATER);
  assert.equal(preview.canStart, true);
  assert.equal(db.rows[0].state, 'OFFERED', 'preview is read-only');
  await start(db, nextEnvelope(), LATER);
  assert.deepEqual(db.rows.map((r) => r.state), ['EXPIRED', 'OFFERED']);
  assert.equal((await waves.transitionHubUpdateWave(db, CXO, envelope().payload.releaseId, 'wave-1', 'resume', LATER)).changed, 0);
}));

test('an attempt already admitted blocks a new offer until its result is known, even after stop or expiry', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1]);
  deliver(db.rows[0]);
  const stopped = await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'wave-1', 'revoke', at('2026-12-05T12:01:00Z'));
  assert.equal(stopped.admitted, 1, 'the operator is told the Hub may still be installing');
  let wave = await onlyWave(db, at('2026-12-05T12:02:00Z'));
  assert.deepEqual([wave.state, wave.hubs[0].progress], ['AWAITING_CONFIRMATION', 'AWAITING_CONFIRMATION']);
  const newer = nextEnvelope({ releaseId: 'native-v2-cccccccccccccccccccccccc' });
  assert.equal((await waves.previewHubUpdateWave(db, newer, LATER)).targets[0].reason, 'hub_activation_unresolved');
  await assert.rejects(() => start(db, newer, LATER), { code: 'hub_update_wave_target_hub_activation_unresolved' });
  // An old idle report and a later sync that carries no updater status prove nothing (§15.ag finding 1).
  Object.assign(h1, { updatePhase: 'idle', updateStatusAt: at('2026-12-04T00:00:00Z'), lastSuccessfulSyncAt: at('2026-12-05T12:20:00Z') });
  await lifecycle.reconcileHubUpdateOffers(db, {}, LATER);
  assert.equal((await waves.previewHubUpdateWave(db, newer, LATER)).canStart, false);
  // Nor does a reading that may predate the last lease, or one that shows work or manual recovery.
  const observe = (extra) => lifecycle.recordRestObservation(db, 'hub-1', reading(extra));
  const fresh = at('2026-12-05T12:03:00Z');
  for (const [label, extra] of [
    ['asked at the settle bound', { askedAt: new Date(NOW.getTime() + lifecycle.OTA_OBSERVATION_SETTLE_MS) }],
    ['busy', { askedAt: fresh, busy: true }], ['manual recovery', { askedAt: fresh, manualRecovery: true }],
    ['maintenance', { askedAt: fresh, phase: 'maintenance', phaseDetail: 'maintenance' }], ['rolling back', { askedAt: fresh, phase: 'rolled_back', phaseDetail: 'rolling_back' }],
    ['staged but not deferred', { askedAt: fresh, phase: 'staged', phaseDetail: 'staged' }], ['unavailable', { askedAt: fresh, phase: 'unavailable', phaseDetail: 'unavailable' }],
    ['recovery failed', { askedAt: fresh, phase: 'failed', phaseDetail: 'failed', resultCode: 'RECOVERY_FAILED' }],
  ]) assert.equal((await observe(extra)).proven, 0, label);
  assert.equal((await waves.previewHubUpdateWave(db, newer, LATER)).canStart, false);
  assert.equal((await observe({ askedAt: fresh })).proven, 1);
  assert.equal(db.rows[0].restProof, 'OBSERVED');
  assert.equal((await waves.previewHubUpdateWave(db, newer, LATER)).canStart, true);
  // A lease recorded after the reading voids it.
  db.rows[0].authorizedAt = at('2026-12-05T12:02:30Z');
  assert.equal((await waves.previewHubUpdateWave(db, newer, LATER)).canStart, false);
}));

const reading = (extra = {}) => ({ askedAt: at('2026-12-05T12:30:00Z'), busy: false, manualRecovery: false, deferred: false, phase: 'idle', phaseDetail: 'idle', resultCode: null, ...extra });

test('only a report about this attempt that the updater cannot re-admit ends it', () => withEnv(ON, async () => {
  for (const [label, phase, extra, resolved] of [
    ['wrong attempt', 'rolled_back', { updateAttemptId: 'wave-0' }, false],
    ['wrong release', 'rolled_back', { updateReleaseId: 'native-v2-bbbbbbbbbbbbbbbbbbbbbbbb' }, false],
    ['resumable transfer', 'failed', { updateResultCode: 'DOWNLOAD_INCOMPLETE' }, false],
    ['interrupted before the switch', 'failed', { updateResultCode: 'INTERRUPTED_ATTEMPT_RESTORED' }, false],
    ['recovery failed', 'failed', { updateResultCode: 'RECOVERY_FAILED' }, false],
    ['manual recovery', 'failed', { updateResultCode: 'ROLLBACK_BLOCKED_STORE_INCOMPATIBLE' }, false],
    ['failed and consumed', 'failed', { updateResultCode: 'SERVICE_STOP_FAILED' }, true],
    ['rolled back', 'rolled_back', {}, true],
  ]) {
    const h1 = hub(1); const db = await started([h1]);
    deliver(db.rows[0]); report(h1, phase, extra);
    await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'wave-1', 'revoke', at('2026-12-05T12:10:00Z'));
    // The next attempt's report replaces this one: what was proven must be on the row, not only in the report.
    Object.assign(h1, { updatePhase: 'idle', updateAttemptId: null, updateReleaseId: null, updateResultCode: null });
    const preview = await waves.previewHubUpdateWave(db, nextEnvelope(), LATER);
    assert.equal(preview.targets[0].reason !== 'hub_activation_unresolved', resolved, label);
  }
}));

test('the expansion override widens the release but never clears the same Hub, and a paused lease counts', () => withEnv(ON, async () => {
  const h1 = hub(1); const h2 = hub(2); const db = await started([h1, h2]);
  deliver(db.rows[0]); Object.assign(h1, { updatePhase: 'maintenance', updateBusy: true });
  const release = envelope().payload.releaseId; const when = at('2026-12-05T13:00:00Z');
  await waves.transitionHubUpdateWave(db, OPS, release, 'wave-1', 'revoke', when);
  assert.equal((await waves.overrideHubUpdateExpansion(db, CXO, release, 'wave-1', 'Pilot Hub has a known local fault', when)).overridden, 1);
  const preview = await waves.previewHubUpdateWave(db, envelope({ attemptId: 'wave-2', sequence: 6, targetHubSerials: ['PI-1', 'PI-2'] }), when);
  assert.deepEqual(preview.targets.map((target) => target.reason), ['hub_activation_unresolved', null]);
  assert.equal((await waves.previewHubUpdateWave(db, envelope({ attemptId: 'wave-3', sequence: 6, targetHubSerials: ['PI-2'] }), when)).canStart, true);
  // A paused offer that had already leased blocks a different offer for that Hub too.
  const h3 = hub(3); const paused = await started([h3], envelope({ targetHubSerials: ['PI-3'] }));
  deliver(paused.rows[0]);
  await waves.transitionHubUpdateWave(paused, OPS, release, 'wave-1', 'pause', at('2026-12-05T12:01:00Z'));
  assert.equal((await waves.previewHubUpdateWave(paused, nextEnvelope({ attemptId: 'other', sequence: 9, releaseId: 'native-v2-cccccccccccccccccccccccc', targetHubSerials: ['PI-3'] }), LATER)).targets[0].reason, 'hub_activation_unresolved');
}));

test('a confirmed higher sequence supersedes an older lease that never reported', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1]);
  deliver(db.rows[0]);
  db.rows[0].state = 'REVOKED';
  db.rows.push({ ...db.rows[0], id: 'offer-newer', attemptId: 'wave-9', sequence: 9, state: 'COMPLETED', outcome: 'CONFIRMED', releaseId: 'native-v2-cccccccccccccccccccccccc', authorizedAt: NOW });
  const next = nextEnvelope({ attemptId: 'wave-10', sequence: 10, releaseId: 'native-v2-dddddddddddddddddddddddd' });
  assert.equal((await waves.previewHubUpdateWave(db, next, LATER)).canStart, true);
  await lifecycle.reconcileHubUpdateOffers(db, {}, LATER);
  assert.equal(db.rows[0].restProof, 'SUPERSEDED');
}));

test('the observation stamp is this Platform\'s own time, bound to one Hub', () => {
  const env = { DINODIA_APP_SESSION_PRIVATE_KEY: 'synthetic-test-secret' };
  const stamp = observation.issueObservationStamp('hub-1', NOW, env);
  const body = { stamp, busy: false, manualRecovery: false, deferred: false, phase: 'idle', phaseDetail: 'idle', resultCode: null };
  assert.equal(observation.parseObservation(body, 'hub-1', NOW, env).askedAt.getTime(), NOW.getTime());
  assert.equal(observation.parseObservation(body, 'hub-2', NOW, env), null);
  assert.equal(observation.parseObservation({ ...body, stamp: `${NOW.getTime() + 1}.${stamp.split('.')[1]}` }, 'hub-1', NOW, env), null);
  assert.equal(observation.parseObservation({ ...body, busy: undefined }, 'hub-1', NOW, env), null);
  assert.equal(observation.parseObservation(undefined, 'hub-1', NOW, env), null, 'an older Hub sends none');
  assert.equal(observation.issueObservationStamp('hub-1', NOW, {}), null);
});

test('a late authenticated report records the outcome of an expired or stopped offer', () => withEnv(ON, async () => {
  for (const [end, phase, outcome, state] of [['expire', 'active', 'CONFIRMED', 'COMPLETED'], ['revoke', 'active', 'CONFIRMED', 'REVOKED'], ['expire', 'rolled_back', 'ROLLED_BACK', 'EXPIRED']]) {
    const h1 = hub(1); const db = await started([h1]);
    deliver(db.rows[0]);
    if (end === 'revoke') await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'wave-1', 'revoke', NOW);
    await lifecycle.reconcileHubUpdateOffers(db, {}, LATER);
    report(h1, phase, { updateStatusAt: LATER, lastSuccessfulSyncAt: at('2026-12-07T12:01:00Z') });
    await lifecycle.reconcileHubUpdateOffers(db, {}, at('2026-12-07T12:01:00Z'));
    assert.deepEqual([db.rows[0].state, db.rows[0].outcome], [state, outcome], `${end} then ${phase}`);
  }
}));

test('stopping or expiring a failed or silent wave does not let the release reach another Hub', () => withEnv(ON, async () => {
  const second = envelope({ attemptId: 'wave-2', sequence: 6, targetHubSerials: ['PI-2'] });
  for (const failed of [true, false]) {
    const h1 = hub(1); const db = await started([h1, hub(2)]);
    deliver(db.rows[0]);
    if (failed) report(h1, 'rolled_back');
    await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'wave-1', 'revoke', at('2026-12-05T12:30:00Z'));
    const preview = await waves.previewHubUpdateWave(db, second, at('2026-12-05T13:00:00Z'));
    assert.equal(preview.blocker, failed ? 'hub_update_wave_blocked_by_failure' : 'hub_update_wave_previous_not_confirmed');
    await assert.rejects(() => start(db, second, at('2026-12-05T13:00:00Z')), { code: preview.blocker });
    const wave = await onlyWave(db, at('2026-12-05T13:00:00Z'));
    assert.deepEqual([wave.canOverride, wave.expansionBlock], [true, failed ? 'failed' : 'not_confirmed']);
    // Retrying the same Hub is not expansion, once it is known to be at rest.
    await lifecycle.recordRestObservation(db, 'hub-1', reading({ askedAt: at('2026-12-05T12:55:00Z') }));
    assert.equal((await waves.previewHubUpdateWave(db, envelope({ attemptId: 'retry-1', sequence: 7 }), at('2026-12-05T13:00:00Z'))).canStart, true);
  }
}));

test('a stopped offer that never reached its Hub blocks nothing', () => withEnv(ON, async () => {
  const db = await started([hub(1), hub(2)]);
  await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'wave-1', 'revoke', NOW);
  assert.equal((await waves.previewHubUpdateWave(db, envelope({ attemptId: 'wave-2', sequence: 6, targetHubSerials: ['PI-2'] }), NOW)).canStart, true);
}));

test('the expansion override is a separate CXO decision with a reason and an audit entry, only on a closed wave', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1, hub(2)]);
  deliver(db.rows[0]); report(h1, 'rolled_back');
  const release = envelope().payload.releaseId; const when = at('2026-12-05T13:00:00Z');
  await assert.rejects(() => waves.overrideHubUpdateExpansion(db, CXO, release, 'wave-1', 'Pilot Hub has a known local fault', when), { code: 'hub_update_override_wave_still_open' });
  await waves.transitionHubUpdateWave(db, OPS, release, 'wave-1', 'revoke', when);
  await assert.rejects(() => waves.overrideHubUpdateExpansion(db, OPS, release, 'wave-1', 'Pilot Hub has a known local fault', when), { code: 'employee_role_denied' });
  await assert.rejects(() => waves.overrideHubUpdateExpansion(db, CXO, release, 'wave-1', 'ok', when), { code: 'hub_update_override_reason_required' });
  assert.equal((await waves.overrideHubUpdateExpansion(db, CXO, release, 'wave-1', 'Pilot Hub has a known local fault', when)).overridden, 1);
  assert.equal(db.audits.find((a) => a.action === 'hub_update_expansion_override').metadata.reason, 'Pilot Hub has a known local fault');
  assert.equal((await waves.previewHubUpdateWave(db, envelope({ attemptId: 'wave-2', sequence: 6, targetHubSerials: ['PI-2'] }), when)).canStart, true);
  await assert.rejects(() => waves.overrideHubUpdateExpansion(db, CXO, release, 'wave-1', 'Pilot Hub has a known local fault', when), { code: 'hub_update_override_not_needed' });
}));

test('a lease is issued only by a compare-and-set on a live offer, and its time is recorded', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1]);
  db.hubInstallation.findUnique = async () => h1;
  db.hubUpdateOffer.update = async ({ where, data }) => { const row = db.rows.find((r) => r.id === where.id); Object.assign(row, { lastOfferedAt: data.lastOfferedAt ?? row.lastOfferedAt, offerCount: (row.offerCount || 0) + 1 }); return row; };
  const offered = await offers.selectOfferForHub(db, { id: 'hub-1' }, NOW);
  assert.equal(offered.mode, 'activate'); assert.equal(db.rows[0].authorizedAt, NOW);
  assert.equal(await offers.selectOfferForHub(db, { id: 'hub-1' }, LATER), null, 'no lease after expiry');
  // A stop or retirement that commits between the read and the issue wins.
  const issue = db.hubUpdateOffer.updateMany;
  db.hubUpdateOffer.updateMany = async (args) => { db.rows[0].state = 'REVOKED'; return issue(args); };
  assert.equal(await offers.selectOfferForHub(db, { id: 'hub-1' }, at('2026-12-05T12:30:00Z')), null);
  assert.equal(db.rows[0].authorizedAt, NOW, 'no new admission recorded');
}));

test('retirement is compare-and-set: a row another request changed is left alone', () => withEnv(ON, async () => {
  const h1 = hub(1); const db = await started([h1]);
  deliver(db.rows[0]); report(h1, 'active');
  const read = db.hubUpdateOffer.findMany;
  db.hubUpdateOffer.findMany = async (args) => { const rows = await read(args); const stale = rows.map((r) => ({ ...r })); db.rows[0].state = 'REVOKED'; return stale; };
  assert.equal((await lifecycle.reconcileHubUpdateOffers(db, {}, LATER)).changed, 0);
  assert.deepEqual([db.rows[0].state, db.rows[0].outcome ?? null], ['REVOKED', null]);
}));

test('override route: CXO only, recent sign-in, same origin and serialisable', () => {
  const route = fs.readFileSync('src/app/api/company/hub-updates/waves/override/route.ts', 'utf8');
  assert.match(route, /requireEmployeeRecentAuth\(request, \['CXO'\]\)/);
  assert.match(route, /readWaveBody\(request, \['releaseId', 'waveId', 'reason'\]/);
  assert.match(route, /isolationLevel: 'Serializable'/);
});

test('a pre-existing activation for a second Hub is neither delivered nor resumed while the first is unproven', () => withEnv(ON, async () => {
  const h1 = hub(1); const h2 = hub(2); const db = await started([h1, h2]);
  deliver(db.rows[0]);
  // As the retired single-offer path left it: same release, another Hub, no gate applied.
  db.rows.push({ ...db.rows[0], id: 'offer-legacy', hubInstallationId: 'hub-2', attemptId: 'legacy', sequence: 6, offerCount: 0, firstOfferedAt: null, lastOfferedAt: null, authorizedAt: null });
  db.hubInstallation.findUnique = async () => ({ updaterTrustState: 'READY', updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null, activeReleaseVersion: '2.0.2' });
  assert.equal(await offers.selectOfferForHub(db, { id: 'hub-2' }, NOW), null, 'delivery is withheld');
  db.rows.at(-1).state = 'PAUSED';
  await assert.rejects(() => waves.transitionHubUpdateWave(db, CXO, envelope().payload.releaseId, 'legacy', 'resume', NOW), { code: 'hub_update_wave_previous_not_confirmed' });
  assert.equal(db.rows.at(-1).state, 'PAUSED');
  assert.equal((await waves.transitionHubUpdateWave(db, OPS, envelope().payload.releaseId, 'legacy', 'revoke', NOW)).changed, 1, 'stop still works');
}));
