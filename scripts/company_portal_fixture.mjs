#!/usr/bin/env node
// Disposable, loopback-only Company Portal fixture for manual and browser journeys.
//
//   node scripts/company_portal_fixture.mjs up        start Postgres, migrate, seed, build (if needed), start the server
//   node scripts/company_portal_fixture.mjs reseed    wipe and re-seed synthetic data (server keeps running)
//   node scripts/company_portal_fixture.mjs status    print URLs and synthetic sign-ins
//   node scripts/company_portal_fixture.mjs down      stop the server and remove the container and its volume
//
// Everything here is synthetic. It never reads .env files, never uses Production
// credentials, and refuses any database that is not 127.0.0.1. The Postgres
// container and the next server are owned by this script and removed by `down`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { seedHubInventory } from './hub_inventory_fixture.mjs';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// PORTAL_FIXTURE_ROOT lets the same database and keys serve another checkout (for example the base commit).
const root = process.env.PORTAL_FIXTURE_ROOT ? path.resolve(process.env.PORTAL_FIXTURE_ROOT) : scriptRoot;
const require = createRequire(import.meta.url);
const stateDir = process.env.PORTAL_FIXTURE_DIR || path.join(os.tmpdir(), 'dinodia-portal-fixture-20261121');
const statePath = path.join(stateDir, 'state.json');
const containerName = 'dinodia-portal-fixture-20261121';
const dbPort = Number(process.env.PORTAL_FIXTURE_DB_PORT || 55611);
const appPort = Number(process.env.PORTAL_FIXTURE_APP_PORT || 3612);
const dbPassword = 'fixture-' + crypto.randomBytes(9).toString('hex');
const databaseUrl = () => `postgresql://postgres:${state().dbPassword}@127.0.0.1:${dbPort}/dinodia_portal_fixture?schema=public`;
export const STAFF_PASSWORD = 'Fixture-Portal-2026!';
const sha256 = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

function state() { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return {}; } }
function saveState(next) { fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 }); fs.writeFileSync(statePath, JSON.stringify(next, null, 2), { mode: 0o600 }); }
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], cwd: root, ...options });
  if (result.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (status ${result.status}, signal ${result.signal}, ${result.error?.message ?? 'no spawn error'})`);
}
function keyPair() {
  const pair = crypto.generateKeyPairSync('ed25519');
  return { privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}
function serverEnv(s) {
  const safe = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[name]) safe[name] = process.env[name];
  const policy = 'Disposable test-only customer policy for the Company Portal fixture. Not Production legal copy.';
  return {
    ...safe,
    // Signed-update controls stay off unless a disposable release PUBLIC key is supplied for UI checks.
    ...(process.env.PORTAL_FIXTURE_OTA_PUBLIC_KEY ? { DINODIA_NATIVE_OTA_OFFERS_ENABLED: 'true', DINODIA_OTA_RELEASE_PUBLIC_KEY: process.env.PORTAL_FIXTURE_OTA_PUBLIC_KEY, DINODIA_OTA_ARTIFACT_HOSTS: 'releases.fixture.invalid' } : {}),
    CI: '1', NODE_ENV: 'production', V2_ENVIRONMENT: 'test', NEXT_TELEMETRY_DISABLED: '1', PRISMA_TELEMETRY_DISABLED: '1', CHECKPOINT_DISABLE: '1',
    NODE_OPTIONS: `--import=${JSON.stringify(path.join(root, 'scripts/stage1_loopback_guard.mjs'))}`,
    STAGE1_OUTBOUND_TARGET_LOG: path.join(stateDir, 'outbound.log'),
    // Explicit empties: Next would otherwise read a developer .env.local.
    AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '', AWS_REGION: '', SES_FROM_EMAIL: '', COMPANY_PORTAL_INITIAL_CXO_EMAIL: '', SES_TEST_ENDPOINT: '',
    APNS_TEAM_ID: '', APNS_KEY_ID: '', APNS_AUTH_KEY_P8: '',
    DATABASE_URL: databaseUrl(), DIRECT_URL: databaseUrl(),
    SUPABASE_PROJECT_REF: 'fixture', VERCEL_PROJECT_ID: 'fixture',
    NEXT_PUBLIC_APP_URL: `http://127.0.0.1:${appPort}`, NEXT_PUBLIC_SUPABASE_URL: 'https://fixture.invalid',
    FOUNDATION_MIGRATION_CHECKSUM: 'fixture', FOUNDATION_SOURCE_FINGERPRINT: 'company-portal-fixture',
    JWT_SECRET: s.secrets.jwt, PLATFORM_DATA_ENCRYPTION_KEY: s.secrets.platformKey, CLAIM_REFERENCE_PEPPER: s.secrets.pepper, AUDIT_LOG_HASH_SALT: s.secrets.salt,
    DINODIA_NATIVE_POLICY_VERSION: 'fixture-policy', DINODIA_NATIVE_POLICY_TITLE: 'Fixture policy', DINODIA_NATIVE_POLICY_TEXT: policy, DINODIA_NATIVE_POLICY_CONTENT_SHA256: sha256(policy),
    // Alexa is answered by a stand-in Hub that the journeys start on this port.
    DINODIA_NATIVE_ALEXA_ENABLED: 'true', DINODIA_ALEXA_LOOPBACK_TEST_ORIGIN: 'http://127.0.0.1:3613',
    CRON_SECRET: s.secrets.cron, STAGE1_CONTRACT_SECRET: s.secrets.contract,
    COMPANY_PORTAL_SESSION_PRIVATE_KEY: s.keys.company.privateKey, COMPANY_PORTAL_SESSION_PUBLIC_KEYS: s.keys.company.publicKey,
    DINODIA_APP_SESSION_PRIVATE_KEY: s.keys.app.privateKey, DINODIA_APP_PUBLIC_KEYS: s.keys.app.publicKey,
    OPERATOR_SESSION_PRIVATE_KEY: s.keys.operator.privateKey, MANUFACTURING_ROOT_PUBLIC_KEYS: s.keys.root.publicKey,
    MANUFACTURING_ENROLLMENT_OPERATOR_PUBLIC_KEYS: s.keys.company.publicKey, COMPANY_PORTAL_INITIAL_CXO_BOOTSTRAP_SECRET: s.secrets.bootstrap,
  };
}
async function waitFor(check, label, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error(`${label} did not become ready`);
}

