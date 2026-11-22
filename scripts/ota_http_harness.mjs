#!/usr/bin/env node
// Real Platform -> authenticated HTTP -> Hub offer exchange, on a disposable loopback database with a
// synthetic Hub identity. Every server and container is owned by this script and removed on exit.
//
//   OTA_OLD_PLATFORM=<checkout of base 0058e81 with node_modules> OTA_NEW_HUB=<hub-ota worktree> \
//   OTA_OLD_HUB=<checkout of base 9f33f79> node scripts/ota_http_harness.mjs <state-dir>
//
// Synthetic data and a TEST release key only. No Production credential is read.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const newPlatform = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const oldPlatform = path.resolve(process.env.OTA_OLD_PLATFORM || '');
const newHubDir = path.resolve(process.env.OTA_NEW_HUB || '');
const oldHubDir = path.resolve(process.env.OTA_OLD_HUB || '');
for (const dir of [oldPlatform, newHubDir, oldHubDir]) if (!fs.existsSync(path.join(dir, 'package.json'))) throw new Error('set OTA_OLD_PLATFORM, OTA_NEW_HUB and OTA_OLD_HUB');
const stateDir = path.resolve(process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'dinodia-ota-http-')));
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const sha256 = (v) => crypto.createHash('sha256').update(v, 'utf8').digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const dbPassword = `ota-${crypto.randomBytes(9).toString('hex')}`;
const containerName = `dinodia-ota-http-${process.pid}`;
const results = [];
let dbPort; let appPort; let databaseUrl; let server = null; let prisma;
const keyPair = () => { const p = crypto.generateKeyPairSync('ed25519'); return { privateKey: p.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: p.publicKey.export({ type: 'spki', format: 'pem' }).toString(), key: p }; };
const secrets = { jwt: crypto.randomBytes(32).toString('hex'), platformKey: crypto.randomBytes(32).toString('hex'), pepper: crypto.randomBytes(32).toString('hex'), salt: crypto.randomBytes(32).toString('hex'), cron: crypto.randomBytes(24).toString('hex'), contract: crypto.randomBytes(24).toString('hex'), bootstrap: crypto.randomBytes(24).toString('hex') };
const keys = { company: keyPair(), app: keyPair(), operator: keyPair(), root: keyPair(), hub: keyPair(), release: keyPair() };
const machineSecret = crypto.randomBytes(24).toString('hex');
const PASSWORD = `Ota-${crypto.randomBytes(6).toString('hex')}-Pw!`;
const HUB = 'OTA-PI-1';

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...options });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout || '').slice(-400)}`);
  return r.stdout;
}
function serverEnv(root, extra = {}) {
  const safe = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[name]) safe[name] = process.env[name];
  const policy = 'Disposable test-only customer policy for the OTA exchange harness.';
  return {
    ...safe, CI: '1', NODE_ENV: 'production', V2_ENVIRONMENT: 'test', NEXT_TELEMETRY_DISABLED: '1', PRISMA_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1',
    NODE_OPTIONS: `--import=${JSON.stringify(path.join(newPlatform, 'scripts/stage1_loopback_guard.mjs'))}`, STAGE1_OUTBOUND_TARGET_LOG: path.join(stateDir, 'outbound.log'),
    AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_REGION: '', SES_FROM_EMAIL: '', COMPANY_PORTAL_INITIAL_CXO_EMAIL: '', SES_TEST_ENDPOINT: '', APNS_TEAM_ID: '', APNS_KEY_ID: '', APNS_AUTH_KEY_P8: '',
    DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, SUPABASE_PROJECT_REF: 'fixture', VERCEL_PROJECT_ID: 'fixture',
    NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${appPort}`, NEXT_PUBLIC_SUPABASE_URL: 'https://fixture.invalid', FOUNDATION_MIGRATION_CHECKSUM: 'fixture', FOUNDATION_SOURCE_FINGERPRINT: 'ota-http-harness',
    JWT_SECRET: secrets.jwt, PLATFORM_DATA_ENCRYPTION_KEY: secrets.platformKey, CLAIM_REFERENCE_PEPPER: secrets.pepper, AUDIT_LOG_HASH_SALT: secrets.salt,
    DINODIA_NATIVE_POLICY_VERSION: 'fixture-policy', DINODIA_NATIVE_POLICY_TITLE: 'Fixture policy', DINODIA_NATIVE_POLICY_TEXT: policy, DINODIA_NATIVE_POLICY_CONTENT_SHA256: sha256(policy),
    CRON_SECRET: secrets.cron, STAGE1_CONTRACT_SECRET: secrets.contract,
    COMPANY_PORTAL_SESSION_PRIVATE_KEY: keys.company.privateKey, COMPANY_PORTAL_SESSION_PUBLIC_KEYS: keys.company.publicKey,
    DINODIA_APP_SESSION_PRIVATE_KEY: keys.app.privateKey, DINODIA_APP_PUBLIC_KEYS: keys.app.publicKey, OPERATOR_SESSION_PRIVATE_KEY: keys.operator.privateKey, MANUFACTURING_ROOT_PUBLIC_KEYS: keys.root.publicKey,
    MANUFACTURING_ENROLLMENT_OPERATOR_PUBLIC_KEYS: keys.company.publicKey, COMPANY_PORTAL_INITIAL_CXO_BOOTSTRAP_SECRET: secrets.bootstrap, ...extra,
  };
}
async function startPlatform(root, extra) {
  if (!fs.existsSync(path.join(root, '.next', 'BUILD_ID'))) { console.log(`building ${path.basename(root)} …`); run('npm', ['run', 'build'], { cwd: root, env: serverEnv(root), maxBuffer: 1 << 28 }); }
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(appPort)], { cwd: root, env: serverEnv(root, extra), stdio: 'ignore' });
  for (let i = 0; i < 60; i += 1) { try { const r = await fetch(`http://127.0.0.1:${appPort}/api/health`); if (r.status < 500) return; } catch {} await sleep(1000); }
  throw new Error('platform did not become ready');
}
async function stopPlatform() {
  if (!server) return;
  const child = server; server = null;
  child.kill('SIGTERM');
  for (let i = 0; i < 20 && child.exitCode === null; i += 1) await sleep(250);
  if (child.exitCode === null) child.kill('SIGKILL');
  await sleep(500);
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64url'), derived.toString('base64url')].join('$');
}
const base = () => `http://127.0.0.1:${appPort}`;
async function http(pathname, { method = 'GET', cookie, body, origin = base() } = {}) {
  const response = await fetch(`${base()}${pathname}`, { method, redirect: 'manual',
    headers: { ...(origin ? { origin } : {}), ...(cookie ? { cookie: `dinodia_employee_session=${cookie}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await response.json(); } catch {}
  return { status: response.status, body: json };
}
async function login(email) {
  const response = await fetch(`${base()}/api/company/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) });
  const match = /dinodia_employee_session=([^;]+)/.exec(response.headers.get('set-cookie') || '');
  assert.ok(response.status === 200 && match, `login ${email} -> ${response.status}`);
  return decodeURIComponent(match[1]);
}
async function journey(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - started }); console.log(`PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false, ms: Date.now() - started, error: String(error?.stack || error).slice(0, 900) }); console.log(`FAIL  ${name}\n      ${String(error?.message || error).slice(0, 500)}`); }
}

// ---- synthetic Hub client: the REAL PlatformPairing class from the given Hub checkout --------------
function makeHub(hubDir, { relay }) {
  const { PlatformPairing } = require(path.join(hubDir, 'src/platformPairing.js'));
  const { Store } = require(path.join(hubDir, 'src/store.js'));
  const dir = fs.mkdtempSync(path.join(stateDir, `hub-${path.basename(hubDir)}-`));
  const store = new Store(path.join(dir, 'dinodia.json'));
  const applied = [];
  const broker = {
    getPublicIdentity: async () => ({ serial: HUB, signingPublicKeyPem: keys.hub.publicKey, encryptionPublicKeyPem: crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(), publicKeyFingerprint: sha256(keys.hub.publicKey), encryptionKeyFingerprint: 'e', manufacturingSignature: 'm', generation: 1 }),
    signPlatformRequest: async ({ method, path: p, timestamp, nonce, bodyHash }) => ({ signature: crypto.sign(null, Buffer.from([method, p, timestamp, nonce, bodyHash].map(String).join('\n')), keys.hub.key.privateKey).toString('base64url') }),
  };
  const vault = { get: (k) => (k === 'platform.machineCredential' ? machineSecret : null), set: async () => {}, delete: async () => {} };
  const pairing = new PlatformPairing({ store, vault, identityBroker: broker, apiUrl: base(), serial: HUB, runtime: { capabilities: {} }, requestTimeoutMs: 20000,
    ...(relay ? { applyUpdateOffer: async (envelope, authorization) => { applied.push({ envelope, authorization }); return { ok: true }; } } : {}),
    getAreaSnapshot: () => ({ areas: [] }), clock: () => Date.now() });
  return { pairing, store, applied, dir };
}
async function prepareHub(hub, hubInstallId) {
  await hub.store.savePlatform({ paired: true, provisioningCredentialVersion: 1, hubInstallId });
}
async function tokenState(hub) {
  return hub.pairing.requestWithHubIdentity('/api/hub-agent/token-state', { agentSeenVersion: 0, operatorCredentialVersion: 0, hubRuntime: { capabilities: {} } });
}

// ---- manifest signed like the Mac tool, verified by the REAL Hub verifier ---------------------------
const { canonicalJson, verifyReleaseManifest } = require(path.join(newHubDir, 'src/updater/releaseManifest.js'));
function makeEnvelope({ attempt, sequence = 1, hours = 24, serials = [HUB], window = { timeZone: 'Europe/London', startMinute: 60, endMinute: 240 }, version = '2.1.0' }) {
  const sha = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const payload = { version: 2, releaseId: `native-v2-${sha.slice(0, 24)}`, releaseVersion: version, channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: 10, storeSchemaVersion: 10,
    artifactUrl: `https://releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha, signingKeyId: 'TEST-OTA', releasedAt: iso(now - 60_000), expiresAt: iso(now + hours * 3600_000),
    rollbackPolicy: 'restore-previous-release-keep-store', attemptId: attempt, sequence, sourceCommit: 'c'.repeat(40), artifactSize: 9_000_000, targetHubSerials: serials,
    minimumPredecessorVersion: '2.0.0', maximumPredecessorVersion: '2.0.99', storeWriteCompatibility: 'backward-compatible-writes', activation: { notBefore: iso(now - 60_000), jitterSeconds: 0, window } };
  return { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload)), keys.release.key.privateKey).toString('base64url') };
}
const hubPolicy = () => ({ enabled: true, approvedChannel: 'stable', targetArch: 'aarch64', apiVersion: 2, storeSchemaVersion: 10, signingKeyId: 'TEST-OTA', releaseSigningPublicKey: keys.release.publicKey, allowedArtifactHosts: ['releases.example.invalid'] });
const hubVerifies = (envelope, serial = HUB) => verifyReleaseManifest(envelope, hubPolicy(), { now: Date.now(), requireVersion: 2, hubSerial: serial, activeRelease: { releaseId: 'x', releaseVersion: '2.0.0', manifestDigest: null }, sequenceFloor: 0 });

