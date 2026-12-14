import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), ts = require('typescript');
class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const module = { exports: {} };
const lifecycle = { exports: {} };
new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('src/lib/hubUpdateLifecycle.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText)(require, lifecycle, lifecycle.exports);
new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('src/lib/hubUpdateOffers.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText)((id) => id === '@/lib/stage1Auth' ? { Stage1AuthError: AuthError } : id === '@/lib/hubUpdateLifecycle' ? lifecycle.exports : require(id), module, module.exports);
const lib = module.exports;
const read = (file) => fs.readFileSync(file, 'utf8');

const NOW = new Date('2026-11-22T12:00:00Z');
const HUB = { id: '11111111-1111-4111-8111-111111111111', homeId: '22222222-2222-4222-8222-222222222222', serialNumberSnapshot: 'PI-1', state: 'ACTIVE' };
const EMPLOYEE = { id: '33333333-3333-4333-8333-333333333333', role: 'CXO' };
// The single-offer path no longer activates, so activating rows are made as earlier builds left them.
const activating = async (db, input = {}) => {
  const created = await lib.createHubUpdateOffer(db, EMPLOYEE, { hubInstallationId: HUB.id, mode: 'STAGE', envelope: envelope(), ...input }, NOW);
  db.rows.find((row) => row.id === created.offer.id).mode = 'ACTIVATE';
  return created;
};
const keys = crypto.generateKeyPairSync('ed25519');

function envelope(overrides = {}, sign = true) {
  const sha = 'a'.repeat(64);
  const payload = {
    version: 2, releaseId: 'native-v2-abc', releaseVersion: '2.1.0', channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2,
    minimumStoreSchemaVersion: 10, storeSchemaVersion: 10, artifactUrl: `https://releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha,
    signingKeyId: 'TEST-1', releasedAt: '2026-11-22T11:00:00Z', expiresAt: '2026-11-23T11:00:00Z', rollbackPolicy: 'restore-previous-release-keep-store', attemptId: 'attempt-1',
    sequence: 1, sourceCommit: 'c'.repeat(40), artifactSize: 9_000_000, targetHubSerials: ['PI-1'], minimumPredecessorVersion: '2.0.0', maximumPredecessorVersion: '2.0.99',
    storeWriteCompatibility: 'backward-compatible-writes', activation: { notBefore: '2026-11-22T11:00:00Z', jitterSeconds: 0, window: null }, ...overrides,
  };
  const signature = sign ? crypto.sign(null, Buffer.from(lib.canonicalJson(payload)), keys.privateKey).toString('base64url') : 'x'.repeat(86);
  return { payload, signature };
}

async function withEnv(vars, run) {
  const prior = {};
  for (const [key, value] of Object.entries(vars)) { prior[key] = process.env[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await run(); } finally { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}
const ON = { DINODIA_NATIVE_OTA_OFFERS_ENABLED: 'true', DINODIA_OTA_ARTIFACT_HOSTS: 'releases.example.invalid', DINODIA_OTA_RELEASE_PUBLIC_KEY: undefined };

function fakeDb(seed = []) {
  const rows = [...seed]; const audits = []; const writes = []; let counter = 0;
  const db = {
    rows, audits, writes,
    hubInstallation: { findUnique: async ({ where, select }) => (where.id === HUB.id ? { ...HUB, updaterTrustState: db.trust ?? 'READY', ...(db.active || {}) } : null) },
    hubUpdateOffer: {
      findUnique: async ({ where }) => {
        if (where.hubInstallationId_attemptId) return rows.find((r) => r.hubInstallationId === where.hubInstallationId_attemptId.hubInstallationId && r.attemptId === where.hubInstallationId_attemptId.attemptId) || null;
        const row = rows.find((r) => r.id === where.id); return row ? { ...row, hubInstallation: { homeId: HUB.homeId } } : null;
      },
      findFirst: async ({ where, orderBy }) => {
        let found = rows.filter((r) => r.hubInstallationId === where.hubInstallationId && (!where.state || r.state === where.state) && (!where.expiresAt || r.expiresAt > where.expiresAt.gt));
        if (orderBy?.sequence === 'desc') found = [...found].sort((a, b) => b.sequence - a.sequence);
        return found[0] || null;
      },
      findMany: async ({ where = {} }) => {
        const match = (r, w) => Object.entries(w).every(([k, v]) => {
          if (k === 'OR') return v.some((branch) => match(r, branch));
          if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
          if (v && typeof v === 'object' && 'not' in v) return (r[k] ?? null) !== v.not;
          if (v && typeof v === 'object' && 'lt' in v) return r[k] < v.lt;
          if (v && typeof v === 'object' && 'gt' in v) return r[k] > v.gt;
          return (r[k] ?? null) === v;
        });
        const evidence = { updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null, activeReleaseVersion: '2.0.0', updateResultCode: null, updateStatusAt: null, updateBusy: false, lastSuccessfulSyncAt: null, ...(db.active || {}) };
        return rows.filter((r) => match(r, where)).map((r) => ({ ...r, hubInstallation: evidence }));
      },
      updateMany: async ({ where, data }) => {
        const found = rows.filter((r) => r.id === where.id && (where.state === undefined || r.state === where.state) && (where.expiresAt === undefined || r.expiresAt > where.expiresAt.gt) && (where.outcome === undefined || (r.outcome ?? null) === where.outcome));
        for (const row of found) { Object.assign(row, data); writes.push(data); }
        return { count: found.length };
      },
      create: async ({ data }) => { counter += 1; const row = { id: `offer-${counter}`, createdAt: NOW, stateChangedAt: NOW, firstOfferedAt: null, lastOfferedAt: null, offerCount: 0, state: 'OFFERED', ...data }; rows.push(row); return row; },
      update: async ({ where, data }) => { const row = rows.find((r) => r.id === where.id); if (where.state && row.state !== where.state) throw Object.assign(new Error('offer changed'), { code: 'P2025' }); writes.push(data); for (const [k, v] of Object.entries(data)) { if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment; else row[k] = v; } return row; },
    },
    auditEvent: { create: async ({ data }) => { audits.push(data); } },
  };
  return db;
}

test('offers are off by default: no flag, no offer, no queries on the hot token-state path', async () => {
  await withEnv({ DINODIA_NATIVE_OTA_OFFERS_ENABLED: undefined }, async () => {
    assert.equal(lib.otaOffersEnabled(), false);
    const db = fakeDb(); db.hubUpdateOffer.findFirst = () => assert.fail('must not query when disabled');
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null);
    await assert.rejects(() => lib.createHubUpdateOffer(fakeDb(), EMPLOYEE, { hubInstallationId: HUB.id, mode: 'ACTIVATE', envelope: envelope() }, NOW), { code: 'hub_update_offers_disabled' });
  });
  const route = read('src/app/api/hub-agent/token-state/route.ts');
  assert.match(route, /otaOffersEnabled\(\) \? await selectOfferForHub/);
  assert.match(route, /\.\.\.\(updateOffer \? \{ updateOffer \} : \{\}\)/, 'the field is absent (not null) when there is no offer, so older Hubs see an identical response');
});

test('envelope validation rejects every unsafe or mis-targeted offer before it can be stored', async () => {
  await withEnv(ON, () => {
    const cases = {
      hub_update_offer_envelope_invalid: [null, [], {}, { payload: {}, signature: 'x', extra: 1 }, { payload: envelope().payload }],
      hub_update_offer_payload_invalid: [envelope({ version: 1 }), envelope({ command: 'reboot' }), envelope({ sequence: 0 }), envelope({ releaseId: '../x' }), envelope({ artifactSha256: 'z' })],
      hub_update_offer_signature_invalid: [{ payload: envelope().payload, signature: 'short' }],
      hub_update_offer_hub_not_targeted: [envelope({ targetHubSerials: ['PI-OTHER'] }), envelope({ targetHubSerials: [] })],
      hub_update_offer_too_many_hubs: [envelope({ targetHubSerials: ['PI-1', 'PI-2'] })],
      hub_update_offer_target_unsupported: [envelope({ channel: 'beta' }), envelope({ targetArch: 'x86_64' })],
      hub_update_offer_artifact_host_not_allowed: [envelope({ artifactUrl: `https://evil.example.invalid/blobs/${'a'.repeat(64)}.tar.gz` }), envelope({ artifactUrl: `http://releases.example.invalid/blobs/${'a'.repeat(64)}.tar.gz` }), envelope({ artifactUrl: `https://releases.example.invalid:8443/blobs/${'a'.repeat(64)}.tar.gz` })],
      hub_update_offer_artifact_url_invalid: [envelope({ artifactUrl: 'nonsense' }), envelope({ artifactUrl: 'https://releases.example.invalid/blobs/other.tar.gz' })],
      hub_update_offer_expiry_invalid: [envelope({ expiresAt: '2026-11-22T11:59:00Z' }), envelope({ expiresAt: '2026-12-30T00:00:00Z' }), envelope({ expiresAt: 'tomorrow' })],
    };
    for (const [code, list] of Object.entries(cases)) for (const bad of list) assert.throws(() => lib.validateOfferEnvelope(bad, 'PI-1', NOW), { code }, code);
    const ok = lib.validateOfferEnvelope(envelope(), 'PI-1', NOW);
    assert.equal(ok.manifestDigest, crypto.createHash('sha256').update(lib.canonicalJson(envelope().payload)).digest('hex'));
  });
});

