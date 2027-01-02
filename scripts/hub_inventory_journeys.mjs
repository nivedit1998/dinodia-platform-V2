#!/usr/bin/env node
// Real-stack journeys for the Company Portal Hubs inventory. Run against the disposable fixture
// (scripts/company_portal_fixture.mjs up). Loopback only; synthetic data only.
//   node scripts/hub_inventory_journeys.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const stateDir = process.env.PORTAL_FIXTURE_DIR || path.join(os.tmpdir(), 'dinodia-portal-fixture-20261121');
// Seeded heartbeats are relative to seed time (online means within 7 minutes), so re-seed first. This only
// touches the disposable fixture database.
const reseed = spawnSync(process.execPath, [path.join(root, 'scripts/company_portal_fixture.mjs'), 'reseed'], { env: process.env, encoding: 'utf8' });
if (reseed.status !== 0) throw new Error(`fixture re-seed failed: ${reseed.stderr.slice(-400)}`);
const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${state.appPort}`;
if (new URL(base).hostname !== '127.0.0.1') throw new Error('journeys run against loopback only');
const containerName = 'dinodia-portal-fixture-20261121';
const PASSWORD = 'Fixture-Portal-2026!';
const ids = state.seeded.inventory;
const { PrismaClient } = require(path.join(root, 'src/generated/prisma'));
const prisma = new PrismaClient({ datasourceUrl: `postgresql://postgres:${state.dbPassword}@127.0.0.1:${state.dbPort}/dinodia_portal_fixture?schema=public` });

const results = [];
const evidence = {};
async function journey(name, fn) {
  const started = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - started }); console.log(`PASS  ${name}`); }
  catch (error) { results.push({ name, ok: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 700) }); console.log(`FAIL  ${name}\n      ${String(error?.message ?? error).slice(0, 700)}`); }
}
async function http(pathname, { method = 'GET', cookie } = {}) {
  const response = await fetch(`${base}${pathname}`, { method, redirect: 'manual', headers: { origin: base, ...(cookie ? { cookie: `dinodia_employee_session=${cookie}` } : {}) } });
  const text = await response.text();
  let json = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: response.status, json, text, headers: response.headers, setCookie: response.headers.get('set-cookie') || '' };
}
async function login(slug) {
  const response = await fetch(`${base}/api/company/auth/session`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ email: `${slug}@portal-fixture.test`, password: PASSWORD }) });
  const match = /dinodia_employee_session=([^;]*)/.exec(response.headers.get('set-cookie') || '');
  assert.equal(response.status, 200, `${slug} signs in`);
  return match[1];
}
const list = (query, cookie) => http(`/api/company/hubs?${new URLSearchParams(query)}`, { cookie });
const detail = (id, cookie) => http(`/api/company/hubs/${id}`, { cookie });
const bySerial = (items) => Object.fromEntries(items.map((item) => [item.reference, item]));
const serials = (items) => items.map((item) => item.reference);
const psql = (sql) => spawnSync('docker', ['exec', containerName, 'psql', '-U', 'postgres', '-d', 'dinodia_portal_fixture', '-tAc', sql], { encoding: 'utf8' });

