// Disposable loopback-only Postgres check for the OTA offer-retirement migration and the real offer,
// wave and sync-ingestion code. It starts its own throw-away container and never reads any credential.
//   usage (from the repository root, Docker running): node scripts/hub_update_retirement_db_check.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const NEW_MIGRATION = '20261213010000_hub_update_offer_retirement';
const name = `dinodia-ota-retire-${process.pid}`;
const password = randomBytes(24).toString('hex');
const env = Object.fromEntries(['PATH', 'TMPDIR', 'HOME', 'LANG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const redact = (s) => String(s || '').replaceAll(password, '[redacted]');
const step = (label, detail = '') => console.log(`✔ ${label}${detail ? ` — ${detail}` : ''}`);
// Inside the repository so the throw-away Prisma config can resolve its imports; removed on exit.
const scratch = fs.mkdtempSync(path.join(root, '.ota-db-check-'));
let started = false; let db;

const cache = new Map();
function load(file) {
  if (cache.has(file)) return cache.get(file);
  const loaded = { exports: {} };
  cache.set(file, loaded.exports);
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText)((id) => {
    if (id === '@/lib/stage1Auth' || id === './stage1Auth') return authStub;
    if (id === '@/lib/prisma') return { get prisma() { return db; } };
    if (id.startsWith('@/') || id.startsWith('./') || id.startsWith('../')) {
      const base = id.startsWith('@/') ? path.join('src', id.slice(2)) : path.join(path.dirname(file), id);
      const found = [`${base}.ts`, `${base}.mjs`, base].find((candidate) => fs.existsSync(path.join(root, candidate)) && fs.statSync(path.join(root, candidate)).isFile());
      if (!found) throw new Error(`cannot resolve ${id} from ${file}`);
      return found.endsWith('.ts') ? load(found) : require(path.join(root, found));
    }
    return require(id);
  }, loaded, loaded.exports);
  cache.set(file, loaded.exports);
  return loaded.exports;
}
class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
// Only sign-in is stubbed for the route handlers: who the employee is, and their role. Everything else is real.
let actor = null;
const signedIn = async (_request, roles) => { if (!roles.includes(actor.role)) throw new AuthError(403, 'employee_role_denied'); return actor; };
const authStub = { Stage1AuthError: AuthError, requireEmployee: signedIn, requireEmployeeRecentAuth: signedIn,
  authErrorResponse: (error) => Response.json({ ok: false, error: error.code || error.message }, { status: error.status || 500 }) };
const psql = (sql) => execFileSync('docker', ['exec', '-i', name, 'psql', '-U', 'postgres', '-d', 'dinodia_ota', '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' }).trim();

try {
  execFileSync('docker', ['run', '-d', '--name', name, '--memory=256m', '--cpus=1', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=dinodia_ota', '-p', '127.0.0.1::5432', 'postgres:16-alpine'],
    { env: { ...env, POSTGRES_PASSWORD: password }, stdio: 'pipe' });
  started = true;
  let ready = false;
  for (let i = 0; i < 80; i++) { if (spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'dinodia_ota'], { stdio: 'ignore' }).status === 0) { ready = true; break; } await new Promise((r) => setTimeout(r, 250)); }
  assert.ok(ready, 'disposable Postgres became ready');
  const address = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0];
  assert.match(address, /^127\.0\.0\.1:\d+$/, 'loopback only');
  const url = `postgresql://postgres:${password}@${address}/dinodia_ota`;
  const prismaEnv = { ...env, DATABASE_URL: url, DIRECT_URL: url };
  const prisma = (...args) => {
    const result = spawnSync('npx', ['--no-install', 'prisma', ...args], { cwd: root, env: prismaEnv, encoding: 'utf8' });
    return { status: result.status, out: redact(result.stdout + result.stderr) };
  };

  // ---- 1. the schema as Production has it today, with offers already in every awkward state ----------
  const before = path.join(scratch, 'prisma');
  fs.cpSync(path.join(root, 'prisma'), before, { recursive: true });
  fs.rmSync(path.join(before, 'migrations', NEW_MIGRATION), { recursive: true });
  const config = path.join(scratch, 'prisma.config.ts'); // the repository config pins its own migrations path
  fs.writeFileSync(config, `import { defineConfig } from 'prisma/config';\nexport default defineConfig({ schema: 'prisma/schema.prisma', migrations: { path: 'prisma/migrations' }, engine: 'classic', datasource: { url: process.env.DATABASE_URL!, directUrl: process.env.DIRECT_URL! } });\n`);
  let result = prisma('migrate', 'deploy', '--config', config);
  assert.equal(result.status, 0, result.out);
  step('current schema applied to disposable postgres:16-alpine (loopback, synthetic credentials)');

  const fill = (table, overrides) => {
    const cols = psql(`SELECT column_name || '|' || data_type || '|' || udt_name FROM information_schema.columns WHERE table_schema='public' AND table_name='${table}' AND is_nullable='NO' AND column_default IS NULL`).split('\n').filter(Boolean);
    const values = {};
    for (const line of cols) {
      const [col, type, udt] = line.split('|');
      if (col in overrides) continue;
      if (type === 'uuid') values[col] = `'${randomUUID()}'`;
      else if (/char|text/.test(type)) values[col] = `'fx-${col}-${randomBytes(4).toString('hex')}'`;
      else if (/timestamp/.test(type)) values[col] = 'now()';
      else if (/int|numeric|double|real/.test(type)) values[col] = '0';
      else if (type === 'boolean') values[col] = 'false';
      else if (/json/.test(type) || type === 'ARRAY') values[col] = `'{}'`;
      else if (type === 'USER-DEFINED') values[col] = `(SELECT enumlabel::"${udt}" FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname='${udt}' ORDER BY enumsortorder LIMIT 1)`;
      else throw new Error(`no fixture value for ${table}.${col} (${type})`);
    }
    for (const [col, v] of Object.entries(overrides)) values[col] = v;
    return psql(`SET session_replication_role = replica; INSERT INTO public."${table}" (${Object.keys(values).map((c) => `"${c}"`).join(',')}) VALUES (${Object.values(values).join(',')}) RETURNING id`).split('\n').find((l) => /^[0-9a-f-]{36}$/.test(l));
  };
  const serials = ['PI-EXPIRED', 'PI-CONFIRMED', 'PI-PAUSED', 'PI-UNRESOLVED', 'PI-FRESH', 'PI-RACE', 'PI-SAFE', 'PI-SAFE-2', 'PI-ROUTE-A', 'PI-ROUTE-B', 'PI-ROUTE-C', 'PI-ROUTE-D'];
  const hubs = Object.fromEntries(serials.map((serial) => [serial, fill('HubInstallation', { homeId: `'${fill('Home', {})}'`, manufacturingIdentityId: `'${fill('HubManufacturingIdentity', { serialNumber: `'${serial}'` })}'`, serialNumberSnapshot: `'${serial}'`, state: `'ACTIVE'`, lifecycleStatus: `'ACTIVE'`, updaterTrustState: `'READY'`, activeReleaseVersion: `'2.0.3'` })]));
  const RELEASE = 'native-v2-aaaaaaaaaaaaaaaaaaaaaaaa';
  const oldRow = (serial, { state = 'OFFERED', attempt, expires = "now() + interval '1 day'", delivered = true }) => psql(`INSERT INTO public."HubUpdateOffer" ("hubInstallationId","releaseId","releaseVersion","attemptId","sequence","mode","state","envelope","manifestDigest","artifactSha256","expiresAt","createdByEmployeeId","offerCount","lastOfferedAt")
    VALUES ('${hubs[serial]}','${RELEASE}','2.1.0','${attempt}',1,'ACTIVATE','${state}','{}','${'a'.repeat(64)}','${'b'.repeat(64)}',${expires},'${randomUUID()}',${delivered ? 1 : 0},${delivered ? "now() at time zone 'utc'" : 'NULL'}) RETURNING id`).split('\n')[0];
  oldRow('PI-EXPIRED', { attempt: 'old-expired', expires: "(now() at time zone 'utc') - interval '1 hour'", delivered: false });
  oldRow('PI-CONFIRMED', { attempt: 'old-confirmed' });
  oldRow('PI-PAUSED', { attempt: 'old-paused', state: 'PAUSED', delivered: false });
  oldRow('PI-UNRESOLVED', { attempt: 'old-unresolved', state: 'REVOKED' });
  psql(`UPDATE public."HubInstallation" SET "updatePhase"='active', "updateReleaseId"='${RELEASE}', "updateAttemptId"='old-confirmed', "activeReleaseVersion"='2.1.0',
    "updateStatusAt"=(now() at time zone 'utc') - interval '2 minutes', "lastSuccessfulSyncAt"=(now() at time zone 'utc') - interval '1 minute' WHERE id='${hubs['PI-CONFIRMED']}'`);
  const snapshot = () => psql(`SELECT "attemptId","state","sequence","manifestDigest","offerCount","expiresAt" FROM public."HubUpdateOffer" ORDER BY "attemptId"`);
  const oldSnapshot = snapshot();
  step('seeded old rows', 'expired OFFERED, confirmed OFFERED, PAUSED, delivered-then-REVOKED (unresolved)');

  // ---- 2. the additive migration on top of them ------------------------------------------------------
  result = prisma('migrate', 'deploy');
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, new RegExp(NEW_MIGRATION));
  assert.equal(snapshot(), oldSnapshot, 'no existing row was rewritten');
  assert.equal(psql(`SELECT count(*) FROM public."HubUpdateOffer" WHERE "outcome" IS NOT NULL OR "authorizedAt" IS NOT NULL`), '0');
  result = prisma('migrate', 'diff', '--from-url', url, '--to-schema-datamodel', 'prisma/schema.prisma');
  const drift = result.out.split(/\n(?=\[[*+-]\] )/).filter((section) => /HubUpdateOffer/.test(section)).join('\n').split('\n').map((l) => l.trim()).filter((l) => l && !/Changed the `HubUpdateOffer` table/.test(l));
  assert.ok(drift.every((l) => /Altered column `id` \(default changed/.test(l)), `unexpected drift: ${drift.join(' | ')}`);
  step('migration applied over old rows', 'rows unchanged; only the repository-wide id-default drift');
  await assert.rejects(async () => psql(`UPDATE public."HubUpdateOffer" SET "state"='DONE' WHERE "attemptId"='old-paused'`));
  await assert.rejects(async () => psql(`UPDATE public."HubUpdateOffer" SET "expansionOverrideAt"=now() WHERE "attemptId"='old-paused'`));
  step('database checks reject an unknown state and a partial override');

  // ---- 3. real code against the real database --------------------------------------------------------
  const lifecycle = load('src/lib/hubUpdateLifecycle.ts');
  const offers = load('src/lib/hubUpdateOffers.ts');
  const waves = load('src/lib/hubUpdateWaves.ts');
  const ingestion = load('src/lib/hubSyncIngestion.ts');
  const { PrismaClient, Prisma } = require(path.join(root, 'src/generated/prisma'));
  db = new PrismaClient({ datasourceUrl: url });
  const keys = generateKeyPairSync('ed25519');
  Object.assign(process.env, { DINODIA_NATIVE_OTA_OFFERS_ENABLED: 'true', DINODIA_OTA_ARTIFACT_HOSTS: 'hub-releases.example.invalid', DINODIA_OTA_MAX_TARGET_HUBS: '3',
    DINODIA_OTA_RELEASE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }) });
  const CXO = { id: randomUUID(), role: 'CXO' }; const OPS = { id: randomUUID(), role: 'SENIOR_OPERATIONS_MANAGER' };
  const tx = (fn) => db.$transaction(fn, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const envelope = (targets, attemptId, sequence, releaseId = 'native-v2-bbbbbbbbbbbbbbbbbbbbbbbb') => {
    const sha = 'e'.repeat(64); const now = Date.now();
    const payload = { version: 2, releaseId, releaseVersion: '2.2.0', channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2, minimumStoreSchemaVersion: 10, storeSchemaVersion: 10,
      artifactUrl: `https://hub-releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha, artifactSize: 9_000_000, signingKeyId: 'DINODIA-RELEASE-1', releasedAt: iso(now - 60_000), expiresAt: iso(now + 3600_000),
      rollbackPolicy: 'restore-previous-release-keep-store', attemptId, sequence, sourceCommit: 'c'.repeat(40), targetHubSerials: targets, minimumPredecessorVersion: '2.0.3', maximumPredecessorVersion: '2.1.0',
      storeWriteCompatibility: 'backward-compatible-writes', activation: { notBefore: iso(now - 60_000), jitterSeconds: 0, window: null } };
    return { payload, signature: sign(null, Buffer.from(offers.canonicalJson(payload)), keys.privateKey).toString('base64url') };
  };
  const rowOf = (attemptId, serial) => db.hubUpdateOffer.findFirstOrThrow({ where: { attemptId, ...(serial ? { hubInstallationId: hubs[serial] } : {}) } });
  const start = async (env) => { const preview = await waves.previewHubUpdateWave(db, env); return tx((t) => waves.startHubUpdateWave(t, CXO, env, preview.summary.manifestDigest)); };

  await tx((t) => lifecycle.reconcileHubUpdateOffers(t, {}));
  assert.deepEqual([(await rowOf('old-expired')).state, (await rowOf('old-confirmed')).state, (await rowOf('old-confirmed')).outcome, (await rowOf('old-paused')).state, (await rowOf('old-unresolved')).state],
    ['EXPIRED', 'COMPLETED', 'CONFIRMED', 'PAUSED', 'REVOKED']);
  step('old rows reconciled', 'expired → EXPIRED, confirmed → COMPLETED with evidence, paused and revoked unchanged');

  const blockedPreview = await waves.previewHubUpdateWave(db, envelope(['PI-UNRESOLVED'], 'w-unresolved', 2));
  assert.equal(blockedPreview.targets[0].reason, 'hub_activation_unresolved');
  step('a delivered, stopped, unaccounted-for attempt blocks a new offer to that Hub');

  // Two different waves started at the same moment for one Hub: exactly one wins.
  const race = await Promise.allSettled([start(envelope(['PI-RACE'], 'race-a', 2)), start(envelope(['PI-RACE'], 'race-b', 3))]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1, race.map((r) => r.reason?.code || r.reason?.message || 'ok').join(' / '));
  assert.equal(await db.hubUpdateOffer.count({ where: { hubInstallationId: hubs['PI-RACE'], state: 'OFFERED' } }), 1);
  step('simultaneous starts', 'exactly one live offer');
  const winner = await db.hubUpdateOffer.findFirstOrThrow({ where: { hubInstallationId: hubs['PI-RACE'], state: 'OFFERED' } });
  await tx((t) => waves.transitionHubUpdateWave(t, OPS, winner.releaseId, winner.attemptId, 'revoke'));

  // The authenticated sync path: real event ingestion, sync time, then retirement, in one transaction.
  const fresh = envelope(['PI-FRESH'], 'fresh-1', 2);
  await start(fresh);
  assert.equal((await offers.selectOfferForHub(db, { id: hubs['PI-FRESH'] })).mode, 'activate');
  assert.ok((await rowOf('fresh-1')).authorizedAt, 'lease issuance is recorded');
  const sync = (revision, payload) => tx(async (t) => {
    const now = new Date();
    await ingestion.applyHubSyncEvent(t, { event: { type: 'update.status', payload: { revision, trustState: 'ready', releaseId: payload.releaseId ?? fresh.payload.releaseId, attemptId: 'fresh-1', busy: false,
      updatedAt: new Date(now.getTime() - 1000).toISOString(), ...payload } }, homeId: 'unused', hubInstallationId: hubs['PI-FRESH'], streamId: 'stream', identityGeneration: 1, now, suppressedEventIds: new Set() });
    await t.hubInstallation.update({ where: { id: hubs['PI-FRESH'] }, data: { lastSuccessfulSyncAt: now }, select: { id: true } });
    await lifecycle.reconcileHubUpdateOffers(t, { hubInstallationIds: [hubs['PI-FRESH']] }, now);
  });
  await sync(1, { phase: 'health_check', activeReleaseVersion: '2.0.3', resultCode: null, busy: true });
  assert.equal((await rowOf('fresh-1')).state, 'OFFERED');
  await sync(2, { phase: 'active', activeReleaseVersion: '2.2.0', resultCode: 'ACTIVATED' });
  const confirmed = await rowOf('fresh-1');
  assert.deepEqual([confirmed.state, confirmed.outcome, confirmed.outcomeEvidence.activeReleaseVersion], ['COMPLETED', 'CONFIRMED', '2.2.0']);
  assert.equal(await offers.selectOfferForHub(db, { id: hubs['PI-FRESH'] }), null);
  step('sync ingestion retires the offer atomically with its evidence');

  // Expiry racing lease issuance, and retirement racing pause/stop.
  await start(envelope(['PI-CONFIRMED'], 'expiring', 2));
  await db.hubUpdateOffer.updateMany({ where: { attemptId: 'expiring' }, data: { expiresAt: new Date(Date.now() + 700) } });
  await db.hubInstallation.update({ where: { id: hubs['PI-CONFIRMED'] }, data: { updatePhase: 'idle' }, select: { id: true } });
  await new Promise((r) => setTimeout(r, 900));
  const [lease] = await Promise.all([offers.selectOfferForHub(db, { id: hubs['PI-CONFIRMED'] }), tx((t) => lifecycle.reconcileHubUpdateOffers(t, {})).catch(() => null)]);
  assert.equal(lease, null, 'no lease at or after expiry');
  assert.equal((await rowOf('expiring')).state, 'EXPIRED');
  step('expiry racing lease issuance', 'no lease; row EXPIRED');

  await start(envelope(['PI-CONFIRMED'], 'contended', 3));
  const contested = await rowOf('contended');
  const outcomes = await Promise.allSettled([
    tx((t) => waves.transitionHubUpdateWave(t, OPS, contested.releaseId, 'contended', 'revoke')),
    tx((t) => waves.transitionHubUpdateWave(t, OPS, contested.releaseId, 'contended', 'pause')),
    db.hubUpdateOffer.updateMany({ where: { id: contested.id, state: 'OFFERED' }, data: { state: 'EXPIRED' } }),
  ]);
  const finalState = (await rowOf('contended')).state;
  assert.ok(['REVOKED', 'PAUSED', 'EXPIRED'].includes(finalState), finalState);
  assert.equal(await db.hubUpdateOffer.count({ where: { hubInstallationId: hubs['PI-CONFIRMED'], state: 'OFFERED' } }), 0);
  step('pause, stop and retirement racing', `one writer wins (${finalState}); ${outcomes.filter((o) => o.status === 'rejected').length} rejected and retryable`);

  // Stop cannot clear a failed gate; the override can, and is audited.
  await start(envelope(['PI-PAUSED'], 'gate-probe', 2, 'native-v2-dddddddddddddddddddddddd')).catch(() => null);
  const paused = await rowOf('old-paused');
  await tx((t) => waves.transitionHubUpdateWave(t, OPS, RELEASE, paused.attemptId, 'revoke'));
  const gated = envelope(['PI-EXPIRED'], 'expand', 2, RELEASE);
  let preview = await waves.previewHubUpdateWave(db, gated);
  assert.equal(preview.canStart, false, 'the stopped, delivered, unproven attempt still gates the release');
  await assert.rejects(() => tx((t) => waves.overrideHubUpdateExpansion(t, OPS, RELEASE, 'old-unresolved', 'bench hub was re-imaged')), /employee_role_denied/);
  await tx((t) => waves.overrideHubUpdateExpansion(t, CXO, RELEASE, 'old-unresolved', 'bench hub was re-imaged'));
  preview = await waves.previewHubUpdateWave(db, gated);
  assert.equal(preview.canStart, true, JSON.stringify(preview));
  assert.equal(await db.auditEvent.count({ where: { action: 'hub_update_expansion_override' } }), 1);
  step('Stop cannot clear the gate; an audited CXO override can');

  // ---- 4. the same-Hub interlock against the real database (§15.ag finding 1) ------------------------
  const SAFE = 'native-v2-eeeeeeeeeeeeeeeeeeeeeeee';
  const safeId = hubs['PI-SAFE'];
  let sequence = 10;
  const reading = (askedAt, extra = {}) => ({ askedAt, busy: false, manualRecovery: false, deferred: false, phase: 'idle', phaseDetail: 'idle', resultCode: null, ...extra });
  const unresolved = async (serial, attemptId) => {
    const row = await db.hubUpdateOffer.findFirstOrThrow({ where: { attemptId, hubInstallationId: hubs[serial] }, include: { hubInstallation: { select: lifecycle.HUB_EVIDENCE_SELECT } } });
    return lifecycle.activationUnresolved(row, row.hubInstallation);
  };
  const later = async (serial, attemptId) => new Date((await rowOf(attemptId, serial)).authorizedAt.getTime() + lifecycle.OTA_OBSERVATION_SETTLE_MS + 1);
  const open = async (serials, attemptId) => { sequence += 1; await start(envelope(serials, attemptId, sequence, SAFE)); return rowOf(attemptId, serials[0]); };
  const revoke = (attemptId) => tx((t) => waves.transitionHubUpdateWave(t, OPS, SAFE, attemptId, 'revoke'));
  const settle = async (attemptId, serial = 'PI-SAFE') => {
    await lifecycle.recordRestObservation(db, hubs[serial], reading(await later(serial, attemptId)));
    assert.equal(await unresolved(serial, attemptId), false);
  };
  const reasonFor = async (serial) => { sequence += 1; return (await waves.previewHubUpdateWave(db, envelope([serial], `probe-${sequence}`, sequence, SAFE))).targets[0].reason; };

  // Issuance racing Pause and Stop: a lease that went out is always recorded and always blocks.
  const seen = { leased: 0, refused: 0 };
  for (const [index, action] of ['pause', 'revoke', 'pause', 'revoke', 'pause', 'revoke', 'pause', 'revoke'].entries()) {
    const attemptId = `issue-${index}`;
    await open(['PI-SAFE'], attemptId);
    const act = () => tx((t) => waves.transitionHubUpdateWave(t, OPS, SAFE, attemptId, action));
    const jobs = index % 4 < 2 ? [offers.selectOfferForHub(db, { id: safeId }), act()] : [act(), offers.selectOfferForHub(db, { id: safeId })];
    const settled = await Promise.allSettled(jobs);
    const lease = settled[index % 4 < 2 ? 0 : 1];
    const row = await rowOf(attemptId);
    if (lease.status === 'fulfilled' && lease.value) { seen.leased += 1; assert.ok(row.authorizedAt, 'a lease that was handed out is recorded'); assert.equal(await unresolved('PI-SAFE', attemptId), true); }
    else seen.refused += 1;
    if (row.state === 'OFFERED') await act(); // the transition lost a serialisation race: the operator retries
    assert.equal(await offers.selectOfferForHub(db, { id: safeId }), null, 'nothing is issued after the action committed');
    if ((await rowOf(attemptId)).state === 'PAUSED') await revoke(attemptId);
    if ((await rowOf(attemptId)).authorizedAt) await settle(attemptId);
  }
  step('lease issuance racing Pause and Stop', `${seen.leased} leased (recorded and blocking), ${seen.refused} refused`);

  // Omitted, mismatched and stale evidence; then fresh evidence.
  await open(['PI-SAFE'], 'silent');
  await offers.selectOfferForHub(db, { id: safeId });
  await revoke('silent');
  await db.hubInstallation.update({ where: { id: safeId }, data: { updatePhase: 'idle', updateStatusAt: new Date(Date.now() - 86_400_000), lastSuccessfulSyncAt: new Date(Date.now() + 3_600_000) }, select: { id: true } });
  await tx((t) => lifecycle.reconcileHubUpdateOffers(t, { hubInstallationIds: [safeId] }));
  assert.equal(await reasonFor('PI-SAFE'), 'hub_activation_unresolved');
  step('old idle status plus a later sync that carries no updater status', 'still blocked');
  let revision = 100;
  const report = (serial, payload) => tx(async (t) => {
    const now = new Date(); revision += 1;
    await ingestion.applyHubSyncEvent(t, { event: { type: 'update.status', payload: { revision, trustState: 'ready', busy: false, activeReleaseVersion: '2.0.3', updatedAt: new Date(now.getTime() - 1000).toISOString(), ...payload } },
      homeId: 'unused', hubInstallationId: hubs[serial], streamId: 'stream', identityGeneration: 1, now, suppressedEventIds: new Set() });
    await t.hubInstallation.update({ where: { id: hubs[serial] }, data: { lastSuccessfulSyncAt: now }, select: { id: true } });
    await lifecycle.reconcileHubUpdateOffers(t, { hubInstallationIds: [hubs[serial]] }, now);
  });
  await report('PI-SAFE', { releaseId: SAFE, attemptId: 'issue-0', phase: 'rolled_back', resultCode: 'ROLLED_BACK' });
  assert.equal(await reasonFor('PI-SAFE'), 'hub_activation_unresolved');
  await report('PI-SAFE', { releaseId: 'native-v2-ffffffffffffffffffffffff', attemptId: 'silent', phase: 'failed', resultCode: 'SERVICE_STOP_FAILED' });
  assert.equal(await reasonFor('PI-SAFE'), 'hub_activation_unresolved');
  step('reports about another attempt or another release', 'still blocked');
  const authorised = (await rowOf('silent')).authorizedAt;
  assert.equal((await lifecycle.recordRestObservation(db, safeId, reading(new Date(authorised.getTime() + 30_000)))).proven, 0);
  assert.equal((await lifecycle.recordRestObservation(db, safeId, reading(await later('PI-SAFE', 'silent'), { busy: true }))).proven, 0);
  assert.equal((await lifecycle.recordRestObservation(db, safeId, reading(await later('PI-SAFE', 'silent')))).proven, 1);
  assert.deepEqual([(await rowOf('silent')).restProof, await reasonFor('PI-SAFE')], ['OBSERVED', null]);
  step('updater reading', 'too early or busy refused; a later at-rest reading unblocks and is recorded');

  // A valid late report after Stop.
  await open(['PI-SAFE'], 'late');
  await offers.selectOfferForHub(db, { id: safeId });
  await revoke('late');
  await report('PI-SAFE', { releaseId: SAFE, attemptId: 'late', phase: 'rolled_back', resultCode: 'ROLLED_BACK' });
  const lateRow = await rowOf('late');
  assert.deepEqual([lateRow.state, lateRow.outcome, lateRow.restProof, await reasonFor('PI-SAFE')], ['REVOKED', 'ROLLED_BACK', 'TERMINAL', null]);
  step('late valid report after Stop', 'outcome recorded, delivery not reopened, Hub unblocked');

  // A reading being recorded while a new lease is issued: the row must end up unresolved if the lease went out.
  await open(['PI-SAFE'], 'crossing');
  await offers.selectOfferForHub(db, { id: safeId });
  for (let i = 0; i < 6; i++) {
    const old = new Date(Date.now() - 600_000);
    await db.hubUpdateOffer.updateMany({ where: { attemptId: 'crossing' }, data: { authorizedAt: old, restProof: null, restProvenAt: null } });
    const jobs = [() => lifecycle.recordRestObservation(db, safeId, reading(new Date(old.getTime() + lifecycle.OTA_OBSERVATION_SETTLE_MS + 1000))), () => offers.selectOfferForHub(db, { id: safeId })];
    if (i % 2) jobs.reverse();
    await Promise.all(jobs.map((job) => job()));
    assert.ok((await rowOf('crossing')).authorizedAt.getTime() > old.getTime());
    assert.equal(await unresolved('PI-SAFE', 'crossing'), true, 'an earlier reading never covers a newer lease');
  }
  await revoke('crossing'); await settle('crossing');
  step('reading racing a new lease', 'the newer lease stays unresolved');

  // An expansion override on one Hub touches neither Hub's interlock.
  const PAIR = 'native-v2-999999999999999999999999'; // a new release: the gate of the one above is not under test
  sequence += 1; await start(envelope(['PI-SAFE', 'PI-SAFE-2'], 'pair', sequence, PAIR));
  await offers.selectOfferForHub(db, { id: safeId });
  await offers.selectOfferForHub(db, { id: hubs['PI-SAFE-2'] });
  await db.hubInstallation.update({ where: { id: safeId }, data: { updatePhase: 'maintenance', updateBusy: true }, select: { id: true } });
  await tx((t) => waves.transitionHubUpdateWave(t, OPS, PAIR, 'pair', 'revoke'));
  await tx((t) => waves.overrideHubUpdateExpansion(t, CXO, PAIR, 'pair', 'synthetic reason for the check'));
  assert.deepEqual([await reasonFor('PI-SAFE'), await reasonFor('PI-SAFE-2')], ['hub_activation_unresolved', 'hub_activation_unresolved']);
  await settle('pair', 'PI-SAFE-2');
  assert.deepEqual([await reasonFor('PI-SAFE'), await reasonFor('PI-SAFE-2')], ['hub_activation_unresolved', null]);
  step('expansion override', 'clears no Hub; each Hub unblocks only on its own evidence');

  // ---- 5. every activation path answers to one policy, at the real route handlers (§15.ai finding 1) --
  const single = load('src/app/api/company/hub-updates/route.ts');
  const singleAction = load('src/app/api/company/hub-updates/[offerId]/route.ts');
  const waveRoute = load('src/app/api/company/hub-updates/waves/route.ts');
  const waveAction = load('src/app/api/company/hub-updates/waves/action/route.ts');
  const waveOverride = load('src/app/api/company/hub-updates/waves/override/route.ts');
  process.env.DINODIA_OTA_MAX_TARGET_HUBS = '1'; // the pilot cap
  const origin = 'http://portal.example.invalid';
  const call = async (handler, body, { as = CXO, params, from = origin } = {}) => {
    actor = as;
    const response = await handler(new Request(`${origin}/api`, { method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(body) }), params ? { params: Promise.resolve(params) } : undefined);
    const json = await response.json();
    return [response.status, json.error ?? null, json];
  };
  const startWave = async (env) => {
    const preview = await waves.previewHubUpdateWave(db, env);
    return (await call(waveRoute.POST, { envelope: env, confirmManifestDigest: preview.summary.manifestDigest })).slice(0, 2);
  };
  const singleCreate = async (serial, env, mode = 'ACTIVATE') => (await call(single.POST, { hubInstallationId: hubs[serial], mode, envelope: env })).slice(0, 2);
  const R1 = 'native-v2-111111111111111111111111';
  const poll = (serial) => offers.selectOfferForHub(db, { id: hubs[serial] });

  // An unconfirmed first wave: the Hub was admitted and then went quiet.
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-A'], 'r-a', 30, R1)), [201, null]);
  await db.hubInstallation.updateMany({ where: { id: { in: [hubs['PI-ROUTE-A'], hubs['PI-ROUTE-B'], hubs['PI-ROUTE-C'], hubs['PI-ROUTE-D']] } }, data: { updaterTrustState: 'READY', updatePhase: 'idle' } });
  assert.equal((await poll('PI-ROUTE-A')).mode, 'activate');
  assert.deepEqual((await call(waveAction.POST, { releaseId: R1, waveId: 'r-a', action: 'revoke' }, { as: OPS })).slice(0, 2), [200, null]);

  // A second signed manifest for the same unproven release, one target, by either route.
  assert.deepEqual(await singleCreate('PI-ROUTE-B', envelope(['PI-ROUTE-B'], 'r-b-single', 31, R1)), [409, 'hub_update_activation_requires_wave']);
  assert.equal(await db.hubUpdateOffer.count({ where: { hubInstallationId: hubs['PI-ROUTE-B'] } }), 0);
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-B'], 'r-b', 31, R1)), [409, 'hub_update_wave_previous_not_confirmed']);
  step('single-offer route and wave route: a second Hub is refused while the first is unconfirmed');
  const two = envelope(['PI-ROUTE-B', 'PI-ROUTE-C'], 'r-two', 31, R1);
  assert.deepEqual((await call(waveRoute.POST, { envelope: two, confirmManifestDigest: 'f'.repeat(64) })).slice(0, 2), [400, 'hub_update_offer_too_many_hubs']);
  assert.deepEqual((await call(waveRoute.POST, { envelope: two, confirmManifestDigest: 'f'.repeat(64) }, { as: OPS })).slice(0, 2), [403, 'employee_role_denied']);
  assert.deepEqual((await call(waveOverride.POST, { releaseId: R1, waveId: 'r-a', reason: 'synthetic reason for this check' }, { from: 'http://elsewhere.invalid' })).slice(0, 2), [403, 'hub_update_origin_required']);
  step('pilot cap, CXO-only start and same-origin still enforced');

  // The explicit override widens the release; it never clears the original Hub.
  assert.deepEqual((await call(waveOverride.POST, { releaseId: R1, waveId: 'r-a', reason: 'synthetic reason for this check' })).slice(0, 2), [200, null]);
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-B'], 'r-b', 31, R1)), [201, null]);
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-A'], 'r-a-retry', 32, R1)), [409, 'hub_update_wave_previous_not_confirmed'], 'the second Hub is now unproven too');
  await call(waveAction.POST, { releaseId: R1, waveId: 'r-b', action: 'revoke' }); // never delivered, so it gates nothing
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-A'], 'r-a-retry', 32, R1)), [409, 'hub_update_wave_target_hub_activation_unresolved']);
  step('audited override', 'the second Hub may start; the original Hub stays blocked');
  assert.equal((await lifecycle.recordRestObservation(db, hubs['PI-ROUTE-A'], reading(await later('PI-ROUTE-A', 'r-a')))).proven, 1);
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-A'], 'r-a-retry', 32, R1)), [201, null]);
  step('legitimate retry on the original Hub after valid evidence');

  // A failed first wave of another release.
  const R2 = 'native-v2-222222222222222222222222';
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-C'], 'f-c', 40, R2)), [201, null]);
  assert.equal((await poll('PI-ROUTE-C')).mode, 'activate');
  await report('PI-ROUTE-C', { releaseId: R2, attemptId: 'f-c', phase: 'rolled_back', resultCode: 'ROLLED_BACK' });
  assert.deepEqual(await startWave(envelope(['PI-ROUTE-D'], 'f-d', 41, R2)), [409, 'hub_update_wave_blocked_by_failure']);
  assert.deepEqual(await singleCreate('PI-ROUTE-D', envelope(['PI-ROUTE-D'], 'f-d-single', 41, R2)), [409, 'hub_update_activation_requires_wave']);
  step('after a rolled-back wave, neither route reaches another Hub');

  // Offers the single-offer route made before this change: stageable, stoppable, never activated around the policy.
  const legacy = async (serial, attemptId, sequenceNo, state) => {
    const env = envelope([serial], attemptId, sequenceNo, R2);
    return db.hubUpdateOffer.create({ data: { hubInstallationId: hubs[serial], releaseId: R2, releaseVersion: '2.2.0', attemptId, sequence: sequenceNo, mode: 'ACTIVATE', state,
      envelope: env, manifestDigest: 'a'.repeat(64), artifactSha256: 'e'.repeat(64), expiresAt: new Date(Date.now() + 3600_000), createdByEmployeeId: CXO.id } });
  };
  const old = await legacy('PI-ROUTE-D', 'legacy-d', 41, 'OFFERED');
  assert.equal(await poll('PI-ROUTE-D'), null, 'delivery is withheld');
  const singleStep = (action, id) => call(singleAction.POST, { action }, { params: { offerId: id } }).then((r) => r.slice(0, 2));
  assert.deepEqual(await singleStep('pause', old.id), [200, null]);
  assert.deepEqual(await singleStep('resume', old.id), [409, 'hub_update_activation_requires_wave']);
  assert.deepEqual((await call(waveAction.POST, { releaseId: R2, waveId: 'legacy-d', action: 'resume' })).slice(0, 2), [409, 'hub_update_wave_blocked_by_failure']);
  assert.deepEqual(await singleStep('revoke', old.id), [200, null]);
  step('a pre-existing single offer', 'not delivered, not resumable by either route while the release is unproven; pause and stop still work');
  assert.deepEqual(await singleCreate('PI-ROUTE-B', envelope(['PI-ROUTE-B'], 'stage-only', 50, 'native-v2-333333333333333333333333'), 'STAGE'), [201, null]);
  assert.equal((await poll('PI-ROUTE-B')).activationLeaseMs, null);
  step('the single-offer route still stages, without any activation lease');

  await waves.listHubUpdateRollouts(db);
  console.log('HUB UPDATE RETIREMENT DB CHECK PASSED');
} finally {
  await db?.$disconnect().catch(() => {});
  if (started) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  fs.rmSync(scratch, { recursive: true, force: true });
}