test('when a release public key is configured Platform also refuses an offer whose signature does not verify', async () => {
  const pem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString().replaceAll('\n', '\\n');
  await withEnv({ ...ON, DINODIA_OTA_RELEASE_PUBLIC_KEY: pem }, () => {
    assert.doesNotThrow(() => lib.validateOfferEnvelope(envelope(), 'PI-1', NOW));
    assert.throws(() => lib.validateOfferEnvelope(envelope({}, false), 'PI-1', NOW), { code: 'hub_update_offer_signature_invalid' });
    const tampered = envelope(); tampered.payload.releaseVersion = '9.9.9';
    assert.throws(() => lib.validateOfferEnvelope(tampered, 'PI-1', NOW), { code: 'hub_update_offer_signature_invalid' });
  });
});

test('creating an offer is idempotent per attempt, monotonic per Hub, one live offer at a time, and audited', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    const input = (extra = {}, mode = 'STAGE') => ({ hubInstallationId: HUB.id, mode, envelope: envelope(extra) });
    const first = await lib.createHubUpdateOffer(db, EMPLOYEE, input(), NOW);
    assert.equal(first.idempotent, false);
    assert.equal(db.audits.at(-1).action, 'hub_update_offer_created');
    assert.equal(db.audits.at(-1).metadata.manifestDigest, first.offer.manifestDigest);
    assert.equal((await lib.createHubUpdateOffer(db, EMPLOYEE, input(), NOW)).idempotent, true, 'same bytes, same attempt');
    await assert.rejects(() => lib.createHubUpdateOffer(db, EMPLOYEE, input({ releaseVersion: '2.1.1' }), NOW), { code: 'hub_update_attempt_reused' });
    await assert.rejects(() => lib.createHubUpdateOffer(db, EMPLOYEE, input({ attemptId: 'attempt-2', sequence: 2 }), NOW), { code: 'hub_update_offer_already_active' });
    await lib.transitionHubUpdateOffer(db, EMPLOYEE, first.offer.id, 'revoke', NOW);
    await assert.rejects(() => lib.createHubUpdateOffer(db, EMPLOYEE, input({ attemptId: 'attempt-2', sequence: 1 }), NOW), { code: 'hub_update_sequence_not_newer' });
    assert.equal((await lib.createHubUpdateOffer(db, EMPLOYEE, input({ attemptId: 'attempt-3', sequence: 2 }), NOW)).idempotent, false);
    await assert.rejects(() => lib.createHubUpdateOffer(db, EMPLOYEE, { ...input(), hubInstallationId: '99999999-9999-4999-8999-999999999999' }, NOW), { code: 'hub_update_hub_unavailable' });
  });
});