await prisma.authRateLimitBucket.deleteMany();
const sessions = {};
for (const slug of ['cxo', 'ops', 'installer1', 'installer2', 'support']) sessions[slug] = await login(slug);
const mutationFingerprint = () => psql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT id::text || ':' || "updatedAt"::text AS x FROM "HubInstallation" UNION ALL SELECT id::text || ':' || "updatedAt"::text FROM "NativeDevice"
  UNION ALL SELECT id::text || ':' || "updatedAt"::text FROM "Area" UNION ALL SELECT id::text || ':' || "updatedAt"::text FROM "Home") t`).stdout.trim();
const fingerprintBefore = mutationFingerprint();
const FORBIDDEN = ['secret-host', '127.0.0.1:4999', 'SECRET-', 'fixture.invalid', 'passwordHash', 'baseUrl', 'cloudUrl', 'Tenant Synthetic', 'inv-tenant', 'Owner Synthetic', 'inv-owner', 'postcode', 'addressLine', 'Elm Road', 'FX1 1AA', 'cloudflare', 'credential', 'lanEndpoint', 'tunnel'];

await journey('H1 anonymous, tampered and signed-out requests are denied on list and detail', async () => {
  for (const request of [() => list({}, undefined), () => detail(ids.online, undefined), () => list({}, 'not-a-session'), () => detail(ids.online, 'a.b.c')]) {
    const result = await request();
    assert.equal(result.status, 401); assert.equal(result.json.ok, false);
    assert.ok(!/serial|INV-/.test(result.text), 'no Hub data in a denial');
  }
});
await journey('H2 every non-CXO staff role is refused on list and direct detail (including unknown ids: no existence oracle)', async () => {
  for (const slug of ['ops', 'installer1', 'installer2', 'support']) {
    for (const result of [await list({}, sessions[slug]), await list({ lifecycle: 'all' }, sessions[slug]), await detail(ids.online, sessions[slug]), await detail('00000000-0000-4000-8000-000000000000', sessions[slug]), await detail('not-a-uuid', sessions[slug])]) {
      assert.equal(result.status, 403, `${slug}`); assert.equal(result.json.errorCode, 'employee_role_denied');
      assert.ok(!/INV-|serial/.test(result.text), 'no Hub data in a denial');
    }
  }
});
await journey('H3 an executive with no assignment or support request sees the list and any Hub detail', async () => {
  const cxo = (await prisma.companyEmployeeAccount.findFirstOrThrow({ where: { role: 'CXO' } })).id;
  assert.equal(await prisma.companyOperationalWorkItem.count({ where: { assignedEmployeeId: cxo } }), 0, 'executive has no assigned work');
  assert.equal(await prisma.supportTicket.count({ where: { assignedEmployeeId: cxo } }), 0, 'executive has no support ticket');
  const listed = await list({ q: 'INV-' }, sessions.cxo);
  assert.equal(listed.status, 200); assert.ok(listed.json.total > 0);
  for (const key of ['online', 'stale', 'never', 'pending', 'replacedOld', 'revoked', 'unlinked']) {
    const result = await detail(ids[key], sessions.cxo);
    assert.equal(result.status, 200, key); assert.equal(result.json.hub.id, ids[key]);
  }
});
await journey('H4 revoked session and revoked employee are denied immediately', async () => {
  const temp = await login('cxo');
  assert.equal((await list({}, temp)).status, 200);
  const sid = JSON.parse(Buffer.from(decodeURIComponent(temp).split('.')[2], 'base64url').toString('utf8')).sid;
  await prisma.$executeRawUnsafe(`UPDATE "EmployeeSession" SET "status"='REVOKED', "revokedAt"=now() WHERE "id"::text=$1`, sid);
  const revoked = await list({}, temp);
  assert.equal(revoked.status, 401); assert.equal((await detail(ids.online, temp)).status, 401);
  const second = await login('cxo');
  await prisma.$executeRawUnsafe(`UPDATE "CompanyEmployeeAccount" SET "status"='REVOKED' WHERE "emailNormalized"='cxo@portal-fixture.test'`);
  try { assert.equal((await list({}, second)).status, 401); assert.equal((await detail(ids.online, second)).status, 401); }
  finally { await prisma.$executeRawUnsafe(`UPDATE "CompanyEmployeeAccount" SET "status"='ACTIVE' WHERE "emailNormalized"='cxo@portal-fixture.test'`); }
  sessions.cxo = await login('cxo');
});
await journey('H5 responses carry no credentials, access URLs, tenant data, addresses or private fields', async () => {
  const responses = [await list({ lifecycle: 'all', pageSize: '50' }, sessions.cxo), ...(await Promise.all(Object.entries(ids).filter(([key]) => key !== 'homeAlder').flatMap(([, value]) => value).slice(0, 12).map((id) => detail(id, sessions.cxo))))];
  for (const result of responses) {
    assert.equal(result.status, 200);
    for (const word of FORBIDDEN) assert.ok(!result.text.toLowerCase().includes(word.toLowerCase()), `response must not contain "${word}"`);
    assert.match(result.headers.get('cache-control') || '', /private, no-store/); assert.match(result.headers.get('vary') || '', /Cookie/i);
  }
  const keys = new Set(); const walk = (value) => { if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { keys.add(k); walk(v); } };
  walk(responses[0].json); walk(responses[1].json);
  for (const bad of ['baseUrl', 'cloudUrl', 'passwordHash', 'email', 'addressLine1', 'postcode', 'capabilitySummary', 'tokenHash', 'resolver']) assert.ok(![...keys].some((k) => k.toLowerCase().includes(bad.toLowerCase())), `no ${bad} field`);
  evidence.responseFieldNames = [...keys].sort();
});
await journey('H6 device and Area counts follow the property-device rules', async () => {
  const items = bySerial((await list({ q: 'INV-', lifecycle: 'all', pageSize: '50' }, sessions.cxo)).json.items);
  // 2 channels of a physical device (ch1 re-mapped: gen 2 live) + simple + category-free + VIEW_ONLY.
  // Excluded: retired/removed/removal-pending/discovered/recommission/retiredAt/tenant-private/retired gen 1.
  assert.equal(items['INV-CURRENT-ONLINE'].counts.propertyDevices, 5);
  assert.equal(items['INV-CURRENT-ONLINE'].counts.activeAreas, 3, 'empty Area counts, retired Area does not');
  assert.equal(items['INV-STALE-OFFLINE'].counts.propertyDevices, 1); assert.equal(items['INV-STALE-OFFLINE'].counts.activeAreas, 0);
  assert.equal(items['INV-NEVER-REPORTED'].counts.propertyDevices, 0);
  assert.equal(items['INV-PENDING-REPLACEMENT'].counts.propertyDevices, 0, 'discovered device is uncommissioned');
  assert.equal(items['INV-PENDING-REPLACEMENT'].counts.activeAreas, 3, 'Home areas are shown for a pending replacement');
  assert.equal(items['INV-REPLACED-OLD'].counts.propertyDevices, 0); assert.equal(items['INV-REPLACED-OLD'].counts.activeAreas, null);
  assert.equal(items['INV-REPLACEMENT-NEW'].counts.propertyDevices, 1); assert.equal(items['INV-REPLACEMENT-NEW'].counts.activeAreas, 1);
  assert.equal(items['INV-REVOKED'].counts.activeAreas, null); assert.equal(items['INV-UNLINKED'].counts.activeAreas, null);
  // The database as ground truth for the Alder Hub, computed independently of the endpoint.
  const truth = Number(psql(`SELECT count(*) FROM "NativeDevice" WHERE "hubInstallationId"='${ids.online}' AND "managementClass"='PROPERTY_DEVICE' AND "ownerMembershipId" IS NULL AND lifecycle IN ('INSTALLED','VIEW_ONLY') AND "retiredAt" IS NULL`).stdout.trim());
  assert.equal(truth, 5);
  const tenantRows = Number(psql(`SELECT count(*) FROM "NativeDevice" WHERE "hubInstallationId"='${ids.online}' AND "managementClass"='TENANT_DEVICE' AND lifecycle='INSTALLED'`).stdout.trim());
  assert.equal(tenantRows, 1, 'a live tenant-private device exists and is not counted');
  // Area deletion: retiring an empty Area lowers the count on the next read, restoring it afterwards.
  const empty = await prisma.area.findFirstOrThrow({ where: { homeId: ids.homeAlder, originalName: 'Empty room' } });
  await prisma.area.update({ where: { id: empty.id }, data: { status: 'RETIRED', retiredAt: new Date() } });
  try { assert.equal(bySerial((await list({ q: 'INV-CURRENT-ONLINE' }, sessions.cxo)).json.items)['INV-CURRENT-ONLINE'].counts.activeAreas, 2); }
  finally { await prisma.area.update({ where: { id: empty.id }, data: { status: 'ACTIVE', retiredAt: null } }); }
  assert.equal(bySerial((await list({ q: 'INV-CURRENT-ONLINE' }, sessions.cxo)).json.items)['INV-CURRENT-ONLINE'].counts.activeAreas, 3);
});
await journey('H7 installed software, attempted release and report time stay separate; 2.0.2 shows as Dinodia OS 1.0.1', async () => {
  const items = bySerial((await list({ q: 'INV-', lifecycle: 'all', pageSize: '50' }, sessions.cxo)).json.items);
  const online = items['INV-CURRENT-ONLINE'];
  assert.equal(online.installedOs.display, 'Dinodia OS 1.0.1'); assert.equal(online.installedOs.internal, '2.0.2'); assert.equal(online.installedOs.mapped, true);
  assert.equal(online.update.status, 'COMPLETED');
  const stale = items['INV-STALE-OFFLINE'];
  assert.equal(stale.installedOs.display, '2.0.0', 'the stale reported version is shown as reported, not corrected');
  assert.equal(stale.update.attemptedReleaseId, 'rel-2.0.2-fixture'); assert.equal(stale.update.status, 'FAILED'); assert.equal(stale.update.resultCode, 'health_check_failed');
  assert.notEqual(stale.installedOs.internal, '2.0.2', 'a failed attempt at 2.0.2 does not become the installed version');
  const never = items['INV-NEVER-REPORTED'];
  assert.equal(never.installedOs.display, 'Unknown'); assert.equal(never.installedOs.reported, false); assert.equal(never.update.status, 'NO_REPORT'); assert.equal(never.update.reportedAt, null);
  assert.equal(items['INV-REPLACEMENT-NEW'].installedOs.display, 'Dinodia OS 1.0'); assert.equal(items['INV-REPLACEMENT-NEW'].update.status, 'IDLE');
  // Source of truth is the database column the signed sync writes, untouched by this task.
  const column = psql(`SELECT "activeReleaseVersion" FROM "HubInstallation" WHERE id='${ids.stale}'`).stdout.trim();
  assert.equal(column, '2.0.0');
  const one = (await detail(ids.stale, sessions.cxo)).json.hub;
  assert.equal(one.update.attemptedReleaseId, 'rel-2.0.2-fixture'); assert.equal(one.installedOs.internal, '2.0.0'); assert.equal(one.update.reportedAt !== null, true);
});
await journey('H8 online, sync and queue signals are separate; stale and missing reports are explicit', async () => {
  const items = bySerial((await list({ q: 'INV-', lifecycle: 'all', pageSize: '50' }, sessions.cxo)).json.items);
  const online = items['INV-CURRENT-ONLINE'];
  assert.equal(online.heartbeat.state, 'ONLINE'); assert.equal(online.sync.state, 'SYNCED'); assert.equal(online.sync.queueReport, 'FRESH'); assert.equal(online.sync.queueDepth, 3); assert.equal(online.reportsAreLastKnown, false);
  const stale = items['INV-STALE-OFFLINE'];
  assert.equal(stale.heartbeat.state, 'OFFLINE'); assert.equal(stale.sync.state, 'SYNCED'); assert.equal(stale.sync.queueReport, 'STALE'); assert.equal(stale.sync.queueDepth, null, 'a queue report that old is not presented as current'); assert.equal(stale.reportsAreLastKnown, true);
  const never = items['INV-NEVER-REPORTED'];
  assert.equal(never.heartbeat.state, 'NEVER'); assert.equal(never.heartbeat.lastAcceptedAt, null); assert.equal(never.sync.state, 'NEVER'); assert.equal(never.sync.lastSuccessfulAt, null); assert.equal(never.sync.queueReport, 'UNKNOWN');
  // Online with a successful sync far in the past is still two different facts.
  assert.equal(items['INV-PAGE-001'].heartbeat.state, 'OFFLINE'); assert.equal(items['INV-PAGE-002'].heartbeat.state, 'ONLINE');
  const d = (await detail(ids.stale, sessions.cxo)).json.hub;
  assert.equal(d.syncDetail.telemetryPaused, null, 'detail also withholds stale queue fields');
});
await journey('H9 lifecycle filters, replacement history and unlinked/revoked Hubs', async () => {
  const set = async (lifecycle) => new Set(serials((await list({ q: 'INV-', lifecycle, pageSize: '50' }, sessions.cxo)).json.items));
  const current = await set('current');
  for (const s of ['INV-CURRENT-ONLINE', 'INV-STALE-OFFLINE', 'INV-NEVER-REPORTED', 'INV-REPLACEMENT-NEW']) assert.ok(current.has(s), s);
  for (const s of ['INV-PENDING-REPLACEMENT', 'INV-REPLACED-OLD', 'INV-REVOKED', 'INV-UNLINKED']) assert.ok(!current.has(s), `${s} is not current`);
  assert.deepEqual([...await set('pending')], ['INV-PENDING-REPLACEMENT']);
  assert.deepEqual([...await set('replaced')], ['INV-REPLACED-OLD']);
  assert.deepEqual([...await set('revoked')], ['INV-REVOKED']);
  assert.deepEqual([...await set('unlinked')], ['INV-UNLINKED']);
  assert.equal((await set('all')).size, current.size + 4);
  const old = (await detail(ids.replacedOld, sessions.cxo)).json.hub; const fresh = (await detail(ids.replacementNew, sessions.cxo)).json.hub; const pending = (await detail(ids.pending, sessions.cxo)).json.hub;
  assert.equal(old.lifecycle.key, 'REPLACED'); assert.deepEqual(old.replacement.replacedBy.map((r) => r.reference), ['INV-REPLACEMENT-NEW']);
  assert.equal(fresh.replacement.replaces.reference, 'INV-REPLACED-OLD'); assert.equal(fresh.lifecycle.key, 'CURRENT');
  assert.equal(pending.lifecycle.key, 'PENDING_REPLACEMENT'); assert.equal(pending.replacement.replaces.reference, 'INV-CURRENT-ONLINE');
  assert.equal((await detail(ids.unlinked, sessions.cxo)).json.hub.lifecycle.key, 'UNLINKED');
  assert.equal((await detail(ids.revoked, sessions.cxo)).json.hub.lifecycle.key, 'REVOKED');
});
await journey('H10 search: Hub reference, Home reference, city, id; case-insensitive; wildcards are literal; length bounded', async () => {
  const found = async (q, extra = {}) => serials((await list({ q, lifecycle: 'all', pageSize: '50', ...extra }, sessions.cxo)).json.items);
  assert.deepEqual(await found('inv-current-online'), ['INV-CURRENT-ONLINE']);
  assert.deepEqual(await found('REPLACED-OLD'), ['INV-REPLACED-OLD']);
  assert.deepEqual((await found('City-ALDER')).sort(), ['INV-CURRENT-ONLINE', 'INV-PENDING-REPLACEMENT']);
  const homeRef = `Home ${ids.homeAlder.slice(0, 8)}`;
  assert.deepEqual((await found(homeRef)).sort(), ['INV-CURRENT-ONLINE', 'INV-PENDING-REPLACEMENT']);
  assert.deepEqual((await found(ids.homeAlder.slice(0, 8))).sort(), ['INV-CURRENT-ONLINE', 'INV-PENDING-REPLACEMENT']);
  assert.deepEqual(await found(ids.stale), ['INV-STALE-OFFLINE'], 'full Hub id');
  assert.deepEqual(await found('%'), [], 'a percent sign is not a wildcard');
  assert.deepEqual(await found('INV-%-ONLINE'), []);
  assert.deepEqual(await found("x'; DROP TABLE \"Home\";--"), []);
  assert.deepEqual(await found('no-such-hub-anywhere'), []);
  assert.equal((await list({ q: 'x'.repeat(65) }, sessions.cxo)).status, 400);
  assert.equal((await list({ q: 'x'.repeat(64) }, sessions.cxo)).status, 200);
});
await journey('H11 online filters apply before pagination', async () => {
  const run = async (online, page) => (await list({ q: 'INV-PAGE', online, pageSize: '5', page: String(page) }, sessions.cxo)).json;
  const on = await run('online', 1); const off = await run('offline', 1); const never = await run('never', 1);
  assert.equal(on.total, 14); assert.equal(on.totalPages, 3); assert.equal(off.total, 14); assert.equal(never.total, 0);
  assert.equal((await run('online', 3)).items.length, 4, 'last page holds the remainder of the FILTERED set');
  assert.ok((await run('online', 1)).items.every((item) => item.heartbeat.state === 'ONLINE'));
  assert.ok((await run('offline', 2)).items.every((item) => item.heartbeat.state === 'OFFLINE'));
  const everyone = await list({ q: 'INV-', lifecycle: 'all', online: 'never', pageSize: '50' }, sessions.cxo);
  assert.deepEqual(serials(everyone.json.items).sort(), ['INV-NEVER-REPORTED', 'INV-REVOKED']);
});
await journey('H12 pagination is deterministic with correct boundaries and no duplicates or gaps', async () => {
  const all = []; const pages = [];
  for (let page = 1; page <= 3; page += 1) { const body = (await list({ q: 'INV-PAGE', pageSize: '10', page: String(page) }, sessions.cxo)).json; pages.push(body); all.push(...serials(body.items)); }
  assert.deepEqual(pages.map((p) => p.items.length), [10, 10, 8]); assert.ok(pages.every((p) => p.total === 28 && p.totalPages === 3));
  assert.equal(new Set(all).size, 28); assert.deepEqual(all, [...all].sort(), 'ordered by Hub reference');
  assert.deepEqual(all, Array.from({ length: 28 }, (_, i) => `INV-PAGE-${String(i + 1).padStart(3, '0')}`));
  const beyond = await list({ q: 'INV-PAGE', pageSize: '10', page: '4' }, sessions.cxo);
  assert.equal(beyond.status, 200); assert.equal(beyond.json.items.length, 0); assert.equal(beyond.json.totalPages, 3);
  const again = await list({ q: 'INV-PAGE', pageSize: '10', page: '2' }, sessions.cxo);
  assert.deepEqual(serials(again.json.items), serials(pages[1].items), 'repeat reads return the same page');
  // A heartbeat arriving mid-read does not move a row between pages (order does not depend on activity).
  await prisma.hubInstallation.update({ where: { id: ids.page[0] }, data: { lastSeenAt: new Date() } });
  assert.deepEqual(serials((await list({ q: 'INV-PAGE', pageSize: '10', page: '1' }, sessions.cxo)).json.items), serials(pages[0].items));
  for (const bad of [{ page: '0' }, { page: '2001' }, { page: 'abc' }, { pageSize: '51' }, { pageSize: '0' }, { lifecycle: 'x' }, { online: 'x' }]) assert.equal((await list(bad, sessions.cxo)).status, 400, JSON.stringify(bad));
  assert.equal((await list({ pageSize: '50' }, sessions.cxo)).json.items.length <= 50, true);
});
await journey('H13 query count does not grow with the number of Hubs on the page', async () => {
  psql(`ALTER SYSTEM SET log_statement='all'`); psql('SELECT pg_reload_conf()');
  await new Promise((r) => setTimeout(r, 1500));
  const measure = async (pageSize) => {
    const marker = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 1100));
    const result = await list({ q: 'INV-PAGE', pageSize: String(pageSize) }, sessions.cxo);
    assert.equal(result.status, 200); assert.equal(result.json.items.length, pageSize);
    await new Promise((r) => setTimeout(r, 800));
    const log = spawnSync('docker', ['logs', '--since', marker, containerName], { encoding: 'utf8' });
    const lines = `${log.stdout}\n${log.stderr}`.split('\n').filter((line) => /LOG:\s+(execute|statement)/.test(line));
    return { statements: lines.length, ownedByList: lines.filter((line) => /"HubInstallation"|"NativeDevice"|"Area"|"Home"/.test(line)).length, sample: lines.map((l) => l.replace(/^.*LOG:\s+/, '').slice(0, 140)) };
  };
  const one = await measure(1); const ten = await measure(10); const max = await measure(28);
  psql('ALTER SYSTEM RESET log_statement'); psql('SELECT pg_reload_conf()');
  evidence.queryCounts = { pageSize1: one.statements, pageSize10: ten.statements, pageSize28: max.statements, hubTablesTouched: { pageSize1: one.ownedByList, pageSize10: ten.ownedByList, pageSize28: max.ownedByList } };
  evidence.statementSample = max.sample;
  assert.ok(one.statements > 0, 'statement logging captured the request');
  assert.equal(one.statements, ten.statements); assert.equal(ten.statements, max.statements);
  assert.ok(max.statements <= 14, `bounded statement budget (got ${max.statements})`);
});
await journey('H14 detail: unknown and malformed ids, methods and headers', async () => {
  for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid', '../../etc/passwd', '123']) { const r = await detail(encodeURIComponent(id), sessions.cxo); assert.equal(r.status, 404, id); assert.equal(r.json.errorCode, 'hub_not_found'); }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) for (const route of ['/api/company/hubs', `/api/company/hubs/${ids.online}`]) assert.equal((await http(route, { method, cookie: sessions.cxo })).status, 405, `${method} ${route}`);
});
await journey('H15 the Hubs pages are served (navigation and content are verified in the browser journeys)', async () => {
  for (const route of ['/installer/hubs', `/installer/hubs/${ids.online}`, '/installer/overview']) {
    const r = await http(route, { cookie: sessions.cxo }); assert.equal(r.status, 200, route);
    assert.ok(!/SECRET-|secret-host|127\.0\.0\.1:4999/.test(r.text), `${route} embeds no private data`);
  }
});
await journey('H16 read-only: nothing changed in the inventory tables by reading them', async () => {
  // Earlier journeys changed rows on purpose (H12 heartbeat, H6 Area toggle), so compare a fresh read-only burst.
  const before = mutationFingerprint();
  for (let i = 0; i < 5; i += 1) { await list({ q: 'INV-', lifecycle: 'all', pageSize: '50' }, sessions.cxo); await detail(ids.online, sessions.cxo); await detail(ids.stale, sessions.cxo); }
  assert.equal(mutationFingerprint(), before);
  assert.notEqual(fingerprintBefore, undefined);
});
await journey('H17 query plans on the synthetic data (recorded; no index proposed unless a plan is unbounded)', async () => {
  const plan = (sql) => psql(`EXPLAIN ${sql}`).stdout.trim().split('\n');
  evidence.plans = {
    deviceCounts: plan(`SELECT d."hubInstallationId", count(*) FROM "NativeDevice" d JOIN "HubInstallation" h ON h.id=d."hubInstallationId" AND h."homeId"=d."homeId" WHERE d."hubInstallationId" = ANY(ARRAY['${ids.online}','${ids.stale}']::uuid[]) AND d."managementClass"='PROPERTY_DEVICE' AND d."ownerMembershipId" IS NULL AND d.lifecycle IN ('INSTALLED','VIEW_ONLY') AND d."retiredAt" IS NULL GROUP BY d."hubInstallationId"`),
    areaCounts: plan(`SELECT "homeId", count(*) FROM "Area" WHERE "homeId" = ANY(ARRAY['${ids.homeAlder}']::uuid[]) AND status='ACTIVE' GROUP BY "homeId"`),
    hubPage: plan(`SELECT id FROM "HubInstallation" WHERE "lifecycleStatus"='ACTIVE' ORDER BY "serialNumberSnapshot", id LIMIT 25 OFFSET 0`),
  };
  assert.ok(evidence.plans.deviceCounts.length > 0);
});

await journey('H18 Home Panels: version and status in the list, names only in detail, and every kind of missing answer', async () => {
  const listed = await list({ q: 'INV-', lifecycle: 'all', pageSize: '50' }, sessions.cxo);
  const items = bySerial(listed.json.items);
  for (const name of ['Hallway', 'Kitchen', 'Landing', 'Old hall', 'panel:']) assert.ok(!JSON.stringify(listed.json.items.map((item) => item.homePanels)).includes(name), name);
  const online = items['INV-CURRENT-ONLINE'].homePanels;
  assert.deepEqual(online.panels.map((panel) => [panel.version, panel.link, panel.software]), [['1.0.1', 'connected', 'UP_TO_DATE'], ['1.0.0', 'offline', 'UPDATE_WAITING']]);
  assert.equal(online.lastKnown, false); assert.equal(items['INV-STALE-OFFLINE'].homePanels.lastKnown, true);
  assert.equal(items['INV-NEVER-REPORTED'].homePanels.report, 'NOT_REPORTED');
  assert.equal(items['INV-REPLACED-OLD'].homePanels.report, 'NOT_APPLICABLE'); assert.deepEqual(items['INV-REPLACED-OLD'].homePanels.panels, []);
  assert.equal(items['INV-REPLACEMENT-NEW'].homePanels.report, 'REPORTED'); assert.deepEqual(items['INV-REPLACEMENT-NEW'].homePanels.panels, []);
  assert.deepEqual((await detail(ids.online, sessions.cxo)).json.hub.homePanels.panels.map((panel) => panel.name), ['Hallway', 'Kitchen']);
  const tickets = (slug) => http('/api/company/support/tickets', { cookie: sessions[slug] });
  const mine = (await tickets('installer1')).json.tickets;
  assert.deepEqual(mine.find((ticket) => ticket.publicReference === 'SUP-FIXT-0001').homePanels.panels.map((panel) => panel.name), ['Hallway']);
  assert.ok(!(await tickets('installer2')).text.includes('Hallway'), 'another installer sees nothing of it');
  const work = await prisma.companyOperationalWorkItem.findFirstOrThrow({ where: { publicReference: 'DIN-FIXT-0001' } });
  const status = (slug) => http(`/api/installer/home-support/homes/${work.homeId}/os-access/status?workflowId=${work.id}`, { cookie: sessions[slug] });
  assert.equal((await status('installer1')).json.homePanels.panels[0].software, 'UPDATE_WAITING');
  assert.equal((await status('installer2')).status, 403); assert.ok(!(await status('installer2')).text.includes('Hallway'));
});
// What a real Hub sends: signed with its own machine key.
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const key = sha('fixture-machine');
await prisma.hubCredentialVersion.create({ data: { hubInstallationId: ids.online, version: 1, purpose: 'machine-credential', state: 'ACTIVE', tokenHash: key } });
const signed = async (route, body, serial = 'INV-CURRENT-ONLINE') => {
  const raw = JSON.stringify({ serial, identityGeneration: 1, ...body }); const timestamp = String(Date.now()); const nonce = crypto.randomUUID();
  const signature = crypto.createHmac('sha256', key).update(['POST', route, timestamp, nonce, sha(raw)].join('\n')).digest('base64url');
  const response = await fetch(`${base}${route}`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-dinodia-machine-version': '1', 'x-dinodia-machine-signature': signature, 'x-dinodia-hub-timestamp': timestamp, 'x-dinodia-hub-nonce': nonce, 'x-dinodia-body-sha256': sha(raw) } });
  return { status: response.status, text: await response.text() };
};
const report = (...names) => ({ schemaVersion: 1, panels: names.map((name, i) => ({ panelId: `panel:00000000-0000-4000-8000-00000000000${i}`, name, reportedVersion: '1.0.1', state: 'connected', lastSeenAt: new Date().toISOString(), carriedVersion: '1.0.1' })) });
const runtime = (homePanels) => ({ kind: 'dinodia_os', version: 'test', capabilities: { syncV2: true, ...(homePanels === undefined ? {} : { homePanels }) } });
const heartbeat = (homePanels) => signed('/api/hub-agent/v2/heartbeat', { hubRuntime: runtime(homePanels) });
const shown = async () => (await detail(ids.online, sessions.cxo)).json.hub.homePanels;
const ok = (result) => assert.equal(result.status, 200, result.text);
await journey('H19 Home Panels: only signed heartbeats write the list; sync, old batches and bad reports cannot', async () => {
  const current = await prisma.hubInstallation.findUniqueOrThrow({ where: { id: ids.online } });
  const streamId = crypto.randomUUID(); await prisma.hubInstallation.update({ where: { id: ids.online }, data: { syncStreamId: streamId } }); const cursor = Number(current.syncAcceptedSequence);
  const sync = (homePanels) => signed('/api/hub-agent/v2/sync', { schemaVersion: 1, hubInstallationId: ids.online, streamId, fromSequence: cursor + 1, toSequence: cursor, events: [], queueDepth: 0, acknowledgedCloudRevision: 0, runtime: runtime(homePanels), sentAt: new Date().toISOString() });
  const names = async () => (await shown()).panels.map((panel) => panel.name);
  ok(await heartbeat(report('Hall A'))); assert.deepEqual(await names(), ['Hall A']);
  ok(await sync(undefined)); assert.deepEqual(await names(), ['Hall A'], 'an ordinary sync keeps it');
  ok(await sync(report('Old batch'))); assert.deepEqual(await names(), ['Hall A'], 'a sync cannot bring an old list back');
  for (let round = 0; round < 12; round += 1) {
    const results = await Promise.all([sync(report('Old batch')), heartbeat(report(`Round ${round}`)), sync(undefined)]);
    ok(results[1]); assert.deepEqual(await names(), [`Round ${round}`], `sync and heartbeat together, round ${round}`);
  }
  ok(await heartbeat({ schemaVersion: 1, panels: [{ name: 'broken' }] })); assert.equal((await shown()).report, 'UNREADABLE', 'the heartbeat still counts');
  ok(await heartbeat(report())); assert.deepEqual(await shown(), { report: 'REPORTED', lastKnown: false, panels: [] });
  ok(await heartbeat(report('Hall A'))); ok(await heartbeat(undefined)); assert.equal((await shown()).report, 'NOT_REPORTED', 'an older Hub version clears it');
});
await journey('H20 Home Panels: only the Home\'s current Hub, under its active identity, may write the list or have it shown', async () => {
  const online = { where: { id: ids.online } }; const home = { where: { id: ids.homeAlder } };
  const before = await prisma.hubInstallation.findUniqueOrThrow(online);
  const stored = async () => JSON.stringify((await prisma.hubInstallation.findUniqueOrThrow(online)).capabilitySummary.homePanels);
  const hidden = async (label) => { const view = await shown(); assert.equal(view.report, 'NOT_APPLICABLE', label); assert.deepEqual(view.panels, [], label); };
  ok(await heartbeat(report('Kept'))); const kept = await stored();

  // Says nothing about panels at all: the list stays, and ages.
  ok(await signed('/api/hub-agent/v2/heartbeat', {})); assert.equal(await stored(), kept, 'a heartbeat without capabilities changes nothing');

  await prisma.home.update({ ...home, data: { activeHubInstallationId: null } });
  await prisma.hubInstallation.update({ ...online, data: { lastSeenAt: new Date(Date.now() - 3_600_000) } });
  ok(await heartbeat(report('Unlinked'))); assert.equal(await stored(), kept, 'a refused list does not erase the stored one');
  ok(await heartbeat(undefined)); assert.equal(await stored(), kept, 'nor may that Hub clear it');
  const unlinked = await prisma.hubInstallation.findUniqueOrThrow(online);
  assert.ok(Date.now() - unlinked.lastSeenAt.getTime() < 60_000, 'it still counts as alive'); assert.ok(!JSON.stringify(unlinked.capabilitySummary).includes('Unlinked'));
  await hidden('not the Hub this Home uses');
  await prisma.home.update({ ...home, data: { activeHubInstallationId: ids.online } });

  assert.deepEqual((await shown()).panels.map((panel) => panel.name), ['Kept'], 'back in use, the stored list is shown again');
  for (const change of [{ lifecycleStatus: 'REPLACED' }, { cleanupState: 'WAITING_FOR_FULL_HOME_DEREGISTRATION' }]) {
    await prisma.hubInstallation.update({ ...online, data: change }); await hidden(JSON.stringify(change));
    const denied = await heartbeat(report('Too late')); assert.equal(await stored(), kept, `${JSON.stringify(change)} ${denied.status}`);
    await prisma.hubInstallation.update({ ...online, data: { lifecycleStatus: before.lifecycleStatus, cleanupState: before.cleanupState } });
  }
  const identity = { where: { id: before.manufacturingIdentityId } };
  ok(await heartbeat(report('Kept'))); await prisma.hubManufacturingIdentity.update({ ...identity, data: { status: 'REVOKED' } });
  await hidden('a revoked identity'); assert.notEqual((await heartbeat(report('Revoked'))).status, 200);
  await prisma.hubManufacturingIdentity.update({ ...identity, data: { status: 'ACTIVE', identityGeneration: 2 } });
  assert.deepEqual((await shown()).panels, [], 'nothing from the earlier identity'); await prisma.hubManufacturingIdentity.update({ ...identity, data: { identityGeneration: 1 } });
  ok(await heartbeat(report('Hall A'))); assert.deepEqual((await shown()).panels.map((panel) => panel.name), ['Hall A']);
});
await journey('H21 Home Panels: homeowners, tenants, the Hub relay, the phone sign-in and Alexa are never told', async () => {
  const secret = { panelId: `panel:${crypto.randomUUID()}`, name: 'ZZ-PANEL-CANARY', reportedVersion: '9876.5.4', carriedVersion: '9876.5.5' };
  const clean = (label, text) => { for (const word of ['homePanel', 'carriedVersion', 'reportedVersion', ...Object.values(secret)]) assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `${label} gives away ${word}`); };
  ok(await heartbeat({ schemaVersion: 1, panels: [{ ...secret, state: 'connected', lastSeenAt: new Date().toISOString() }] }));
  assert.ok((await detail(ids.online, sessions.cxo)).text.includes(secret.name), 'staff do see it, so the search below can fail');

  const hour = (n) => new Date(Date.now() + n * 3_600_000); const secretToken = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
  const person = async (username) => {
    const account = await prisma.customerAccount.update({ where: { usernameNormalized: username }, data: { emailVerifiedAt: new Date(), status: 'ACTIVE', mustChangePassword: false, usernameSelectionRequired: false } });
    await prisma.policyAcceptance.create({ data: { customerAccountId: account.id, policyKind: 'DINODIA_NATIVE', policyVersion: 'fixture-policy' } });
    const pem = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const phone = await prisma.trustedDevice.create({ data: { customerAccountId: account.id, deviceInstallationId: crypto.randomUUID(), publicKey: pem, publicKeyThumbprint: sha(pem), deviceName: 'Fixture phone' } });
    const refreshToken = secretToken('dno-customer-session-');
    await prisma.customerSession.create({ data: { customerAccountId: account.id, trustedDeviceId: phone.id, refreshTokenHash: sha(refreshToken), securityVersion: account.securityVersion, trustedDeviceSessionVersion: phone.sessionVersion, expiresAt: hour(24) } });
    const session = await fetch(`${base}/api/v2/mobile/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken }) });
    const text = await session.text(); assert.equal(session.status, 200, text); clean(`${username} phone sign-in`, text);
    const token = /dno-customer-access-[A-Za-z0-9_-]+/.exec(text)[0];
    const call = async (route, { home = ids.homeAlder, body } = {}) => {
      const response = await fetch(`${base}/api/v2/${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'x-dinodia-home-id': home, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: response.status, text: await response.text() };
    };
    return { account, token, call };
  };
  const allowed = (label, result) => { assert.equal(result.status, 200, `${label}: ${result.status} ${result.text.slice(0, 300)}`); clean(label, result.text); return JSON.parse(result.text); };
  const refused = (label, result) => { assert.ok(result.status >= 400 && result.status < 500, `${label}: ${result.status}`); clean(label, result.text); };
  const H = `homes/${ids.homeAlder}`; const other = (await prisma.home.findFirstOrThrow({ where: { city: 'City-BIRCH' } })).id;
  const lounge = await prisma.area.findFirstOrThrow({ where: { homeId: ids.homeAlder, originalName: 'Lounge' } });
  const light = await prisma.nativeDevice.findFirstOrThrow({ where: { hubInstallationId: ids.online, osDeviceId: 'inv-light-1' } });
  const descriptorDigest = sha('fixture-light');
  const control = { schemaVersion: 1, deviceId: light.id, surfaceId: 'lighting', controlId: 'power', label: 'Power', group: 'Power', sortOrder: 0, valueType: 'boolean', interactionKind: 'toggle', semanticRole: 'power', readable: true, writable: true,
    automatable: true, observable: true, idempotency: 'set_value', confirmationPolicy: 'none', riskLevel: 'normal', stepUpPolicy: 'none', catalogRevision: 1, expectedReportingIntervalSeconds: 60, maxStateValiditySeconds: 420, constraints: null, unsupportedReason: null };
  await prisma.nativeDevice.update({ where: { id: light.id }, data: { descriptorRevision: 1, descriptorDigest, capabilitySummary: { controlCatalog: { revision: 1, descriptorDigest, controls: [control] } }, assignments: { create: { areaId: lounge.id, homeId: ids.homeAlder, source: 'fixture' } } } });
  await prisma.hubInstallation.update({ where: { id: ids.online }, data: { reservedHostname: 'inv-current-online.secret-host.invalid' } });

  const owner = await person('inv-owner');
  for (const route of ['homeowner-context', 'hub-status', 'tenants', `devices/${light.id}/information`]) {
    allowed(`owner ${route}`, await owner.call(`${H}/${route}`));
    refused(`owner ${route}, another Home`, await owner.call(`homes/${other}/${route}`, { home: other }));
  }
  const tenant = await person('inv-tenant');
  const membership = await prisma.homeMembership.findFirstOrThrow({ where: { customerAccountId: tenant.account.id, homeId: ids.homeAlder } });
  await prisma.tenantAreaGrant.create({ data: { membershipId: membership.id, areaId: lounge.id, homeId: ids.homeAlder } });
  refused('tenant hub-status', await tenant.call(`${H}/hub-status`));
  allowed('tenant device context', await tenant.call(`${H}/tenant-device-context`));
  refused('tenant device context, another Home', await tenant.call(`homes/${other}/tenant-device-context`, { home: other }));
  const relay = (homeId) => signed('/api/hub-agent/v2/tenant-device-context', { schemaVersion: 'dinodia.v1', homeId, membershipId: membership.id, accountAccessToken: tenant.token });
  allowed('the Hub relay', await relay(ids.homeAlder)); refused('the Hub relay, another Home', await relay(other));

  const link = await prisma.alexaNativeLink.create({ data: { customerAccountId: tenant.account.id, providerSubjectHash: sha('fixture-alexa'), encryptionKeyVersion: 1 } });
  const family = await prisma.alexaOAuthTokenFamily.create({ data: { linkId: link.id, absoluteExpiresAt: hour(48), inactivityExpiresAt: hour(24) } });
  const alexaToken = secretToken('dno-alexa-access-');
  await prisma.alexaOAuthAccessToken.create({ data: { familyId: family.id, tokenHash: sha(alexaToken), expiresAt: hour(1) } });
  await prisma.alexaNativeHomeScope.create({ data: { linkId: link.id, homeId: ids.homeAlder, membershipId: membership.id, areaIds: [lounge.id], areaSelections: { create: { areaId: lounge.id } } } });
  const alexa = async (route, body, token = alexaToken) => { const response = await fetch(`${base}/api/v2/alexa/${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: response.status, text: await response.text() }; };
  const found = allowed('Alexa discovery', await alexa('discovery')); assert.equal(found.endpoints.length, 1, 'one light to ask about');
  refused('Alexa discovery, wrong token', await alexa('discovery', undefined, secretToken('dno-alexa-access-')));
  const endpointId = found.endpoints[0].endpointId;
  // A stand-in Hub for the two Alexa calls that ask one.
  const asked = [];
  const standIn = createServer(async (request, response) => {
    request.resume(); asked.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url.endsWith('/state') ? { schemaVersion: 'dinodia.v1', endpointId, homeId: ids.homeAlder, membershipId: membership.id, deviceId: light.osDeviceId, descriptorRevision: 1,
      states: [{ controlId: 'power', value: true, quality: 'fresh', revision: 1, observedAt: new Date().toISOString(), validUntil: hour(1).toISOString() }] } : { status: 'succeeded' }));
  });
  await new Promise((resolve, reject) => standIn.once('error', reject).listen(3613, '127.0.0.1', resolve));
  try {
    const directive = (namespace, name, token = alexaToken) => ({ directive: { header: { namespace, name, messageId: crypto.randomUUID(), correlationToken: 'fixture', payloadVersion: '3' }, endpoint: { scope: { type: 'BearerToken', token }, endpointId, cookie: {} }, payload: {} } });
    const reply = (label, result, name) => assert.equal(allowed(label, result).event.header.name, name, `${label}: ${result.text.slice(0, 300)}`);
    reply('Alexa state', await alexa('report-state', directive('Alexa', 'ReportState')), 'StateReport');
    reply('Alexa command', await alexa('directives', directive('Alexa.PowerController', 'TurnOn')), 'Response');
    const stranger = secretToken('dno-alexa-access-');
    reply('Alexa state, wrong token', await alexa('report-state', directive('Alexa', 'ReportState', stranger)), 'ErrorResponse');
    reply('Alexa command, wrong token', await alexa('directives', directive('Alexa.PowerController', 'TurnOn', stranger)), 'ErrorResponse');
  } finally { standIn.close(); }
  assert.deepEqual(asked, ['/api/dinodia/v1/alexa/state', '/api/dinodia/v1/alexa/commands']);
  const scope = { homeMembershipId: membership.id, areaIds: [lounge.id], expectedLinkRevision: 1, expectedScopeRevision: 1 };
  allowed('Alexa rooms', await tenant.call('alexa/home-scope', { body: scope })); refused('Alexa rooms, another Home', await tenant.call('alexa/home-scope', { home: other, body: scope }));
  assert.equal(allowed('Alexa link', await tenant.call('alexa/link-status')).homes.length, 1);
  assert.equal(allowed('Alexa link, the owner', await owner.call('alexa/link-status')).homes.length, 0);
});

await prisma.$disconnect();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} journeys passed`);
fs.writeFileSync(path.join(stateDir, 'hub-inventory-journey-results.json'), JSON.stringify({ ranAt: new Date().toISOString(), head: process.env.INVENTORY_HEAD ?? null, results, evidence }, null, 2));
process.exit(failed.length ? 1 : 0);
