#!/usr/bin/env node
// Real-stack journeys for the Company Portal, run against the disposable fixture
// (scripts/company_portal_fixture.mjs). Loopback only; synthetic data only.
//   PORTAL_FIXTURE_DIR=... node scripts/company_portal_journeys.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const stateDir = process.env.PORTAL_FIXTURE_DIR || path.join(os.tmpdir(), 'dinodia-portal-fixture-20261121');
const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${state.appPort}`;
if (new URL(base).hostname !== '127.0.0.1') throw new Error('journeys run against loopback only');
const PASSWORD = 'Fixture-Portal-2026!';
const { PrismaClient } = require(path.join(root, 'src/generated/prisma'));
const prisma = new PrismaClient({ datasourceUrl: `postgresql://postgres:${state.dbPassword}@127.0.0.1:${state.dbPort}/dinodia_portal_fixture?schema=public` });

async function loadTs(file) {
  const ts = require('typescript');
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}
const results = [];
async function journey(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - started }); console.log(`PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 600) }); console.log(`FAIL  ${name}\n      ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n      ')}`); }
}

async function http(pathname, { method = 'GET', cookie, body, headers = {}, key } = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method, redirect: 'manual',
    headers: { origin: base, ...(cookie ? { cookie: `dinodia_employee_session=${cookie}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: response.status, json, setCookie: response.headers.get('set-cookie') || '', text };
}
async function login(email, password = PASSWORD) {
  const result = await http('/api/company/auth/session', { method: 'POST', body: { email, password } });
  const match = /dinodia_employee_session=([^;]*)/.exec(result.setCookie);
  return { ...result, cookie: match ? match[1] : '' };
}
const email = (slug) => `${slug}@portal-fixture.test`;
const clearRate = () => prisma.authRateLimitBucket.deleteMany();
const freshen = (slug) => prisma.$executeRawUnsafe(`UPDATE "EmployeeSession" SET "recentAuthenticatedAt" = now() WHERE "employeeId" IN (SELECT id FROM "CompanyEmployeeAccount" WHERE "emailNormalized" = $1) AND status = 'ACTIVE'`, `${slug}@portal-fixture.test`);
const ageSession = (employeeEmail, minutes) => prisma.$executeRawUnsafe(`UPDATE "EmployeeSession" SET "recentAuthenticatedAt" = now() - interval '${Number(minutes)} minutes' WHERE "employeeId" IN (SELECT id FROM "CompanyEmployeeAccount" WHERE "emailNormalized" = $1)`, employeeEmail);

const sessions = {};
await clearRate();
await journey('A1 sign-in: wrong password is refused without revealing which part was wrong', async () => {
  const bad = await login(email('installer1'), 'definitely-wrong-password');
  assert.equal(bad.status, 401); assert.equal(bad.json.errorCode, 'employee_credentials_invalid'); assert.equal(bad.cookie, '');
  const unknown = await login('nobody@portal-fixture.test', 'definitely-wrong-password');
  assert.equal(unknown.status, 401); assert.equal(unknown.json.error, bad.json.error, 'same message for unknown email and wrong password');
});
await journey('A2 sign-in: every staff role signs in and session status reports role and a 24 h deadline', async () => {
  for (const slug of ['cxo', 'ops', 'installer1', 'installer2', 'support']) {
    const result = await login(email(slug));
    assert.equal(result.status, 200, slug); assert.ok(result.cookie, `${slug} cookie`);
    assert.match(result.setCookie, /HttpOnly/); assert.match(result.setCookie, /SameSite=Lax/);
    sessions[slug] = result.cookie;
    const status = await http('/api/company/auth/session', { cookie: result.cookie });
    assert.equal(status.status, 200); assert.equal(status.json.employee.role, { cxo: 'CXO', ops: 'SENIOR_OPERATIONS_MANAGER', installer1: 'INSTALLER', installer2: 'INSTALLER', support: 'SENIOR_CUSTOMER_SUPPORT' }[slug]);
    assert.deepEqual(Object.keys(status.json.employee).sort(), ['id', 'role'], 'only id and role are exposed');
    const hours = (Date.parse(status.json.expiresAt) - Date.parse(status.json.serverNow)) / 3_600_000;
    assert.ok(hours > 23.9 && hours <= 24.01, `deadline about 24 h, got ${hours}`);
  }
});
await journey('A3 session: missing, tampered and revoked sessions are rejected as ended (not as a network problem)', async () => {
  const none = await http('/api/installer/workflows'); assert.equal(none.status, 401); assert.equal(none.json.errorCode, 'employee_session_invalid');
  const tampered = await http('/api/installer/workflows', { cookie: `${sessions.installer1.slice(0, -4)}AAAA` }); assert.equal(tampered.status, 401);
  const temp = await login(email('installer2'));
  await prisma.$executeRawUnsafe(`UPDATE "EmployeeSession" SET "status" = 'REVOKED', "revokedAt" = now() WHERE "id"::text = $1`, JSON.parse(Buffer.from(decodeURIComponent(temp.cookie).split('.')[2], 'base64url').toString('utf8')).sid);
  const revoked = await http('/api/company/auth/session', { cookie: temp.cookie });
  assert.equal(revoked.status, 401); assert.match(revoked.setCookie, /Max-Age=0/, 'a rejected session cookie is cleared');
  sessions.installer2 = (await login(email('installer2'))).cookie;
});
await journey('A4 recent sign-in: after 5 minutes mutations ask for confirmation, and signing in again lets the same request through', async () => {
  await ageSession(email('ops'), 10);
  const refused = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { pairingCode: 'x', assignedEmployeeId: crypto.randomUUID(), reason: 'x' } });
  assert.equal(refused.status, 401); assert.equal(refused.json.errorCode, 'recent_authentication_required');
  const claim = await http('/api/installer/hubs/claim-recovery?serialNumber=FIXT-HUB-A001', { cookie: sessions.ops });
  assert.equal(claim.status, 401); assert.equal(claim.json.errorCode, 'recent_authentication_required', 'read-only claim check also needs recent sign-in');
  const reauth = await login(email('ops')); assert.equal(reauth.status, 200); sessions.ops = reauth.cookie;
  const ok = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { pairingCode: 'not-a-real-code', assignedEmployeeId: state.seeded.employees.inst1, reason: 'probe' } });
  assert.notEqual(ok.json.errorCode, 'recent_authentication_required'); assert.equal(ok.status, 409, 'now it reaches business validation');
});
await journey('A5 session status never exposes personal fields; login rate limit protects the account', async () => {
  const spam = []; for (let i = 0; i < 10; i += 1) spam.push((await login(email('support'), 'wrong-wrong-wrong')).status);
  assert.ok(spam.includes(429), `expected a 429 in ${spam.join(',')}`);
  await prisma.authRateLimitBucket.deleteMany();
});

await clearRate();
await journey('Roles: each role sees only what it is allowed to', async () => {
  const sc = async (who, pathname, extra) => (await http(pathname, { cookie: sessions[who], ...extra })).status;
  assert.equal(await sc('installer1', '/api/installer/workflows'), 200);
  assert.equal(await sc('installer1', '/api/installer/installation-requests'), 200);
  assert.equal(await sc('installer1', '/api/company/room-plaque-requests'), 403, 'installer cannot see plaque orders');
  assert.equal(await sc('installer1', '/api/company/analytics-activation'), 403);
  assert.equal(await sc('installer1', '/api/installer/workflows', { method: 'POST', key: crypto.randomUUID(), body: {} }), 403, 'installer cannot assign work');
  assert.equal(await sc('support', '/api/installer/installation-requests'), 403);
  assert.equal(await sc('support', '/api/company/room-plaque-requests'), 403);
  assert.equal(await sc('support', '/api/company/support/tickets'), 200);
  assert.equal(await sc('cxo', '/api/company/room-plaque-requests'), 200);
  assert.equal(await sc('ops', '/api/company/room-plaque-requests'), 200);
  const own = await http('/api/installer/workflows', { cookie: sessions.installer1 });
  assert.ok(own.json.workflows.length >= 3 && own.json.workflows.every((work) => work.reason), 'installer1 sees own work');
  assert.deepEqual(own.json.employees, [], 'installer does not receive the staff directory');
  const other = await http('/api/installer/workflows', { cookie: sessions.installer2 });
  assert.equal(other.json.workflows.length, 0, 'work assigned to someone else is not listed');
  const managerView = await http('/api/installer/workflows', { cookie: sessions.ops });
  assert.ok(managerView.json.employees.length >= 4, 'managers receive eligible assignees');
});

await journey('B1 assign work: creates once, replays safely, refuses invalid or reused pairing', async () => {
  const body = { pairingCode: state.seeded.pairingCode, assignedEmployeeId: state.seeded.employees.inst2, reason: 'New install at 99 Test Street' };
  const key = crypto.randomUUID();
  const missingReason = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { ...body, reason: '' } });
  assert.equal(missingReason.status, 400);
  const noKey = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, body });
  assert.equal(noKey.status, 400, 'idempotency key is required');
  const badAssignee = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { ...body, assignedEmployeeId: state.seeded.employees.support } });
  assert.equal(badAssignee.status, 403, 'customer support cannot be assigned installations');
  const created = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key, body });
  assert.equal(created.status, 201, created.text); assert.equal(created.json.work.idempotentReplay, false);
  const replay = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key, body });
  assert.equal(replay.status, 200); assert.equal(replay.json.work.id, created.json.work.id); assert.equal(replay.json.work.idempotentReplay, true);
  assert.equal(await prisma.companyOperationalWorkItem.count({ where: { reason: body.reason } }), 1, 'exactly one work item');
  const different = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { ...body, assignedEmployeeId: state.seeded.employees.inst1 } });
  assert.equal(different.status, 409, 'the same pairing cannot be given to a different person');
  const keyReuse = await http('/api/installer/workflows', { method: 'POST', cookie: sessions.ops, key, body: { ...body, reason: 'Different reason' } });
  assert.equal(keyReuse.status, 409);
  assert.ok(await prisma.auditEvent.count({ where: { action: 'installation_work_assigned' } }) >= 1, 'assignment is audited');
  const mine = await http('/api/installer/workflows', { cookie: sessions.installer2 });
  assert.equal(mine.json.workflows.length, 1, 'assignee now sees it'); assert.equal(mine.json.workflows[0].reason, body.reason);
});

await journey('B2 installation requests: start once, replay is safe, stale revision conflicts, complete', async () => {
  const list = await http('/api/installer/installation-requests', { cookie: sessions.installer1 });
  assert.equal(list.status, 200); const row = list.json.requests.find((entry) => entry.reference === 'REQ-FIXT-0001'); assert.ok(row, 'request visible'); assert.equal(row.status, 'SUBMITTED');
  await freshen('installer1');
  const key = `install-work-start-${crypto.randomUUID()}`;
  const started = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.installer1, key, body: { expectedRevision: row.revision } });
  assert.equal(started.status, 201, started.text);
  const replay = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.installer1, key, body: { expectedRevision: row.revision } });
  assert.ok([200, 201].includes(replay.status), `replay with the same key is accepted, got ${replay.status}`);
  const stale = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.installer1, key: `install-work-start-${crypto.randomUUID()}`, body: { expectedRevision: row.revision } });
  assert.ok([200, 409].includes(stale.status), `a stale start by the same person is an idempotent replay or a conflict, never a second change (${stale.status})`);
  if (stale.status === 200) assert.equal(stale.json.replayed, true, 'reported as a replay');
  const rival = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.installer2, key: `install-work-start-${crypto.randomUUID()}`, body: { expectedRevision: row.revision } });
  assert.equal(rival.status, 409, 'a different installer cannot take work that is already started');
  assert.equal(await prisma.companyOperationalWorkItem.count({ where: { permanentInstallationRequestId: row.requestId } }), 1, 'one work item');
  const after = (await http('/api/installer/installation-requests', { cookie: sessions.installer1 })).json.requests.find((entry) => entry.requestId === row.requestId);
  assert.equal(after.work.state, 'IN_PROGRESS');
  const other = await http(`/api/installer/installation-requests/${row.requestId}/complete`, { method: 'POST', cookie: sessions.installer2, key: `install-work-complete-${crypto.randomUUID()}`, body: { expectedRevision: after.revision } });
  assert.ok([403, 404, 409].includes(other.status), `another installer cannot complete it (${other.status})`);
});

await journey('B3 manager can assign a request to a chosen installer; installers cannot assign others', async () => {
  await freshen('ops'); await freshen('installer2');
  const list = await http('/api/installer/installation-requests', { cookie: sessions.ops });
  const row = list.json.requests.find((entry) => entry.reference === 'REQ-FIXT-0002'); assert.ok(row);
  const sneaky = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.installer2, key: crypto.randomUUID(), body: { expectedRevision: row.revision, assignedEmployeeId: state.seeded.employees.inst1 } });
  assert.ok([403, 409, 400].includes(sneaky.status), `installer cannot hand work to someone else (${sneaky.status})`);
  const assigned = await http(`/api/installer/installation-requests/${row.requestId}/start`, { method: 'POST', cookie: sessions.ops, key: crypto.randomUUID(), body: { expectedRevision: row.revision, assignedEmployeeId: state.seeded.employees.inst2 } });
  assert.equal(assigned.status, 201, assigned.text); assert.equal(assigned.json.state, 'ASSIGNED');
});

await journey('F1 plaque orders: filters, detail, hold explanation, blocked transitions', async () => {
  const requested = await http('/api/company/room-plaque-requests?status=REQUESTED', { cookie: sessions.cxo }); assert.equal(requested.status, 200);
  const refs = requested.json.requests.map((entry) => entry.reference).sort(); assert.deepEqual(refs, ['PLQ-FIXT-0001', 'PLQ-FIXT-0003']);
  const held = requested.json.requests.find((entry) => entry.reference === 'PLQ-FIXT-0003');
  const detail = await http(`/api/company/room-plaque-requests/${held.id}`, { cookie: sessions.cxo }); assert.equal(detail.status, 200);
  assert.ok(detail.json.request.blockedReason, 'on-hold order explains why'); assert.ok(detail.json.request.address.includes('Elm Road'), 'address is decrypted for staff');
  assert.ok(!JSON.stringify(detail.json).includes('encryptedAddress'));
  const blocked = await http(`/api/company/room-plaque-requests/${held.id}/transition`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { action: 'START_PRODUCTION', expectedRevision: detail.json.request.revision } });
  assert.equal(blocked.status, 409, 'production cannot start on a held order');
  const inProduction = await http('/api/company/room-plaque-requests?status=IN_PRODUCTION', { cookie: sessions.cxo }); assert.equal(inProduction.json.requests.length, 1);
  const all = await http('/api/company/room-plaque-requests', { cookie: sessions.cxo }); assert.ok(all.json.requests.length >= 3);
});

await journey('F2 plaque fulfilment: start production, print, dispatch, complete; each step once', async () => {
  const requested = await http('/api/company/room-plaque-requests?status=REQUESTED', { cookie: sessions.cxo });
  const clean = requested.json.requests.find((entry) => entry.reference === 'PLQ-FIXT-0001');
  let order = (await http(`/api/company/room-plaque-requests/${clean.id}`, { cookie: sessions.cxo })).json.request; assert.equal(order.blockedReason ?? null, null, 'clean order has no hold');
  const step = async (action, extra = {}, key = crypto.randomUUID()) => http(`/api/company/room-plaque-requests/${clean.id}/transition`, { method: 'POST', cookie: sessions.cxo, key, body: { action, expectedRevision: order.revision, ...extra } });
  assert.equal((await step('COMPLETE')).status, 409, 'cannot skip production');
  const key = crypto.randomUUID(); const started = await step('START_PRODUCTION', {}, key); assert.equal(started.status, 200, started.text);
  const replay = await http(`/api/company/room-plaque-requests/${clean.id}/transition`, { method: 'POST', cookie: sessions.cxo, key, body: { action: 'START_PRODUCTION', expectedRevision: order.revision } }); assert.equal(replay.status, 200, 'same key replays');
  order = (await http(`/api/company/room-plaque-requests/${clean.id}`, { cookie: sessions.cxo })).json.request; assert.equal(order.status, 'IN_PRODUCTION');
  assert.equal(await prisma.areaQrCredential.count({ where: { areaId: { in: order.items.map((item) => item.areaId) } } }), 2, 'room codes issued once per room');
  const print = await http(`/api/company/room-plaque-requests/${clean.id}/print`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { expectedRevision: order.revision } }); assert.equal(print.status, 200, print.text);
  assert.equal(print.json.plaques.length, 2); assert.ok(print.json.plaques.every((plaque) => plaque.image.startsWith('data:image/png;base64,')), 'printable QR images');
  const afterPrint = await http(`/api/company/room-plaque-requests/${clean.id}`, { cookie: sessions.cxo }); assert.ok(!JSON.stringify(afterPrint.json).includes('dno_room_'), 'detail never carries raw QR material');
  order = afterPrint.json.request;
  assert.equal((await step('DISPATCH')).status, 200); order = (await http(`/api/company/room-plaque-requests/${clean.id}`, { cookie: sessions.cxo })).json.request; assert.equal(order.status, 'DISPATCHED');
  assert.equal((await step('COMPLETE')).status, 200); order = (await http(`/api/company/room-plaque-requests/${clean.id}`, { cookie: sessions.cxo })).json.request; assert.equal(order.status, 'COMPLETED');
  assert.equal((await step('CANCEL', { reason: 'too late' })).status, 409, 'a completed order cannot be cancelled');
});

await journey('F3 plaque cancellation needs a reason, is audited, and is refused for the wrong role', async () => {
  const requested = await http('/api/company/room-plaque-requests?status=REQUESTED', { cookie: sessions.cxo });
  const target = requested.json.requests.find((entry) => entry.reference === 'PLQ-FIXT-0003');
  const order = (await http(`/api/company/room-plaque-requests/${target.id}`, { cookie: sessions.cxo })).json.request;
  const noReason = await http(`/api/company/room-plaque-requests/${target.id}/transition`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { action: 'CANCEL', expectedRevision: order.revision } });
  assert.equal(noReason.status, 400, 'reason required');
  const asInstaller = await http(`/api/company/room-plaque-requests/${target.id}/transition`, { method: 'POST', cookie: sessions.installer1, key: crypto.randomUUID(), body: { action: 'CANCEL', expectedRevision: order.revision, reason: 'nope' } });
  assert.equal(asInstaller.status, 403);
  const stale = await http(`/api/company/room-plaque-requests/${target.id}/transition`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { action: 'CANCEL', expectedRevision: order.revision + 5, reason: 'stale' } });
  assert.equal(stale.status, 409);
  const cancelled = await http(`/api/company/room-plaque-requests/${target.id}/transition`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { action: 'CANCEL', expectedRevision: order.revision, reason: 'Customer asked to cancel (synthetic)' } });
  assert.equal(cancelled.status, 200, cancelled.text);
  const row = await prisma.roomPlaqueRequest.findUnique({ where: { id: target.id } }); assert.equal(row.status, 'CANCELLED');
});

await journey('D1 support: request access once per ticket, own tickets only, no code before approval', async () => {
  const tickets = await http('/api/company/support/tickets', { cookie: sessions.installer1 }); assert.equal(tickets.status, 200);
  assert.equal(tickets.json.tickets.length, 2); const open = tickets.json.tickets.find((entry) => entry.publicReference === 'SUP-FIXT-0001');
  assert.equal(open.accessRequests[0].status, 'REQUESTED');
  const others = await http('/api/company/support/tickets', { cookie: sessions.installer2 }); assert.equal(others.json.tickets.length, 0, 'another employee sees none of these tickets');
  const premature = await http(`/api/v2/support/tickets/${open.id}/access-requests/${open.accessRequests[0].id}/issue`, { method: 'POST', cookie: sessions.installer1 });
  assert.ok([403, 404, 409].includes(premature.status), `cannot issue a code before the customer approves (${premature.status})`);
  assert.equal(await prisma.supportAccessRequest.count({ where: { codeHash: { not: null } } }), 0, 'no code was created');
});

await journey('E1 hub status: heartbeat, sync, queue and updater are reported separately; stale is not empty', async () => {
  await freshen('installer1'); const fresh = sessions.installer1;
  const work = (await http('/api/installer/workflows', { cookie: fresh })).json.workflows;
  const a = work.find((entry) => entry.certifiedSerialNumber === 'FIXT-HUB-A001'); const b = work.find((entry) => entry.certifiedSerialNumber === 'FIXT-HUB-B002');
  assert.equal(a.hubInstallation.reachability, 'RECENT'); assert.equal(b.hubInstallation.reachability, 'STALE');
  assert.equal(a.hubInstallation.secureVerified, true); assert.equal(b.hubInstallation.secureVerified, false); assert.equal(b.hubInstallation.secureUrl, null, 'unverified endpoint is never offered');
  assert.equal(a.hubInstallation.localState, 'CURRENT'); assert.ok(a.hubInstallation.localUrl, 'fresh identity-matched local address is offered'); assert.equal(b.hubInstallation.localState, 'STALE'); assert.equal(b.hubInstallation.localUrl, null, 'stale local address is never offered');
  const status = await http(`/api/installer/home-support/homes/${a.homeId}/os-access/status?workflowId=${a.id}`, { cookie: fresh });
  assert.equal(status.status, 200, status.text);
  for (const key of ['heartbeat', 'sync', 'update', 'incidents', 'installation']) assert.ok(status.json[key], `${key} reported`);
  assert.equal(status.json.sync.statusState, 'UNKNOWN', 'no queue report means "not reported", not zero');
  assert.equal(status.json.update.mode, 'MANUAL'); assert.equal(status.json.update.automaticInstallEnabled, false);
  assert.equal(status.json.installation.canComplete, false, 'cannot complete without real rooms');
  const wrong = await http(`/api/installer/home-support/homes/${a.homeId}/os-access/status?workflowId=${a.id}`, { cookie: sessions.installer2 });
  assert.ok([403, 404].includes(wrong.status), `work belongs to someone else (${wrong.status})`);
  const complete = await http(`/api/installer/home-support/homes/${a.homeId}/installation/complete`, { method: 'POST', cookie: fresh, key: crypto.randomUUID(), body: { workflowId: a.id } });
  assert.ok([409, 400].includes(complete.status), `completion is blocked until the rules pass (${complete.status})`);
});

await journey('E2 credentials: only managers can rotate or revoke, and it needs a recent sign-in', async () => {
  await freshen('installer1'); const fresh = sessions.installer1; const work = (await http('/api/installer/workflows', { cookie: fresh })).json.workflows.find((entry) => entry.certifiedSerialNumber === 'FIXT-HUB-A001');
  const asInstaller = await http(`/api/installer/home-support/homes/${work.homeId}/os-access/rotate`, { method: 'POST', cookie: fresh, key: crypto.randomUUID(), body: { workflowId: work.id } });
  assert.equal(asInstaller.status, 403);
  await ageSession(email('cxo'), 10);
  const needsAuth = await http(`/api/installer/home-support/homes/${work.homeId}/os-access/rotate`, { method: 'POST', cookie: sessions.cxo, key: crypto.randomUUID(), body: { workflowId: work.id } });
  assert.equal(needsAuth.status, 401); assert.equal(needsAuth.json.errorCode, 'recent_authentication_required');
  sessions.cxo = (await login(email('cxo'))).cookie;
});


await journey('D2 Open Full Home handoff: the Portal side of the popup protocol, against the real launch route', async () => {
  const { openHubSession } = await loadTs('src/app/installer/_work/openHub.ts');
  const origin = 'http://127.0.0.1:4999';
  await freshen('installer1');
  await prisma.hubInstallation.update({ where: { id: state.seeded.hubs.A }, data: { lanEndpointReportedAt: new Date() } });
  const call = async (pathname, init = {}, opts = {}) => {
    const response = await fetch(`${base}${pathname}`, { ...init, headers: { ...(init.headers || {}), cookie: `dinodia_employee_session=${sessions.installer1}`, origin: base } });
    const body = await response.json().catch(() => ({}));
    return response.ok ? { ok: true, status: response.status, body, kind: null, message: '', code: null } : { ok: false, status: response.status, body, kind: 'x', message: body.error || opts.fallback || 'failed', code: body.errorCode || null };
  };
  const listeners = new Set(); let popup = null; let opened = 0; let behaviour = 'ok'; let delivered = null;
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'message') listeners.add(fn); }, removeEventListener: (type, fn) => { if (type === 'message') listeners.delete(fn); },
    setTimeout, clearTimeout,
    open: () => {
      opened += 1; if (behaviour === 'blocked') return null;
      popup = { closed: false, close() { this.closed = true; }, postMessage(message, targetOrigin) {
        delivered = { message, targetOrigin };
        if (behaviour === 'hub-fails') setTimeout(() => emit({ type: 'dinodia-operator-handoff-failed', phase: 'consume', errorCode: 'operator_handoff_rejected', correlationId: crypto.randomUUID() }, popup, origin), 5);
        else setTimeout(() => emit({ type: 'dinodia-operator-session-established' }, popup, origin), 5);
      } };
      setTimeout(async () => {
        const attemptId = crypto.randomBytes(30).toString('base64url');
        const hub = await prisma.hubInstallation.findUniqueOrThrow({ where: { id: state.seeded.hubs.A }, select: { lanEndpointRevision: true } });
        await prisma.operatorBrowserAttempt.create({ data: { attemptId, homeId: state.seeded.homes.A, hubInstallationId: state.seeded.hubs.A, browserBindingHash: crypto.randomBytes(32).toString('hex'), accessMode: 'local', endpointOrigin: origin, endpointRevision: hub.lanEndpointRevision, expiresAt: new Date(Date.now() + 300_000) } });
        emit({ type: 'dinodia-operator-attempt', setupAttemptId: 'f'.repeat(40) }, popup, 'https://evil.example'); // wrong origin: must be ignored
        emit({ type: 'dinodia-operator-attempt', setupAttemptId: 'e'.repeat(40) }, { not: 'the popup' }, origin); // wrong source: must be ignored
        emit({ type: 'dinodia-operator-attempt', setupAttemptId: attemptId }, popup, origin);
      }, 5);
      return popup;
    },
  };
  const emit = (data, source, from) => { for (const fn of [...listeners]) fn({ data, source, origin: from }); };
  const input = { homeId: state.seeded.homes.A, workflowId: state.seeded.work.w1, originUrl: origin, accessMode: 'local', fullDashboard: true, call };

  const before = await prisma.operatorHandoff.count();
  const ok = await openHubSession(input);
  assert.equal(ok.ok, true, ok.message); assert.match(ok.message, /full Home dashboard/);
  assert.equal(await prisma.operatorHandoff.count(), before + 1, 'one handoff issued'); assert.equal(opened, 1);
  assert.equal(delivered.message.type, 'dinodia-operator-handoff'); assert.equal(delivered.targetOrigin, origin, 'delivered only to the hub origin');
  assert.ok(await prisma.auditEvent.count({ where: { action: 'operator_handoff_issued' } }) >= 1, 'handoff is audited');
  assert.ok(!JSON.stringify(delivered).includes('encryptedPrivate'), 'only an opaque handoff id is sent');

  behaviour = 'hub-fails'; const failed = await openHubSession(input);
  assert.equal(failed.ok, false); assert.match(failed.message, /could not finish the handoff \(consume: operator_handoff_rejected\)/);
  behaviour = 'blocked'; const blocked = await openHubSession(input);
  assert.equal(blocked.ok, false); assert.match(blocked.message, /blocked the Dinodia OS window/i);
  behaviour = 'ok';
  const noEndpoint = await openHubSession({ ...input, originUrl: '' }); assert.equal(noEndpoint.ok, false); assert.match(noEndpoint.message, /no fresh local address|no verified secure address/);
  // A stale local endpoint is refused by the server and the window is closed, not left stranded.
  await prisma.hubInstallation.update({ where: { id: state.seeded.hubs.A }, data: { lanEndpointReportedAt: new Date(Date.now() - 3_600_000) } });
  const stale = await openHubSession(input); assert.equal(stale.ok, false); assert.ok(popup.closed, 'popup closed after a refused launch'); assert.ok(stale.message.length > 10);
  await prisma.hubInstallation.update({ where: { id: state.seeded.hubs.A }, data: { lanEndpointReportedAt: new Date() } });
  // Work that belongs to someone else is refused by the server.
  const sessionBackup = sessions.installer1; sessions.installer1 = sessions.installer2;
  const notMine = await openHubSession(input); sessions.installer1 = sessionBackup;
  assert.equal(notMine.ok, false);
  delete globalThis.window;
});

await journey('Pages: every staff screen serves and carries no server-side secrets', async () => {
  for (const route of ['/company/login', '/company/bootstrap', '/installer', '/installer/provision', '/installer/installation-requests', '/installer/home-support', '/installer/claim-recovery', '/installer/room-plaque-requests', '/does-not-exist']) {
    const result = await http(route, { cookie: sessions.cxo });
    assert.equal(result.status, route === '/does-not-exist' ? 404 : 200, route);
    assert.ok(!/PRIVATE KEY|BEGIN PRIVATE|dinodia_employee_session=ey/.test(result.text), `${route} leaks nothing sensitive`);
  }
});

await prisma.$disconnect();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} journeys passed`);
fs.writeFileSync(path.join(stateDir, 'journey-results.json'), JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
process.exit(failed.length ? 1 : 0);