test('the single-offer path cannot start or resume an activation', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    await assert.rejects(() => lib.createHubUpdateOffer(db, EMPLOYEE, { hubInstallationId: HUB.id, mode: 'ACTIVATE', envelope: envelope() }, NOW), { code: 'hub_update_activation_requires_wave' });
    assert.equal(db.rows.length, 0);
    const { offer } = await activating(db);
    await lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, 'pause', NOW);
    await assert.rejects(() => lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, 'resume', NOW), { code: 'hub_update_activation_requires_wave' });
    assert.equal((await lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, 'revoke', NOW)).offer.state, 'REVOKED');
  });
});

test('a poll that loses to Pause before the lease is issued records no delivery', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    await activating(db);
    const issue = db.hubUpdateOffer.updateMany;
    db.hubUpdateOffer.updateMany = async (args) => { db.rows[0].state = 'PAUSED'; return issue(args); };
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null);
    assert.equal(db.rows[0].authorizedAt ?? null, null);
    assert.equal(db.rows[0].lastOfferedAt ?? null, null, 'nothing that would read as delivered');
    assert.equal(db.rows[0].offerCount ?? 0, 0);
  });
});

test('pause, resume and revoke follow a closed state machine and are audited', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    const { offer } = await lib.createHubUpdateOffer(db, EMPLOYEE, { hubInstallationId: HUB.id, mode: 'STAGE', envelope: envelope() }, NOW);
    assert.equal((await lib.selectOfferForHub(db, HUB, NOW)).mode, 'stage');
    const step = (action) => lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, action, NOW);
    assert.equal((await step('pause')).offer.state, 'PAUSED');
    assert.equal((await step('pause')).idempotent, true);
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null, 'a paused offer is never shown');
    assert.equal((await step('resume')).offer.state, 'OFFERED');
    assert.equal((await step('revoke')).offer.state, 'REVOKED');
    await assert.rejects(() => step('resume'), { code: 'hub_update_offer_transition_invalid' });
    assert.deepEqual(db.audits.map((entry) => entry.action), ['hub_update_offer_created', 'hub_update_offer_pause', 'hub_update_offer_resume', 'hub_update_offer_revoke']);
    await assert.rejects(() => lib.transitionHubUpdateOffer(db, EMPLOYEE, 'missing', 'pause', NOW), { code: 'hub_update_offer_unavailable' });
  });
});

