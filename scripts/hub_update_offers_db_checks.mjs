// Disposable-database checks for OTA offers. Refuses any non-loopback database.
//   DATABASE_URL=postgresql://...@127.0.0.1:PORT/db node scripts/hub_update_offers_db_checks.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ts = require('typescript');
const url = new URL(process.env.DATABASE_URL || 'postgresql://invalid');
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) { console.error('Refusing to run against a non-loopback database.'); process.exit(2); }
const { PrismaClient } = require('../src/generated/prisma');
const prisma = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });

class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
const loadTs = (file) => {
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText)(
    (id) => (id === '@/lib/stage1Auth' ? { Stage1AuthError: AuthError } : id === '@/lib/hubUpdateLifecycle' ? loadTs('src/lib/hubUpdateLifecycle.ts') : require(id)), loaded, loaded.exports);
  return loaded.exports;
};
const lib = loadTs('src/lib/hubUpdateOffers.ts');
process.env.DINODIA_NATIVE_OTA_OFFERS_ENABLED = 'true';
process.env.DINODIA_OTA_ARTIFACT_HOSTS = 'releases.example.invalid';
const keys = crypto.generateKeyPairSync('ed25519');

async function rejects(label, run, pattern) {
  try { await run(); } catch (error) { assert.match(String(error.message), pattern, label); console.log(`[ota-db] rejected as expected: ${label}`); return; }
  assert.fail(`${label} should have been rejected`);
}

async function createHub(label) {
  const identity = await prisma.hubManufacturingIdentity.create({ data: { serialNumber: `${label}-${crypto.randomUUID()}`, signingPublicKey: 's', encryptionPublicKey: 'e', signingKeyFingerprint: crypto.randomUUID(), encryptionKeyFingerprint: crypto.randomUUID() } });
  const home = await prisma.home.create({ data: { lifecycle: 'INSTALLING', installationStatus: 'DRAFT' } });
  const hub = await prisma.hubInstallation.create({ data: { homeId: home.id, manufacturingIdentityId: identity.id, serialNumberSnapshot: identity.serialNumber, state: 'PAIRING' } });
  return { hub, home, serial: identity.serialNumber };
}

