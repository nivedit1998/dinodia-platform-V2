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
const offers = load('src/lib/hubUpdateOffers.ts', { '@/lib/hubUpdateFreeze': { OTA_ROLLBACK_FREEZE: false }, '@/lib/stage1Auth': { Stage1AuthError: AuthError } });
const waves = load('src/lib/hubUpdateWaves.ts', { '@/lib/hubUpdateFreeze': { OTA_ROLLBACK_FREEZE: false }, '@/lib/stage1Auth': { Stage1AuthError: AuthError }, '@/lib/hubUpdateOffers': offers });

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
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    if (v && typeof v === 'object' && 'not' in v) return r[k] !== v.not;
    if (v && typeof v === 'object' && 'gt' in v) return r[k] > v.gt;
    return r[k] === v;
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
      updateMany: async ({ where, data }) => { const row = rows.find((r) => r.id === where.id && r.state === where.state); if (!row) return { count: 0 }; Object.assign(row, data); return { count: 1 }; },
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
  assert.deepEqual(rollouts[0].waves.map((w) => [w.waveId, w.state]), [['wave-2', 'LIVE'], ['wave-1', 'LIVE']]);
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

test('an ended wave whose offer is still recorded can be stopped, which frees the Hub for the next wave', () => withEnv(ON, async () => {
  const env = envelope();
  const db = fakeDb([hub(1)]);
  const p = await waves.previewHubUpdateWave(db, env, NOW);
  await waves.startHubUpdateWave(db, CXO, env, p.summary.manifestDigest, NOW);
  const later = new Date('2026-12-07T12:00:00Z');
  let [wave] = (await waves.listHubUpdateRollouts(db, later))[0].waves;
  assert.deepEqual([wave.state, wave.canStop], ['ENDED', true]);
  const next = envelope({ attemptId: 'wave-2', sequence: 6, releasedAt: '2026-12-07T11:00:00Z', expiresAt: '2026-12-08T11:00:00Z', activation: { notBefore: '2026-12-07T11:00:00Z', jitterSeconds: 0, window: { timeZone: 'Europe/London', startMinute: 60, endMinute: 240 } } });
  assert.equal((await waves.previewHubUpdateWave(db, next, later)).targets[0].reason, 'hub_has_live_offer');
  await waves.transitionHubUpdateWave(db, CXO, env.payload.releaseId, 'wave-1', 'revoke', later);
  [wave] = (await waves.listHubUpdateRollouts(db, later))[0].waves;
  assert.deepEqual([wave.state, wave.canStop], ['STOPPED', false]);
  assert.equal((await waves.previewHubUpdateWave(db, next, later)).canStart, true);
}));