test('a stale pause cannot overwrite a committed revoke', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    const { offer } = await activating(db);
    const update = db.hubUpdateOffer.update;
    db.hubUpdateOffer.update = async (input) => {
      db.rows[0].state = 'REVOKED';
      return update(input);
    };
    await assert.rejects(() => lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, 'pause', NOW),
      { code: 'hub_update_offer_transition_conflict' });
    assert.equal(db.rows[0].state, 'REVOKED');
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null);
  });
});

test('a stop committed during offer lookup prevents lease issuance', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    const { offer } = await activating(db);
    const lookup = db.hubInstallation.findUnique;
    db.hubInstallation.findUnique = async (...args) => {
      await lib.transitionHubUpdateOffer(db, EMPLOYEE, offer.id, 'pause', NOW);
      return lookup(...args);
    };
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null);
  });
});

test('an offer reaches only a ready, targeted Hub; writes are bounded; expiry and non-ready trust stop it', async () => {
  await withEnv(ON, async () => {
    const db = fakeDb();
    await lib.createHubUpdateOffer(db, EMPLOYEE, { hubInstallationId: HUB.id, mode: 'STAGE', envelope: envelope() }, NOW);
    const first = await lib.selectOfferForHub(db, HUB, NOW);
    assert.equal(first.mode, 'stage');
    assert.equal(first.activationLeaseMs, null);
    assert.deepEqual(Object.keys(first).sort(), ['activationLeaseMs', 'envelope', 'mode', 'offerId']);
    assert.equal(db.writes.length, 1);
    await lib.selectOfferForHub(db, HUB, new Date(NOW.getTime() + 60_000));
    assert.equal(db.writes.length, 1, 'a poll a minute later writes nothing');
    await lib.selectOfferForHub(db, HUB, new Date(NOW.getTime() + 6 * 60_000));
    assert.equal(db.writes.length, 2);
    assert.equal(db.rows[0].offerCount, 2);
    assert.equal(await lib.selectOfferForHub(db, { id: 'other-hub' }, NOW), null, 'wrong Hub');
    assert.equal(await lib.selectOfferForHub(db, HUB, new Date('2026-11-24T00:00:00Z')), null, 'expired');
    db.trust = 'UNPROVISIONED';
    assert.equal(await lib.selectOfferForHub(db, HUB, NOW), null, 'Hub without ready trust is not offered a release');
    db.trust = 'READY';
    db.active = { updatePhase: 'active', updateReleaseId: 'native-v2-abc', updateAttemptId: 'attempt-1', activeReleaseVersion: '2.1.0' };
    assert.equal(await lib.selectOfferForHub(db, HUB, new Date(NOW.getTime() + 60 * 60_000)), null, 'a release the Hub already runs is no longer offered');
  });
});