// Same scrypt format as src/lib/passwords.ts (verified by the real sign-in endpoint).
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return ['scrypt', 16384, 8, 1, salt.toString('base64url'), derived.toString('base64url')].join('$');
}

// A real X25519 public key so Platform can seal operator handoffs to the (synthetic) hub.
const HUB_ENCRYPTION_PUBLIC = crypto.generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();

async function seed(s) {
  const { PrismaClient } = require(path.join(root, 'src/generated/prisma'));
  if (new URL(databaseUrl().replace(/^postgresql/, 'http')).hostname !== '127.0.0.1') throw new Error('fixture refuses a non-loopback database');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl() });
  try {
    // Wipe in dependency order via TRUNCATE ... CASCADE on the tables this fixture owns.
    await prisma.$executeRawUnsafe('TRUNCATE TABLE "RoomPlaqueRequestItem","RoomPlaqueRequest","SupportAccessRequest","SupportTicket","HubProvisioningAttempt","CompanyOperationalWorkItem","PermanentDeviceInstallationRequest","EmployeeSession","HubInstallation","HubManufacturingIdentity","Area","HomeMembership","CustomerAccount","Home","CompanyEmployeeAccount","IdempotencyRecord","AuditEvent" CASCADE');
    const mk = (role, name, slug) => prisma.companyEmployeeAccount.create({ data: { displayName: name, email: `${slug}@portal-fixture.test`, emailNormalized: `${slug}@portal-fixture.test`, role, status: 'ACTIVE', passwordHash: hashPassword(STAFF_PASSWORD) } });
    const cxo = await mk('CXO', 'Casey Executive', 'cxo');
    const ops = await mk('SENIOR_OPERATIONS_MANAGER', 'Olivia Operations', 'ops');
    const inst1 = await mk('INSTALLER', 'Ian Installer', 'installer1');
    const inst2 = await mk('INSTALLER', 'Imani Installer', 'installer2');
    const support = await mk('SENIOR_CUSTOMER_SUPPORT', 'Sam Support', 'support');
    const now = Date.now();
    const iso = (ms) => new Date(now + ms);
    let keyN = 0;
    async function hub(serial, home, opts = {}) {
      const mi = await prisma.hubManufacturingIdentity.create({ data: { serialNumber: serial, signingPublicKey: 'fixture-signing', encryptionPublicKey: HUB_ENCRYPTION_PUBLIC, signingKeyFingerprint: sha256(`sign-${serial}-${keyN}`), encryptionKeyFingerprint: sha256(`enc-${serial}-${keyN++}`), status: 'ACTIVE' } });
      return prisma.hubInstallation.create({ data: {
        homeId: home.id, manufacturingIdentityId: mi.id, serialNumberSnapshot: serial, state: 'ACTIVE', lifecycleStatus: 'ACTIVE', baseUrl: opts.baseUrl ?? null,
        ...(opts.recent ? { lastSeenAt: iso(-60_000), lastSuccessfulSyncAt: iso(-90_000), syncAcceptedSequence: 4182n } : { lastSeenAt: iso(-3 * 86_400_000) }),
        ...(opts.secure ? { cloudUrl: `https://${serial.toLowerCase()}.fixture.invalid`, cloudUrlVerifiedAt: iso(-3_600_000), remoteVerificationAt: iso(-3_000_000) } : {}),
        ...(opts.local ? { lanEndpointState: 'CURRENT', lanEndpointReportedAt: iso(-30_000), lanEndpointRevision: 3, lanEndpointIdentityGeneration: mi.identityGeneration } : {}),
      } });
    }
    const panelReport = { homePanels: { receivedAt: iso(-60_000).toISOString(), identityGeneration: 1, panels: [{ panelId: 'panel:00000000-0000-4000-8000-000000000001',
      name: 'Hallway', reportedVersion: '1.0.0', state: 'connected', lastSeenAt: iso(-62_000).toISOString(), carriedVersion: '1.0.1' }] } };
    const addr = (n, street) => ({ addressLine1: `${n} ${street}`, city: 'Fixtureville', postcode: 'FX1 1AA', country: 'GB' });
    const homeA = await prisma.home.create({ data: addr(12, 'Elm Road (synthetic)') });
    const homeB = await prisma.home.create({ data: addr(7, 'Birch Court (synthetic)') });
    const homeC = await prisma.home.create({ data: addr(30, 'Cedar Lane (synthetic)') });
    // A finished Home with an active owner: its plaque orders are not on hold.
    const homeD = await prisma.home.create({ data: { ...addr(44, 'Oak Avenue (synthetic)'), addressStatus: 'VERIFIED', timezone: 'Europe/London' } });
    const owner = async (home, slug, name) => {
      const account = await prisma.customerAccount.create({ data: { displayName: name, username: slug, usernameNormalized: slug, email: `${slug}@portal-fixture.test`, emailNormalized: `${slug}@portal-fixture.test`, passwordHash: hashPassword(STAFF_PASSWORD) } });
      const membership = await prisma.homeMembership.create({ data: { customerAccountId: account.id, homeId: home.id, role: 'OWNER' } });
      return { account, membership };
    };
    const ownerA = await owner(homeA, 'owner-a', 'Alex Owner (synthetic)');
    const ownerB = await owner(homeB, 'owner-b', 'Bea Owner (synthetic)');
    const ownerD = await owner(homeD, 'owner-d', 'Dee Owner (synthetic)');
    const hubA = await hub('FIXT-HUB-A001', homeA, { recent: true, secure: true, baseUrl: 'http://127.0.0.1:4999', local: true });
    const hubB = await hub('FIXT-HUB-B002', homeB, { recent: false });
    await prisma.hubInstallation.update({ where: { id: hubA.id }, data: { capabilitySummary: panelReport } });
    await prisma.home.update({ where: { id: homeA.id }, data: { activeHubInstallationId: hubA.id } });
    await prisma.home.update({ where: { id: homeB.id }, data: { activeHubInstallationId: hubB.id } });
    const work = (ref, kind, assignee, home, hubInst, reason, state = 'ASSIGNED') => prisma.companyOperationalWorkItem.create({ data: { publicReference: ref, kind, assignedEmployeeId: assignee.id, createdByEmployeeId: ops.id, reason, state, homeId: home?.id ?? null, hubInstallationId: hubInst?.id ?? null, certifiedSerialNumber: hubInst?.serialNumberSnapshot ?? null } });
    const w1 = await work('DIN-FIXT-0001', 'INITIAL_HUB_INSTALLATION', inst1, homeA, hubA, 'New install at 12 Elm Road', 'IN_PROGRESS');
    const w2 = await work('DIN-FIXT-0002', 'INITIAL_HUB_INSTALLATION', inst1, homeB, hubB, 'Hub went quiet after install at 7 Birch Court');
    const w3 = await work('DIN-FIXT-0003', 'PERMANENT_DEVICE_INSTALLATION', ops, homeA, hubA, 'Fit lounge lighting circuit', 'IN_PROGRESS');
    // An unassigned-to-hub work item: appears as "Provision this hub".
    await work('DIN-FIXT-0004', 'INITIAL_HUB_INSTALLATION', inst1, null, null, 'Pending provisioning at 30 Cedar Lane');
    // A manufacturing identity with a pairing attempt for the Assign form.
    const miAssign = await prisma.hubManufacturingIdentity.create({ data: { serialNumber: 'FIXT-HUB-NEW003', signingPublicKey: 'fixture-signing', encryptionPublicKey: HUB_ENCRYPTION_PUBLIC, signingKeyFingerprint: sha256('sign-new'), encryptionKeyFingerprint: sha256('enc-new'), status: 'ACTIVE' } });
    await prisma.hubProvisioningAttempt.create({ data: { attemptId: 'fixture-attempt-1', manufacturingIdentityId: miAssign.id, codeHash: sha256('FIXTURE-PAIR-CODE-1'), baseUrlPresentation: 'http://127.0.0.1:9', expiresAt: iso(86_400_000), idempotencyKeyHash: sha256('fixture-attempt-key') } });
    // Support tickets + access requests (requested/approved).
    const t1 = await prisma.supportTicket.create({ data: { publicReference: 'SUP-FIXT-0001', assignedEmployeeId: inst1.id, homeId: homeA.id, customerAccountId: ownerA.account.id, selectedMembershipId: ownerA.membership.id, category: 'DEVICE_OFFLINE', description: 'Lounge light will not reconnect after a power cut.' } });
    const t2 = await prisma.supportTicket.create({ data: { publicReference: 'SUP-FIXT-0002', assignedEmployeeId: inst1.id, homeId: homeB.id, customerAccountId: ownerB.account.id, selectedMembershipId: ownerB.membership.id, category: 'HUB_UNREACHABLE', description: 'Homeowner says the hub light is amber.' } });
    await prisma.supportAccessRequest.create({ data: { ticketId: t1.id, requestedByEmployeeId: inst1.id, homeId: homeA.id, hubInstallationId: hubA.id, requestedScope: 'PROPERTY_SCOPE', canonicalAreaIds: [], targetIds: [], status: 'REQUESTED' } });
    await prisma.supportAccessRequest.create({ data: { ticketId: t2.id, requestedByEmployeeId: inst1.id, homeId: homeB.id, hubInstallationId: hubB.id, requestedScope: 'PROPERTY_SCOPE', canonicalAreaIds: [], targetIds: [], status: 'DENIED', deniedAt: iso(-3_600_000), denialReason: 'Customer declined' } });
    // Permanent installation requests.
    await prisma.area.create({ data: { homeId: homeA.id, osAreaId: 'fixture-lounge', originalName: 'Lounge' } });
    const areaA2 = await prisma.area.create({ data: { homeId: homeA.id, osAreaId: 'fixture-kitchen', originalName: 'Kitchen' } });
    const areaB = await prisma.area.create({ data: { homeId: homeB.id, osAreaId: 'fixture-hall', originalName: 'Hall' } });
    const req = (ref, home, area, category, status, notes) => prisma.permanentDeviceInstallationRequest.create({ data: { customerReference: ref, homeId: home.id, requestedAreaId: area?.id ?? null, category, status, customerNotes: notes, operationsEmailKey: sha256(ref) } });
    
    // Room plaque orders. The address is encrypted with the same key the server uses.
    const platformKey = Buffer.from(s.secrets.platformKey, 'base64');
    const envelope = (value) => { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', platformKey, iv); const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]); return { version: '1', algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ciphertext: ct.toString('base64') }; };
    // Same shape the Platform fingerprints: six trimmed address parts.
    const plaqueAddress = (home) => JSON.stringify([home.addressLine1, home.addressLine2, home.city, home.region, home.postcode, home.country].map((part) => part?.trim() || ''));
    const plaque = async (ref, home, areas, status, notes, who) => {
      const created = await prisma.roomPlaqueRequest.create({ data: { publicReference: ref, homeId: home.id, requesterRole: 'OWNER', ...(who ? { requesterAccountId: who.account.id, requesterMembershipId: who.membership.id } : {}), authorityGeneration: 1, addressFingerprint: sha256(plaqueAddress(home)), encryptedAddress: envelope(plaqueAddress(home)), status, notes } });
      for (const area of areas) await prisma.roomPlaqueRequestItem.create({ data: { requestId: created.id, areaId: area.id, kind: 'FIRST_ISSUE', roomLabelSnapshot: area.originalName } });
      return created;
    };
    const areaD1 = await prisma.area.create({ data: { homeId: homeD.id, osAreaId: 'fixture-study', originalName: 'Study' } });
    const areaD2 = await prisma.area.create({ data: { homeId: homeD.id, osAreaId: 'fixture-garage', originalName: 'Garage' } });
    const hubD = await hub('FIXT-HUB-D004', homeD, { recent: true, secure: true });
    await prisma.home.update({ where: { id: homeD.id }, data: { activeHubInstallationId: hubD.id, lifecycle: 'ACTIVE', installationStatus: 'COMPLETE' } });
    await req('REQ-FIXT-0001', homeD, areaD1, 'LIGHTING', 'SUBMITTED', 'Please fit two dimmable ceiling lights.');
    await req('REQ-FIXT-0002', homeD, null, 'SECURITY', 'SUBMITTED', 'Whole-house door sensors.');
    await plaque('PLQ-FIXT-0001', homeD, [areaD1, areaD2], 'REQUESTED', 'Brushed steel if possible (synthetic).', ownerD);
    await plaque('PLQ-FIXT-0002', homeB, [areaB], 'IN_PRODUCTION', 'Synthetic order in production (Home is not finished, so it is on hold).');
    await plaque('PLQ-FIXT-0003', homeA, [areaA2], 'REQUESTED', 'Synthetic order that is on hold.');
    const sessionless = { cxo, ops, inst1, inst2, support };
    const ids = Object.fromEntries(Object.entries(sessionless).map(([k, v]) => [k, v.id]));
    const inventory = await seedHubInventory({ prisma, encryptionPublicKey: HUB_ENCRYPTION_PUBLIC });
    return { inventory, employees: ids, homes: { A: homeA.id, B: homeB.id, C: homeC.id, D: homeD.id }, hubs: { A: hubA.id, B: hubB.id }, work: { w1: w1.id, w2: w2.id, w3: w3.id }, pairingCode: 'FIXTURE-PAIR-CODE-1' };
  } finally { await prisma.$disconnect(); }
}