function envelope(serial, extra = {}) {
  const sha = crypto.randomBytes(32).toString('hex');
  const payload = { version: 2, releaseId: 'native-v2-abc', releaseVersion: '2.1.0', channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: 10, storeSchemaVersion: 10,
    artifactUrl: `https://releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha, signingKeyId: 'TEST-1', releasedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    rollbackPolicy: 'restore-previous-release-keep-store', attemptId: 'attempt-1', sequence: 1, sourceCommit: 'c'.repeat(40), artifactSize: 9_000_000, targetHubSerials: [serial], minimumPredecessorVersion: '2.0.0',
    maximumPredecessorVersion: '2.0.99', storeWriteCompatibility: 'backward-compatible-writes', activation: { notBefore: new Date(Date.now() - 60_000).toISOString(), jitterSeconds: 0, window: null }, ...extra };
  return { payload, signature: crypto.sign(null, Buffer.from(lib.canonicalJson(payload)), keys.privateKey).toString('base64url') };
}

const actor = { id: crypto.randomUUID(), role: 'CXO' };
try {
  const { hub, home, serial } = await createHub('ota-db');
  const other = await createHub('ota-db-other');

  await rejects('single-offer activation', () => prisma.$transaction((tx) => lib.createHubUpdateOffer(tx, actor, { hubInstallationId: hub.id, mode: 'ACTIVATE', envelope: envelope(serial) })), /hub_update_activation_requires_wave/);
  const created = await prisma.$transaction((tx) => lib.createHubUpdateOffer(tx, actor, { hubInstallationId: hub.id, mode: 'STAGE', envelope: envelope(serial, { releasedAt: new Date(Date.now() - 60_000).toISOString().replace(/\.\d+Z$/, 'Z') }) }));
  assert.equal(created.idempotent, false);
  const row = await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: created.offer.id } });
  assert.equal(row.state, 'OFFERED'); assert.equal(row.sequence, 1);
  console.log('[ota-db] offer stored with immutable signed envelope and digest');

  assert.equal(await prisma.auditEvent.count({ where: { action: 'hub_update_offer_created', targetId: row.id, actorId: actor.id } }), 1);
  console.log('[ota-db] audit event written in the same transaction');

  // The Hub must report trust ready before it is offered anything.
  assert.equal(await lib.selectOfferForHub(prisma, { id: hub.id }), null);
  await prisma.hubInstallation.update({ where: { id: hub.id }, data: { updaterTrustState: 'READY' } });
  const offered = await lib.selectOfferForHub(prisma, { id: hub.id });
  assert.equal(offered.mode, 'stage'); assert.equal(offered.offerId, row.id);
  assert.equal(await lib.selectOfferForHub(prisma, { id: other.hub.id }), null, 'another Hub never sees it');
  const afterFirst = await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: row.id } });
  assert.equal(afterFirst.offerCount, 1);
  await lib.selectOfferForHub(prisma, { id: hub.id });
  assert.equal((await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: row.id } })).offerCount, 1, 'second poll inside five minutes writes nothing');
  console.log('[ota-db] offered only to the targeted, trust-ready Hub; bookkeeping writes bounded');

  // Database-enforced invariants (independent of application code).
  await rejects('second OFFERED offer for the same Hub', () => prisma.hubUpdateOffer.create({ data: { hubInstallationId: hub.id, releaseId: 'r2', releaseVersion: '2.2.0', attemptId: 'attempt-2', sequence: 2, mode: 'STAGE', envelope: {}, manifestDigest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), expiresAt: new Date(Date.now() + 3600_000), createdByEmployeeId: actor.id } }), /Unique constraint/i);
  await rejects('duplicate attempt id for the Hub', () => prisma.hubUpdateOffer.create({ data: { hubInstallationId: hub.id, releaseId: 'r2', releaseVersion: '2.2.0', attemptId: 'attempt-1', sequence: 2, mode: 'STAGE', state: 'PAUSED', envelope: {}, manifestDigest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), expiresAt: new Date(Date.now() + 3600_000), createdByEmployeeId: actor.id } }), /Unique constraint/i);
  for (const [label, data] of [['bad mode', { mode: 'RUN' }], ['bad state', { state: 'DELETED' }], ['bad sequence', { sequence: 0 }], ['bad digest', { manifestDigest: 'xyz' }]]) {
    await rejects(label, () => prisma.hubUpdateOffer.create({ data: { hubInstallationId: other.hub.id, releaseId: 'r', releaseVersion: '1', attemptId: `x-${label.replace(' ', '-')}`, sequence: 1, mode: 'STAGE', state: 'PAUSED', envelope: {}, manifestDigest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), expiresAt: new Date(Date.now() + 3600_000), createdByEmployeeId: actor.id, ...data } }), /check constraint|violates|Unique/i);
  }

  // Pause stops offering; progress is classified from the Hub's own reports.
  await prisma.$transaction((tx) => lib.transitionHubUpdateOffer(tx, actor, row.id, 'pause'));
  assert.equal(await lib.selectOfferForHub(prisma, { id: hub.id }), null);
  const paused = await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: row.id } });
  const hubNow = async () => prisma.hubInstallation.findUniqueOrThrow({ where: { id: hub.id } });
  assert.equal(lib.classifyProgress(paused, await hubNow()), 'PAUSED');
  await prisma.$transaction((tx) => lib.transitionHubUpdateOffer(tx, actor, row.id, 'resume'));
  await prisma.hubInstallation.update({ where: { id: hub.id }, data: { updatePhase: 'active', updateReleaseId: 'native-v2-abc', updateAttemptId: 'attempt-1', activeReleaseVersion: '2.1.0', updateStatusAt: new Date(), updateResultCode: 'ACTIVATED' } });
  assert.equal(lib.classifyProgress(await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: row.id } }), await hubNow()), 'LOCALLY_HEALTHY');
  await prisma.hubInstallation.update({ where: { id: hub.id }, data: { lastSuccessfulSyncAt: new Date(Date.now() + 1000) } });
  assert.equal(lib.classifyProgress(await prisma.hubUpdateOffer.findUniqueOrThrow({ where: { id: row.id } }), await hubNow()), 'CLOUD_CONFIRMED');
  assert.equal(await lib.selectOfferForHub(prisma, { id: hub.id }), null, 'an already-active release is no longer offered');
  console.log('[ota-db] pause/resume, locally-healthy vs cloud-confirmed, and stop-offering-when-active verified');

  await prisma.hubInstallation.delete({ where: { id: other.hub.id } }).catch(() => {});
  await prisma.hubInstallation.delete({ where: { id: hub.id } });
  assert.equal(await prisma.hubUpdateOffer.count({ where: { hubInstallationId: hub.id } }), 0, 'offers cascade with their Hub');
  void home;
  console.log('[ota-db] ALL OTA OFFER DATABASE CHECKS PASSED');
} finally { await prisma.$disconnect(); }