(async () => {
  dbPort = await freePort();
  // NEXT_PUBLIC_APP_URL is inlined at build time, so the app port must be stable across runs of one build.
  appPort = Number(process.env.OTA_APP_PORT || 3731);
  databaseUrl = `postgresql://postgres:${dbPassword}@127.0.0.1:${dbPort}/ota?schema=public`;
  if (new URL(databaseUrl.replace(/^postgresql/, 'http')).hostname !== '127.0.0.1') throw new Error('loopback only');
  console.log('starting disposable Postgres …');
  run('docker', ['run', '-d', '--rm', '--name', containerName, '-e', `POSTGRES_PASSWORD=${dbPassword}`, '-e', 'POSTGRES_DB=ota', '-p', `127.0.0.1:${dbPort}:5432`, 'postgres:16-alpine']);
  for (let i = 0; i < 40; i += 1) { if (spawnSync('docker', ['exec', containerName, 'pg_isready', '-U', 'postgres', '-d', 'ota']).status === 0) break; await sleep(1000); }
  run('npx', ['prisma', 'migrate', 'deploy'], { cwd: newPlatform, env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl } });
  const { PrismaClient } = require(path.join(newPlatform, 'src/generated/prisma'));
  prisma = new PrismaClient({ datasourceUrl: databaseUrl });

  // ---- seed ----
  const mkEmployee = (role, slug) => prisma.companyEmployeeAccount.create({ data: { displayName: `${slug} (synthetic)`, email: `${slug}@ota-harness.test`, emailNormalized: `${slug}@ota-harness.test`, role, status: 'ACTIVE', passwordHash: hashPassword(PASSWORD) } });
  const cxo = await mkEmployee('CXO', 'cxo'); const ops = await mkEmployee('SENIOR_OPERATIONS_MANAGER', 'ops'); await mkEmployee('INSTALLER', 'installer');
  const identity = await prisma.hubManufacturingIdentity.create({ data: { serialNumber: HUB, signingPublicKey: keys.hub.publicKey, encryptionPublicKey: crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(), signingKeyFingerprint: sha256(keys.hub.publicKey), encryptionKeyFingerprint: crypto.randomUUID() } });
  const home = await prisma.home.create({ data: { lifecycle: 'INSTALLING', installationStatus: 'DRAFT' } });
  const hubRow = await prisma.hubInstallation.create({ data: { homeId: home.id, manufacturingIdentityId: identity.id, serialNumberSnapshot: HUB, state: 'ACTIVE', lifecycleStatus: 'ACTIVE', lastSeenAt: new Date(), updaterTrustState: 'READY' } });
  await prisma.hubCredentialVersion.create({ data: { hubInstallationId: hubRow.id, version: 1, purpose: 'machine-credential', state: 'ACTIVE', tokenHash: sha256(machineSecret) } });
  const hubEnv = (flag) => ({ DINODIA_NATIVE_OTA_OFFERS_ENABLED: flag ? 'true' : '', DINODIA_OTA_ARTIFACT_HOSTS: 'releases.example.invalid' });
  const sessions = {};
  const live = async (attempt, extra = {}) => http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body: { hubInstallationId: hubRow.id, mode: 'ACTIVATE', envelope: makeEnvelope({ attempt, ...extra }) } });
  const oldKeys = {}; let flagOffKeys = null; let withOfferKeys = [];

  // ================= NEW Platform, offers ON =================
  await startPlatform(newPlatform, hubEnv(true));
  sessions.cxo = await login('cxo@ota-harness.test'); sessions.ops = await login('ops@ota-harness.test'); sessions.installer = await login('installer@ota-harness.test');
  const newHub = makeHub(newHubDir, { relay: true }); await prepareHub(newHub, hubRow.id);
  const oldHub = makeHub(oldHubDir, { relay: false }); await prepareHub(oldHub, hubRow.id);
  let offerId = null; let envelope1 = null;

  await journey('roles over real HTTP: only the CXO creates; Operations manager and others cannot; anonymous is 401; cross-origin is refused', async () => {
    const attempt = 'attempt-roles-1';
    const body = { hubInstallationId: hubRow.id, mode: 'ACTIVATE', envelope: makeEnvelope({ attempt }) };
    assert.equal((await http('/api/company/hub-updates', { method: 'POST', body })).status, 401);
    assert.equal((await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.installer, body })).status, 403);
    assert.equal((await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.ops, body })).status, 403);
    assert.equal((await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body, origin: 'https://evil.example.invalid' })).status, 403);
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.installer })).status, 403, 'installer cannot read progress');
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.ops })).status, 200, 'ops manager can read progress');
    const tooMany = await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body: { ...body, envelope: makeEnvelope({ attempt: 'attempt-many', serials: [HUB, 'OTA-PI-2'] }) } });
    assert.equal(tooMany.status, 400); assert.equal(tooMany.body.errorCode, 'hub_update_offer_too_many_hubs');
    const other = await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body: { ...body, envelope: makeEnvelope({ attempt: 'attempt-other', serials: ['SOMEONE-ELSE'] }) } });
    assert.equal(other.body.errorCode, 'hub_update_offer_hub_not_targeted');
    const longLived = await live('attempt-long', { hours: 80 });
    assert.equal(longLived.body.errorCode, 'hub_update_offer_expiry_invalid', 'never more than 72 hours');
    const created = await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    offerId = created.body.offer.id; envelope1 = body.envelope;
    assert.equal((await http('/api/company/hub-updates', { method: 'POST', cookie: sessions.cxo, body })).status, 200, 'idempotent');
  });

  await journey('GET shows the exact target Hub, release and window an approver needs', async () => {
    const list = await http('/api/company/hub-updates', { cookie: sessions.cxo });
    const row = list.body.offers.find((o) => o.id === offerId);
    assert.deepEqual(row.approval.targetHubSerials, [HUB]);
    assert.equal(row.approval.installWindow, 'Europe/London 01:00-04:00');
    assert.equal(row.progress, 'OFFERED'); assert.equal(list.body.offersEnabled, true);
  });

  await journey('REAL exchange: new Hub polls token-state over authenticated HTTP, receives the offer, relays it to the updater with live authorization, and the REAL Hub verifier accepts it', async () => {
    const result = await tokenState(newHub);
    assert.ok(result.updateOffer, 'offer present'); assert.equal(result.updateOffer.mode, 'activate');
    assert.equal(newHub.pairing.relayUpdateOffer(result.updateOffer, { busy: false }), true);
    await sleep(100);
    assert.equal(newHub.applied.length, 1); assert.ok(Number.isSafeInteger(newHub.applied[0].authorization));
    const verified = hubVerifies(newHub.applied[0].envelope);
    assert.equal(verified.ok, true, verified.code);
    assert.equal(hubVerifies(newHub.applied[0].envelope, 'ANOTHER-HUB').code, 'HUB_NOT_AUTHORIZED');
    const row = await prisma.hubUpdateOffer.findUnique({ where: { id: offerId } });
    assert.equal(row.offerCount, 1); assert.ok(row.firstOfferedAt);
    const again = await tokenState(newHub); void again;
    assert.equal((await prisma.hubUpdateOffer.findUnique({ where: { id: offerId } })).offerCount, 1, 'bounded bookkeeping writes');
  });

  await journey('OLD Hub (9f33f79) polls the NEW Platform with a live offer: same response fields it already used, extra field ignored, no failure', async () => {
    const result = await tokenState(oldHub);
    assert.ok(result.updateOffer, 'Platform did send the offer');
    withOfferKeys = Object.keys(result).sort();
    assert.equal(typeof oldHub.pairing.relayUpdateOffer, 'undefined', 'the old Hub has no relay at all');
    for (const field of ['ok', 'hubInstallId', 'latestVersion', 'operatorCredentialStates', 'offlineAuthorisations', 'policyRevision', 'installationSyncMode']) assert.ok(field in result, `old Hub field ${field} still present`);
    await oldHub.pairing.syncNow().catch(() => {});
    const platform = oldHub.store.getPlatform();
    assert.equal(platform.paired, true);
    assert.ok(!/invalid|unsupported/.test(String(platform.lastError || '')), `old Hub sync error: ${platform.lastError}`);
  });

  await journey('NEW Hub full syncNow against the NEW Platform with an offer present keeps normal sync behavior', async () => {
    await newHub.pairing.syncNow().catch(() => {});
    const platform = newHub.store.getPlatform();
    assert.equal(platform.paired, true);
    assert.ok(!/offer|updateOffer|invalid/.test(String(platform.lastError || '')), `new Hub sync error: ${platform.lastError}`);
  });

  await journey('an offer is never shown to a Hub whose updater trust is not ready, nor after the Hub reports it already runs the release', async () => {
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updaterTrustState: 'UNPROVISIONED' } });
    assert.equal((await tokenState(newHub)).updateOffer, undefined);
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updaterTrustState: 'READY', updatePhase: 'active', updateReleaseId: envelope1.payload.releaseId, updateAttemptId: 'attempt-roles-1', activeReleaseVersion: '2.1.0', updateStatusAt: new Date(), updateResultCode: 'ACTIVATED' } });
    assert.equal((await tokenState(newHub)).updateOffer, undefined);
    const row = (await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === offerId);
    assert.equal(row.progress, 'LOCALLY_HEALTHY');
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { lastSuccessfulSyncAt: new Date(Date.now() + 5000) } });
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === offerId).progress, 'CLOUD_CONFIRMED');
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null, activeReleaseVersion: null, updateResultCode: null, lastSuccessfulSyncAt: null } });
  });

  await journey('STOP before activation: Hub staged and deferred; Operations manager pauses; the next poll shows NO offer and the updater never receives a live authorization; resume is CXO-only', async () => {
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updatePhase: 'staged', updateReleaseId: envelope1.payload.releaseId, updateAttemptId: 'attempt-roles-1', updateResultCode: 'DEFERRED_OUTSIDE_WINDOW', updateStatusAt: new Date() } });
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === offerId).progress, 'DEFERRED');
    const paused = await http(`/api/company/hub-updates/${offerId}`, { method: 'POST', cookie: sessions.ops, body: { action: 'pause' } });
    assert.equal(paused.status, 200); assert.equal(paused.body.offer.state, 'PAUSED');
    const calls = newHub.applied.length;
    const result = await tokenState(newHub);
    assert.equal(result.updateOffer, undefined, 'paused offers are not shown');
    assert.equal(newHub.pairing.relayUpdateOffer(result.updateOffer), false);
    await sleep(100); assert.equal(newHub.applied.length, calls, 'no further relay → the staged release cannot activate');
    assert.equal((await http(`/api/company/hub-updates/${offerId}`, { method: 'POST', cookie: sessions.ops, body: { action: 'resume' } })).status, 403);
    assert.equal((await http(`/api/company/hub-updates/${offerId}`, { method: 'POST', cookie: sessions.installer, body: { action: 'pause' } })).status, 403);
    assert.equal((await http(`/api/company/hub-updates/${offerId}`, { method: 'POST', cookie: sessions.cxo, body: { action: 'resume' } })).status, 200);
    assert.equal((await http(`/api/company/hub-updates/${offerId}`, { method: 'POST', cookie: sessions.ops, body: { action: 'revoke' } })).status, 200);
    assert.equal((await tokenState(newHub)).updateOffer, undefined);
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === offerId).progress, 'REVOKED');
    const audits = await prisma.auditEvent.findMany({ where: { targetId: offerId }, select: { action: true, actorId: true } });
    assert.deepEqual(audits.map((a) => a.action).sort(), ['hub_update_offer_created', 'hub_update_offer_pause', 'hub_update_offer_resume', 'hub_update_offer_revoke']);
    assert.ok(audits.some((a) => a.actorId === ops.id) && audits.some((a) => a.actorId === cxo.id), 'audit names the actors');
  });

  await journey('offer expiry: an expired offer disappears from the poll and is reported EXPIRED; a stale Hub report is STALE_UNKNOWN, never progress', async () => {
    const created = await live('attempt-expiry', { sequence: 2, hours: 24 });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.offer.id;
    assert.ok((await tokenState(newHub)).updateOffer, 'live offer shown');
    await prisma.hubUpdateOffer.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await tokenState(newHub)).updateOffer, undefined, 'expired offer not shown');
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === id).progress, 'EXPIRED');
    await prisma.hubUpdateOffer.update({ where: { id }, data: { state: 'REVOKED' } });
    const third = await live('attempt-stale', { sequence: 3 });
    assert.equal(third.status, 201);
    const sid = third.body.offer.id;
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updatePhase: 'activating', updateBusy: true, updateReleaseId: third.body.offer.releaseId, updateAttemptId: 'attempt-stale', updateStatusAt: new Date(Date.now() - 3 * 3600_000) } });
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offers.find((o) => o.id === sid).progress, 'STALE_UNKNOWN');
    await prisma.hubUpdateOffer.update({ where: { id: sid }, data: { state: 'REVOKED' } });
    await prisma.hubInstallation.update({ where: { id: hubRow.id }, data: { updatePhase: 'idle', updateBusy: false, updateReleaseId: null, updateAttemptId: null } });
  });

  await journey('offline Hub: no poll means no relay and no state change; the offer simply waits and later expires', async () => {
    // A Hub whose sync failed schedules its own backoff retry; "offline" means no poll at all.
    for (const hub of [newHub, oldHub]) { clearTimeout(hub.pairing.retryTimer); hub.pairing.stop?.(); }
    const created = await live('attempt-offline', { sequence: 4 });
    assert.equal(created.status, 201);
    const before = newHub.applied.length;
    await sleep(500);
    assert.equal(newHub.applied.length, before);
    assert.equal((await prisma.hubUpdateOffer.findUnique({ where: { id: created.body.offer.id } })).offerCount, 0, 'never offered while the Hub is silent');
    await prisma.hubUpdateOffer.update({ where: { id: created.body.offer.id }, data: { state: 'REVOKED' } });
  });

  // Capture the new Platform's flag-ON poll shape for comparison.
  await stopPlatform();

  // ================= NEW Platform, offers OFF (default) =================
  await startPlatform(newPlatform, hubEnv(false));
  await prisma.hubUpdateOffer.updateMany({ where: { state: 'OFFERED' }, data: { state: 'REVOKED' } });
  const liveOffer = await prisma.hubUpdateOffer.create({ data: { hubInstallationId: hubRow.id, releaseId: 'native-v2-flagoff', releaseVersion: '2.9.0', attemptId: 'attempt-flagoff', sequence: 99, mode: 'ACTIVATE', envelope: makeEnvelope({ attempt: 'attempt-flagoff', sequence: 99 }), manifestDigest: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), expiresAt: new Date(Date.now() + 3600_000), createdByEmployeeId: cxo.id } });
  await journey('default-OFF flag: even with a live offer in the database the poll response is exactly the pre-OTA shape and creating offers is refused', async () => {
    sessions.cxo = await login('cxo@ota-harness.test');
    const result = await tokenState(newHub);
    assert.equal('updateOffer' in result, false);
    flagOffKeys = Object.keys(result).sort();
    assert.equal(newHub.pairing.relayUpdateOffer(result.updateOffer), false);
    const refused = await live('attempt-off-create', { sequence: 100 });
    assert.equal(refused.status, 503); assert.equal(refused.body.errorCode, 'hub_update_offers_disabled');
    assert.equal((await http('/api/company/hub-updates', { cookie: sessions.cxo })).body.offersEnabled, false);
    await newHub.pairing.syncNow().catch(() => {});
    assert.ok(!/offer/.test(String(newHub.store.getPlatform().lastError || '')));
  });
  await prisma.hubUpdateOffer.delete({ where: { id: liveOffer.id } });
  assert.ok(withOfferKeys.includes('updateOffer') && withOfferKeys.filter((k) => k !== 'updateOffer').join() === flagOffKeys.join(), 'flag on adds exactly one field to the poll');
  await stopPlatform();

  // ================= OLD Platform (base 0058e81) =================
  await startPlatform(oldPlatform, {});
  await journey('NEW Hub against the OLDER Platform (no OTA code, no table use): normal poll and sync, relay is a no-op, response shape equals the flag-off shape', async () => {
    const result = await tokenState(newHub);
    assert.equal('updateOffer' in result, false);
    assert.equal(Object.keys(result).sort().join(), flagOffKeys.join(), 'new Platform with the flag off is shape-identical to the old Platform');
    assert.equal(newHub.pairing.relayUpdateOffer(result.updateOffer), false);
    await newHub.pairing.syncNow().catch(() => {});
    assert.equal(newHub.store.getPlatform().paired, true);
    const old = await tokenState(oldHub);
    assert.equal(Object.keys(old).sort().join(), flagOffKeys.join(), 'old Hub + old Platform shape is the same baseline');
    void oldKeys;
  });
  await stopPlatform();

  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(stateDir, 'ota-http-results.json'), `${JSON.stringify({ at: new Date().toISOString(), results }, null, 2)}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} journeys passed`);
  process.exitCode = failed.length ? 1 : 0;
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await stopPlatform().catch(() => {});
  try { await prisma?.$disconnect(); } catch {}
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
});