function startServer(s) {
  const out = fs.openSync(path.join(stateDir, 'server.log'), 'a');
  const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(appPort)], { cwd: root, env: serverEnv(s), stdio: ['ignore', out, out], detached: true });
  child.unref();
  return child.pid;
}
async function health() { try { const r = await fetch(`http://127.0.0.1:${appPort}/api/health`); return r.status < 500; } catch { return false; } }

const action = process.argv[2] || 'status';
if (action === 'up') {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const s = state();
  const fresh = {
    dbPassword: s.dbPassword || dbPassword,
    secrets: s.secrets || { jwt: crypto.randomBytes(32).toString('base64url'), platformKey: crypto.randomBytes(32).toString('base64'), pepper: crypto.randomBytes(32).toString('base64url'), salt: crypto.randomBytes(32).toString('base64url'), cron: crypto.randomBytes(32).toString('base64url'), contract: crypto.randomBytes(32).toString('base64url'), bootstrap: crypto.randomBytes(32).toString('base64url') },
    keys: s.keys || { company: keyPair(), app: keyPair(), operator: keyPair(), root: keyPair() },
  };
  saveState(fresh);
  const existing = spawnSync('docker', ['ps', '-aq', '-f', `name=^${containerName}$`], { encoding: 'utf8' }).stdout.trim();
  if (!existing) run('docker', ['run', '-d', '--name', containerName, '-e', `POSTGRES_PASSWORD=${fresh.dbPassword}`, '-e', 'POSTGRES_DB=dinodia_portal_fixture', '-p', `127.0.0.1:${dbPort}:5432`, 'postgres:16-alpine']);
  else spawnSync('docker', ['start', containerName], { stdio: 'ignore' });
  await waitFor(() => spawnSync('docker', ['exec', containerName, 'pg_isready', '-U', 'postgres', '-d', 'dinodia_portal_fixture'], { stdio: 'ignore' }).status === 0, 'PostgreSQL');
  run('npx', ['prisma', 'migrate', 'deploy'], { env: serverEnv(fresh) });
  if (!fs.existsSync(path.join(root, '.next', 'BUILD_ID')) || process.env.PORTAL_FIXTURE_REBUILD === '1') run('npm', ['run', 'build'], { env: serverEnv(fresh) });
  const seeded = await seed(fresh);
  const pid = (await health()) ? fresh.pid : startServer(fresh);
  await waitFor(health, 'Platform server');
  saveState({ ...fresh, pid, seeded, appPort, dbPort });
  console.log(`Portal fixture ready: http://127.0.0.1:${appPort}/company/login`);
} else if (action === 'restart') {
  // Rebuild the current source, restart only the server this script started, and re-seed.
  const s = state();
  if (s.pid) { try { process.kill(-s.pid, 'SIGTERM'); } catch { try { process.kill(s.pid, 'SIGTERM'); } catch { /* already stopped */ } } }
  await waitFor(async () => !(await health()), 'old server to stop', 20);
  run('npm', ['run', 'build'], { env: serverEnv(s) });
  const seeded = await seed(s);
  const pid = startServer(s);
  await waitFor(health, 'Platform server');
  saveState({ ...s, pid, seeded });
  console.log('Fixture restarted on the current build.');
} else if (action === 'serve-other') {
  // Build and serve PORTAL_FIXTURE_ROOT (e.g. the base commit) on PORTAL_FIXTURE_APP_PORT against the same database. Not tracked in state.pid.
  const s = state();
  if (!process.env.PORTAL_FIXTURE_ROOT) throw new Error('PORTAL_FIXTURE_ROOT is required');
  if (appPort === 3612) throw new Error('use a different PORTAL_FIXTURE_APP_PORT');
  if (!fs.existsSync(path.join(root, '.next', 'BUILD_ID'))) run('npm', ['run', 'build'], { env: serverEnv(s) });
  const pid = startServer(s);
  await waitFor(health, 'other server');
  fs.writeFileSync(path.join(stateDir, `other-${appPort}.pid`), String(pid));
  console.log(`Other checkout serving on http://127.0.0.1:${appPort} (pid ${pid})`);
} else if (action === 'stop-other') {
  const file = path.join(stateDir, `other-${appPort}.pid`);
  if (fs.existsSync(file)) { const pid = Number(fs.readFileSync(file, 'utf8')); try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* stopped */ } } fs.unlinkSync(file); }
  console.log('Other server stopped.');
} else if (action === 'reseed') {
  const s = state();
  const seeded = await seed(s);
  saveState({ ...s, seeded });
  console.log('Re-seeded synthetic data.');
} else if (action === 'status') {
  const s = state();
  console.log(JSON.stringify({ url: `http://127.0.0.1:${appPort}/company/login`, pid: s.pid ?? null, serverHealthy: await health(), accounts: ['cxo', 'ops', 'installer1', 'installer2', 'support'].map((n) => `${n}@portal-fixture.test`), password: STAFF_PASSWORD, pairingCode: s.seeded?.pairingCode ?? null }, null, 2));
} else if (action === 'down') {
  const s = state();
  if (s.pid) { try { process.kill(-s.pid, 'SIGTERM'); } catch { try { process.kill(s.pid, 'SIGTERM'); } catch { /* already stopped */ } } }
  spawnSync('docker', ['rm', '-f', '-v', containerName], { stdio: 'ignore' });
  fs.rmSync(stateDir, { recursive: true, force: true });
  console.log('Fixture stopped and removed.');
} else throw new Error(`unknown action ${action}`);
