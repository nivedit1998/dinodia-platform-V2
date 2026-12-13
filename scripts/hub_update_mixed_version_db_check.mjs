// Can ANOTHER Platform build safely run on the database once this one has written terminal offers?
// Disposable loopback-only Postgres, synthetic data. The current code writes the offers; the other build's
// own code and generated client then read and act on them; the current code then checks what survived.
//   usage (repository root, Docker running): node scripts/hub_update_mixed_version_db_check.mjs <git ref>
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = process.cwd();
const require = createRequire(path.join(root, 'package.json'));
const ts = require('typescript');
const ref = process.argv[2];
assert.ok(/^[0-9a-f]{7,40}$/.test(ref || ''), 'give the other build as a commit id');
const name = `dinodia-ota-mixed-${process.pid}`;
const password = randomBytes(24).toString('hex');
const env = Object.fromEntries(['PATH', 'TMPDIR', 'HOME', 'LANG'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const scratch = fs.mkdtempSync(path.join(root, '.ota-db-check-'));
const failures = [];
let started = false; let now; let other;

class AuthError extends Error { constructor(status, code) { super(code); this.status = status; this.code = code; } }
function loader(base) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file);
    const loaded = { exports: {} };
    cache.set(file, loaded.exports);
    new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(path.join(base, file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText)((id) => {
      if (id === '@/lib/stage1Auth' || id === './stage1Auth') return { Stage1AuthError: AuthError };
      if (id.startsWith('@/') || id.startsWith('./') || id.startsWith('../')) {
        const target = id.startsWith('@/') ? path.join('src', id.slice(2)) : path.join(path.dirname(file), id);
        const found = [`${target}.ts`, `${target}.mjs`, target].find((candidate) => fs.existsSync(path.join(base, candidate)) && fs.statSync(path.join(base, candidate)).isFile());
        if (!found) throw new Error(`cannot resolve ${id} from ${file}`);
        return found.endsWith('.ts') ? load(found) : require(path.join(base, found));
      }
      return require(id);
    }, loaded, loaded.exports);
    cache.set(file, loaded.exports);
    return loaded.exports;
  };
  return load;
}
const psql = (sql) => execFileSync('docker', ['exec', '-i', name, 'psql', '-U', 'postgres', '-d', 'dinodia_ota', '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql], { encoding: 'utf8' }).trim();
async function check(label, run) {
  try { await run(); console.log(`✔ ${label}`); } catch (error) { failures.push(label); console.log(`✘ ${label} — ${String(error.message).split('\n')[0]}`); }
}

try {
  execFileSync('docker', ['run', '-d', '--name', name, '--memory=256m', '--cpus=1', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=dinodia_ota', '-p', '127.0.0.1::5432', 'postgres:16-alpine'],
    { env: { ...env, POSTGRES_PASSWORD: password }, stdio: 'pipe' });
  started = true;
  for (let i = 0; i < 80; i++) { if (spawnSync('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'dinodia_ota'], { stdio: 'ignore' }).status === 0) break; await new Promise((r) => setTimeout(r, 250)); }
  const address = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' }).trim().split('\n')[0];
  assert.match(address, /^127\.0\.0\.1:\d+$/, 'loopback only');
  const url = `postgresql://postgres:${password}@${address}/dinodia_ota`;
  const deploy = spawnSync('npx', ['--no-install', 'prisma', 'migrate', 'deploy'], { cwd: root, env: { ...env, DATABASE_URL: url, DIRECT_URL: url }, encoding: 'utf8' });
  assert.equal(deploy.status, 0, String(deploy.stderr).replaceAll(password, '[redacted]'));
  console.log('✔ clean migration of an empty database');

  // The other build's source and its own generated client (its schema knows nothing of the new columns).
  const theirs = path.join(scratch, 'other');
  fs.mkdirSync(theirs);
  execFileSync('tar', ['-x', '-C', theirs], { input: execFileSync('git', ['archive', ref, 'src', 'prisma'], { cwd: root, maxBuffer: 256 * 1024 * 1024 }) });
  const generated = spawnSync(path.join(root, 'node_modules/.bin/prisma'), ['generate', '--schema', 'prisma/schema.prisma'], { cwd: theirs, env: { ...env, NODE_PATH: path.join(root, 'node_modules') }, encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);

  const mine = loader(root); const their = loader(theirs);
  const offers = mine('src/lib/hubUpdateOffers.ts'); const waves = mine('src/lib/hubUpdateWaves.ts'); const lifecycle = mine('src/lib/hubUpdateLifecycle.ts');
  const oldOffers = their('src/lib/hubUpdateOffers.ts'); const oldWaves = their('src/lib/hubUpdateWaves.ts'); const oldIngestion = their('src/lib/hubSyncIngestion.ts');
  const { PrismaClient } = require(path.join(root, 'src/generated/prisma'));
  now = new PrismaClient({ datasourceUrl: url });
  const OldClient = require(path.join(theirs, 'src/generated/prisma')).PrismaClient;
  other = new OldClient({ datasourceUrl: url });

  const keys = generateKeyPairSync('ed25519');
  Object.assign(process.env, { DINODIA_NATIVE_OTA_OFFERS_ENABLED: 'true', DINODIA_OTA_ARTIFACT_HOSTS: 'hub-releases.example.invalid', DINODIA_OTA_MAX_TARGET_HUBS: '3',
    DINODIA_OTA_RELEASE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }) });
  const CXO = { id: randomUUID(), role: 'CXO' }; const OPS = { id: randomUUID(), role: 'SENIOR_OPERATIONS_MANAGER' };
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
    Object.assign(values, overrides);
    return psql(`SET session_replication_role = replica; INSERT INTO public."${table}" (${Object.keys(values).map((c) => `"${c}"`).join(',')}) VALUES (${Object.values(values).join(',')}) RETURNING id`).split('\n').find((l) => /^[0-9a-f-]{36}$/.test(l));
  };
  const serials = ['PI-DONE', 'PI-EXPIRED', 'PI-PAUSED', 'PI-STOPPED', 'PI-ADMITTED'];
  const hubs = Object.fromEntries(serials.map((serial) => [serial, fill('HubInstallation', { homeId: `'${fill('Home', {})}'`, manufacturingIdentityId: `'${fill('HubManufacturingIdentity', { serialNumber: `'${serial}'` })}'`,
    serialNumberSnapshot: `'${serial}'`, state: `'ACTIVE'`, lifecycleStatus: `'ACTIVE'`, updaterTrustState: `'READY'`, activeReleaseVersion: `'2.0.3'` })]));
  const iso = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  // One release per Hub and sequence, so the expansion gate of one scenario is not under test in another.
  const releaseOf = (serial, sequence) => `native-v2-${String(serials.indexOf(serial) * 100 + sequence).padStart(24, '0')}`;
  const envelope = (serial, attemptId, sequence) => {
    const sha = 'e'.repeat(64); const at = Date.now();
    const payload = { version: 2, releaseId: releaseOf(serial, sequence), releaseVersion: '2.2.0', channel: 'stable', targetArch: 'aarch64', minimumApiVersion: 2, apiVersion: 2,
      minimumStoreSchemaVersion: 10, storeSchemaVersion: 10, artifactUrl: `https://hub-releases.example.invalid/blobs/${sha}.tar.gz`, artifactSha256: sha, artifactSize: 9_000_000,
      signingKeyId: 'DINODIA-RELEASE-1', releasedAt: iso(at - 60_000), expiresAt: iso(at + 3600_000), rollbackPolicy: 'restore-previous-release-keep-store', attemptId, sequence,
      sourceCommit: 'c'.repeat(40), targetHubSerials: [serial], minimumPredecessorVersion: '2.0.3', maximumPredecessorVersion: '2.1.0', storeWriteCompatibility: 'backward-compatible-writes',
      activation: { notBefore: iso(at - 60_000), jitterSeconds: 0, window: null } };
    return { payload, signature: sign(null, Buffer.from(offers.canonicalJson(payload)), keys.privateKey).toString('base64url') };
  };
  const tx = (db, fn) => db.$transaction(fn, { isolationLevel: 'Serializable' });
  const start = async (serial, attemptId, sequence) => {
    const env_ = envelope(serial, attemptId, sequence);
    const preview = await waves.previewHubUpdateWave(now, env_);
    await tx(now, (t) => waves.startHubUpdateWave(t, CXO, env_, preview.summary.manifestDigest));
    return now.hubUpdateOffer.findFirstOrThrow({ where: { attemptId } });
  };
  const act = (attemptId, action) => now.hubUpdateOffer.findFirstOrThrow({ where: { attemptId } }).then((row) => tx(now, (t) => waves.transitionHubUpdateWave(t, OPS, row.releaseId, attemptId, action)));

  // ---- terminal and unresolved offers, written by THIS build -----------------------------------------
  await start('PI-DONE', 'done', 5);
  await offers.selectOfferForHub(now, { id: hubs['PI-DONE'] });
  await now.hubInstallation.update({ where: { id: hubs['PI-DONE'] }, data: { updatePhase: 'active', updateReleaseId: releaseOf('PI-DONE', 5), updateAttemptId: 'done', activeReleaseVersion: '2.2.0',
    updateStatusAt: new Date(Date.now() - 60_000), lastSuccessfulSyncAt: new Date() }, select: { id: true } });
  await start('PI-EXPIRED', 'expired', 5);
  await now.hubUpdateOffer.updateMany({ where: { attemptId: 'expired' }, data: { expiresAt: new Date(Date.now() - 1000) } });
  await start('PI-PAUSED', 'paused', 5); await act('paused', 'pause');
  await start('PI-STOPPED', 'stopped', 5); await act('stopped', 'revoke');
  await start('PI-ADMITTED', 'admitted', 5);
  await offers.selectOfferForHub(now, { id: hubs['PI-ADMITTED'] });
  await act('admitted', 'revoke');
  await tx(now, (t) => lifecycle.reconcileHubUpdateOffers(t, {}));
  const history = () => psql(`SELECT "attemptId","state","sequence","manifestDigest",COALESCE("outcome",''),COALESCE("authorizedAt"::text,''),COALESCE("restProof",'') FROM public."HubUpdateOffer" ORDER BY "attemptId"`);
  const before = history();
  assert.deepEqual(before.split('\n').map((line) => line.split('|').slice(0, 2).join(':')), ['admitted:REVOKED', 'done:COMPLETED', 'expired:EXPIRED', 'paused:PAUSED', 'stopped:REVOKED']);
  console.log('✔ this build wrote COMPLETED, EXPIRED, PAUSED, REVOKED and an unresolved admitted offer');

  // ---- the OTHER build on the same database ----------------------------------------------------------
  const row = (attemptId) => other.hubUpdateOffer.findFirstOrThrow({ where: { attemptId }, include: { hubInstallation: true } });
  await check('staff can list rollouts', async () => { const list = await oldWaves.listHubUpdateRollouts(other); assert.equal(list.length >= 1, true); });
  await check('a completed offer still reads as confirmed after the Hub moves on', async () => {
    await now.hubInstallation.update({ where: { id: hubs['PI-DONE'] }, data: { updatePhase: 'idle', updateReleaseId: null, updateAttemptId: null }, select: { id: true } });
    const done = await row('done');
    assert.equal(oldOffers.classifyProgress(done, done.hubInstallation), 'CLOUD_CONFIRMED');
  });
  await check('an expired offer reads as expired', async () => { const gone = await row('expired'); assert.equal(oldOffers.classifyProgress(gone, gone.hubInstallation), 'EXPIRED'); });
  for (const attemptId of ['done', 'expired']) {
    await check(`stopping the ${attemptId} offer does not rewrite it`, async () => {
      const target = await row(attemptId);
      await tx(other, (t) => oldOffers.transitionHubUpdateOffer(t, OPS, target.id, 'revoke')).catch(() => {});
      await tx(other, (t) => oldWaves.transitionHubUpdateWave(t, OPS, target.releaseId, attemptId, 'revoke')).catch(() => {});
      assert.equal(history(), before);
    });
    psql(`UPDATE public."HubUpdateOffer" SET "state"='${attemptId === 'done' ? 'COMPLETED' : 'EXPIRED'}' WHERE "attemptId"='${attemptId}'`);
  }
  await check('Hub polling gives no lease for a terminal or unresolved offer', async () => {
    for (const serial of ['PI-DONE', 'PI-EXPIRED', 'PI-STOPPED', 'PI-ADMITTED', 'PI-PAUSED']) assert.equal(await oldOffers.selectOfferForHub(other, { id: hubs[serial] }), null, serial);
  });
  await check('Hub sync ingestion records status without touching offers', async () => {
    await tx(other, (t) => oldIngestion.applyHubSyncEvent(t, { event: { type: 'update.status', payload: { revision: 7, trustState: 'ready', phase: 'idle', releaseId: null, attemptId: null, activeReleaseVersion: '2.0.3', resultCode: null, busy: false, updatedAt: new Date().toISOString() } },
      homeId: 'unused', hubInstallationId: hubs['PI-ADMITTED'], streamId: 'stream', identityGeneration: 1, now: new Date(), suppressedEventIds: new Set() }));
    assert.equal(history(), before);
  });
  await check('it cannot start a new offer for a Hub with an unresolved attempt', async () => {
    const next = envelope('PI-ADMITTED', 'racing', 9);
    await assert.rejects(async () => {
      const preview = await oldWaves.previewHubUpdateWave(other, next);
      await tx(other, (t) => oldWaves.startHubUpdateWave(t, CXO, next, preview.summary.manifestDigest));
    });
  });
  await now.hubUpdateOffer.deleteMany({ where: { attemptId: 'racing' } });
  await check('it cannot reuse or go below the sequence floor', async () => {
    const lower = envelope('PI-DONE', 'lower', 4);
    await assert.rejects(async () => {
      const preview = await oldWaves.previewHubUpdateWave(other, lower);
      await tx(other, (t) => oldWaves.startHubUpdateWave(t, CXO, lower, preview.summary.manifestDigest));
    });
  });
  await check('an open (paused) offer can still be stopped', async () => {
    const paused = await row('paused');
    await tx(other, (t) => oldWaves.transitionHubUpdateWave(t, OPS, paused.releaseId, 'paused', 'revoke'));
    assert.equal((await row('paused')).state, 'REVOKED');
  });
  psql(`UPDATE public."HubUpdateOffer" SET "state"='PAUSED' WHERE "attemptId"='paused'`);

  // ---- roll forward again -----------------------------------------------------------------------------
  await check('after rolling forward, history, terminal states and the block on the admitted Hub are intact', async () => {
    await tx(now, (t) => lifecycle.reconcileHubUpdateOffers(t, {}));
    assert.equal(history(), before);
    assert.equal((await waves.previewHubUpdateWave(now, envelope('PI-ADMITTED', 'later', 9))).targets[0].reason, 'hub_activation_unresolved');
  });
  console.log(failures.length ? `\n${ref} is NOT a safe rollback target: ${failures.length} check(s) failed` : `\nHUB UPDATE MIXED VERSION CHECK PASSED for ${ref}`);
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await now?.$disconnect().catch(() => {});
  await other?.$disconnect().catch(() => {});
  if (started) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  fs.rmSync(scratch, { recursive: true, force: true });
}