test('progress separates offered, downloaded, deferred, installing, locally healthy, cloud confirmed, rolled back, failed and stale', () => {
  const offer = (extra = {}) => ({ state: 'OFFERED', releaseId: 'native-v2-abc', releaseVersion: '2.1.0', attemptId: 'attempt-1', expiresAt: new Date('2026-11-23T11:00:00Z'), lastOfferedAt: NOW, ...extra });
  const hub = (extra = {}) => ({ updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null, activeReleaseVersion: '2.0.0', updateResultCode: null, updateStatusAt: NOW, updateBusy: false, lastSuccessfulSyncAt: null, ...extra });
  const mine = { updateReleaseId: 'native-v2-abc', updateAttemptId: 'attempt-1' };
  const at = (minutes) => new Date(NOW.getTime() + minutes * 60_000);
  const cases = [
    [offer(), hub(), 'OFFERED'],
    [offer({ state: 'PAUSED' }), hub(), 'PAUSED'],
    [offer({ state: 'REVOKED', lastOfferedAt: null }), hub(), 'REVOKED'],
    // Delivered to the Hub and not yet accounted for: it may still be installing.
    [offer({ state: 'REVOKED' }), hub(), 'AWAITING_CONFIRMATION'],
    // A later sync alone is not proof; an updater reading recorded on the row is.
    [offer({ state: 'REVOKED' }), hub({ lastSuccessfulSyncAt: at(25) }), 'AWAITING_CONFIRMATION'],
    [offer({ state: 'REVOKED', authorizedAt: NOW, restProof: 'OBSERVED', restProvenAt: at(5) }), hub(), 'REVOKED'],
    [offer({ state: 'COMPLETED' }), hub(), 'CLOUD_CONFIRMED'],
    [offer({ state: 'EXPIRED', expiresAt: at(-5), outcome: 'ROLLED_BACK' }), hub(), 'ROLLED_BACK'],
    [offer({ expiresAt: at(-5), lastOfferedAt: null }), hub(), 'EXPIRED'],
    [offer(), hub({ ...mine, updatePhase: 'staged' }), 'DOWNLOADED'],
    [offer(), hub({ ...mine, updatePhase: 'staged', updateResultCode: 'DEFERRED_OUTSIDE_WINDOW' }), 'DEFERRED'],
    [offer(), hub({ ...mine, updatePhase: 'activating', updateBusy: true }), 'INSTALLING'],
    [offer(), hub({ ...mine, updatePhase: 'health_check' }), 'INSTALLING'],
    [offer(), hub({ ...mine, updatePhase: 'active', activeReleaseVersion: '2.1.0' }), 'LOCALLY_HEALTHY'],
    [offer(), hub({ ...mine, updatePhase: 'active', activeReleaseVersion: '2.1.0', lastSuccessfulSyncAt: at(1) }), 'CLOUD_CONFIRMED'],
    [offer(), hub({ ...mine, updatePhase: 'rolled_back', updateResultCode: 'ROLLED_BACK' }), 'ROLLED_BACK'],
    [offer(), hub({ ...mine, updatePhase: 'failed', updateResultCode: 'ROLLBACK_BLOCKED_STORE_INCOMPATIBLE' }), 'MANUAL_RECOVERY'],
    [offer(), hub({ ...mine, updatePhase: 'failed', updateResultCode: 'ARTIFACT_HASH_MISMATCH' }), 'FAILED'],
    [offer(), hub({ updateReleaseId: 'native-v2-abc', updateAttemptId: 'attempt-1-r2', updatePhase: 'downloading' }), 'INSTALLING'],
    [offer(), hub({ updateReleaseId: 'native-v2-abc', updateAttemptId: 'attempt-1-rx', updatePhase: 'active', activeReleaseVersion: '2.1.0' }), 'OFFERED'],
    [offer(), hub({ updateReleaseId: 'native-v2-other', updateAttemptId: 'attempt-1', updatePhase: 'active', activeReleaseVersion: '2.1.0' }), 'OFFERED'],
  ];
  for (const [o, h, expected] of cases) assert.equal(lib.classifyProgress(o, h, NOW), expected, JSON.stringify({ phase: h.updatePhase, code: h.updateResultCode }));
  const stale = (extra) => hub({ ...mine, updateStatusAt: at(-60), ...extra });
  assert.equal(lib.classifyProgress(offer(), stale({ updatePhase: 'activating' }), NOW), 'STALE_UNKNOWN', 'an old report is never proof of progress');
  assert.equal(lib.classifyProgress(offer(), stale({ updatePhase: 'active', activeReleaseVersion: '2.1.0' }), NOW), 'STALE_UNKNOWN');
  assert.equal(lib.classifyProgress(offer(), stale({ updatePhase: 'staged', updateResultCode: 'DEFERRED_JITTER' }), NOW), 'STALE_UNKNOWN');
});

test('staff routes keep least privilege: CXO creates, managers may stop, resume needs CXO, recent sign-in, same origin, bounded bodies', () => {
  const list = read('src/app/api/company/hub-updates/route.ts');
  assert.match(list, /requireEmployee\(request, \['CXO', 'SENIOR_OPERATIONS_MANAGER'\]\)/);
  assert.match(list, /requireEmployeeRecentAuth\(request, \['CXO'\]\)/);
  for (const file of ['src/app/api/company/hub-updates/route.ts', 'src/app/api/company/hub-updates/[offerId]/route.ts']) {
    const source = read(file);
    assert.match(source, /hub_update_origin_required/);
    assert.match(source, /Buffer\.byteLength\(text\) >/);
  }
  const stop = read('src/app/api/company/hub-updates/[offerId]/route.ts');
  assert.match(stop, /requireEmployeeRecentAuth\(request, \['CXO', 'SENIOR_OPERATIONS_MANAGER'\]\)/);
  assert.match(stop, /action === 'resume' && actor\.role !== 'CXO'/);
  assert.doesNotMatch(list + stop, /localStorage|process\.env\.DINODIA_OTA_RELEASE_PRIVATE/);
});

test('the approval summary names the exact Hub, release and window', () => {
  const summary = lib.approvalSummary({ releaseId: 'native-v2-abc', releaseVersion: '2.1.0', sequence: 1, mode: 'ACTIVATE', expiresAt: new Date('2026-11-23T11:00:00Z'), manifestDigest: 'd'.repeat(64),
    envelope: envelope({ activation: { notBefore: '2026-11-22T11:00:00Z', jitterSeconds: 0, window: { timeZone: 'Europe/London', startMinute: 60, endMinute: 240 } } }) });
  assert.deepEqual(summary.targetHubSerials, ['PI-1']);
  assert.equal(summary.installWindow, 'Europe/London 01:00-04:00');
  assert.equal(lib.approvalSummary({ ...summary, expiresAt: NOW, envelope: envelope() }).installWindow, 'Europe/London 01:00-04:00'.replace(/.*/, 'ANY TIME (no window)'));
});

test('the Hub update.status contract is untouched and the migration is purely additive', () => {
  const envelopeSource = read('src/lib/hubSyncEnvelope.ts');
  assert.match(envelopeSource, /\['trustState', 'phase', 'activeReleaseVersion', 'attemptId', 'releaseId', 'attemptPhase', 'resultCode', 'updatedAt', 'busy', 'revision'\]/);
  const sql = read('prisma/migrations/20261122010000_hub_update_offers/migration.sql');
  assert.match(sql, /CREATE TABLE public\."HubUpdateOffer"/);
  assert.doesNotMatch(sql, /\bDROP\b|ALTER TABLE public\."(?!HubUpdateOffer)|^UPDATE |^DELETE |TRUNCATE/im);
  assert.match(sql, /WHERE "state" = 'OFFERED'/, 'one live offer per Hub is enforced by the database, not only by code');
});

test('the poll records an updater reading before it can lease, and only while offers are on', () => {
  const route = read('src/app/api/hub-agent/token-state/route.ts');
  assert.match(route, /otaOffersEnabled\(\) \? parseObservation\(hub\.body\.updateObservation, hub\.installation\.id, now\) : null/);
  assert.ok(route.indexOf('await recordRestObservation(') < route.indexOf('await selectOfferForHub('), 'a lease issued in the same poll must supersede the reading');
  assert.match(route, /otaOffersEnabled\(\) \? issueObservationStamp\(hub\.installation\.id, now\) : null/);
});
