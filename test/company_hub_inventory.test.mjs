import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = process.cwd();
const require = createRequire(import.meta.url);
const ts = require('typescript');
async function loadTs(file) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const core = await loadTs('src/lib/companyHubInventoryCore.ts');
const version = await loadTs('src/lib/hubOsVersion.ts');
const view = await loadTs('src/app/_staff/hubInventoryView.ts');

test('only CXO may view the inventory; other staff roles and missing roles are refused', () => {
  assert.deepEqual([...core.HUB_INVENTORY_ROLES], ['CXO']);
  assert.equal(core.canViewHubInventory('CXO'), true);
  for (const role of ['SENIOR_OPERATIONS_MANAGER', 'INSTALLER', 'SENIOR_CUSTOMER_SUPPORT', '', null, undefined, 'cxo']) assert.equal(core.canViewHubInventory(role), false, String(role));
});

test('query parsing applies safe defaults and rejects hostile or unbounded input', () => {
  const ok = core.parseHubInventoryQuery(new URLSearchParams());
  assert.deepEqual(ok.value, { q: '', lifecycle: 'current', online: 'all', page: 1, pageSize: 25 });
  const spaced = core.parseHubInventoryQuery(new URLSearchParams({ q: '  hub \u0000 one  ', page: '3', pageSize: '50', lifecycle: 'all', online: 'never' }));
  assert.equal(spaced.value.q, 'hub one'); assert.equal(spaced.value.page, 3);
  for (const bad of [{ q: 'x'.repeat(65) }, { lifecycle: 'everything' }, { online: 'maybe' }, { page: '0' }, { page: '-1' }, { page: '2001' }, { page: '1e3' }, { page: 'x' }, { pageSize: '0' }, { pageSize: '51' }, { pageSize: '1000000' }]) {
    assert.equal(core.parseHubInventoryQuery(new URLSearchParams(bad)).ok, false, JSON.stringify(bad));
  }
  assert.equal(core.parseHubInventoryQuery(new URLSearchParams({ q: 'x'.repeat(64) })).ok, true);
});

test('online state uses the shared 420 second heartbeat window and treats missing as never reported', () => {
  const now = Date.parse('2026-11-22T12:00:00Z');
  assert.equal(core.HUB_ONLINE_WINDOW_MS, 420_000);
  assert.equal(core.onlineStateFor(null, now), 'NEVER');
  assert.equal(core.onlineStateFor(new Date(now - 420_000), now), 'ONLINE');
  assert.equal(core.onlineStateFor(new Date(now - 420_001), now), 'OFFLINE');
  assert.equal(core.onlineStateFor(new Date(now + 5_000), now), 'ONLINE');
  assert.match(read('src/app/api/installer/home-support/homes/[homeId]/os-access/status/route.ts'), /420_000/, 'matches the Assigned Work threshold');
});

test('lifecycle separates current, installing, pending replacement, replaced, revoked and unlinked', () => {
  const d = (lifecycleStatus, activeForHome, replacesHubInstallationId = null) => core.describeLifecycle({ lifecycleStatus, activeForHome, replacesHubInstallationId });
  assert.equal(d('ACTIVE', true).key, 'CURRENT');
  assert.equal(d('ACTIVE', false).key, 'UNLINKED');
  assert.equal(d('PENDING', false).key, 'INSTALLING');
  assert.equal(d('PENDING', false, 'old-hub').key, 'PENDING_REPLACEMENT');
  assert.equal(d('REPLACED', false).key, 'REPLACED');
  assert.equal(d('REVOKED', false).key, 'REVOKED');
  assert.equal(d('ACTIVE', true).homeAreasApply, true);
  for (const state of [d('ACTIVE', false), d('REPLACED', false), d('REVOKED', false)]) assert.equal(state.homeAreasApply, false);
});

test('an update report describes an attempt and never the installed version', () => {
  const base = { trustState: 'READY', reportedAt: null, attemptId: null, releaseId: null, resultCode: null };
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'unavailable' }), 'NO_REPORT');
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'idle' }), 'IDLE');
  for (const phase of ['downloading', 'verifying', 'staged', 'maintenance', 'activating', 'health_check']) assert.equal(core.classifyUpdateReport({ ...base, phase }), 'IN_PROGRESS');
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'active', releaseId: 'r' }), 'COMPLETED');
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'failed', releaseId: 'r' }), 'FAILED');
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'rolled_back' }), 'ROLLED_BACK');
  assert.equal(core.classifyUpdateReport({ ...base, phase: 'something-new' }), 'NO_REPORT');
  const source = read('src/lib/companyHubInventory.ts');
  assert.doesNotMatch(source, /formatHubOsVersion\([^)]*(updateReleaseId|attemptedReleaseId|releaseId)/, 'installed version never comes from a release id');
  assert.match(source, /formatHubOsVersion\(row\.activeReleaseVersion\)/);
});

test('the shared OS formatter maps 2.0.2 to Dinodia OS 1.0.1 and keeps the internal value', () => {
  assert.deepEqual({ ...version.formatHubOsVersion('2.0.2') }, { display: 'Dinodia OS 1.0.1', internal: '2.0.2', mapped: true, reported: true });
  assert.equal(version.formatHubOsVersion('2.0.1').display, 'Dinodia OS 1.0');
  assert.deepEqual({ ...version.formatHubOsVersion('2.0.0') }, { display: '2.0.0', internal: '2.0.0', mapped: false, reported: true });
  for (const missing of [null, undefined, '', '   ']) assert.deepEqual({ ...version.formatHubOsVersion(missing) }, { display: 'Unknown', internal: null, mapped: false, reported: false });
  assert.equal(version.formatHubOsVersion('constructor').display, 'constructor', 'prototype keys are not versions');
  // Assigned Work and Fleet use the one module.
  assert.match(read('src/app/installer/_work/HubHealth.tsx'), /formatHubOsVersion/);
  assert.doesNotMatch(read('src/app/installer/_work/HubHealth.tsx'), /"Dinodia OS 1\.0\.1"/);
  assert.match(read('src/lib/companyHubInventory.ts'), /from '\.\/hubOsVersion'/);
});

test('both routes enforce the CXO role on the server and return private no-store responses', () => {
  for (const file of ['src/app/api/company/hubs/route.ts', 'src/app/api/company/hubs/[hubId]/route.ts']) {
    const source = read(file);
    assert.match(source, /requireEmployee\(request, \[\.\.\.HUB_INVENTORY_ROLES\]\)/, file);
    assert.match(source, /private, no-store/, file);
    assert.doesNotMatch(source, /searchParams\.get\('(role|company|homeId|companyId)'\)/, 'no browser-supplied authority');
    assert.doesNotMatch(source, /export async function (POST|PUT|PATCH|DELETE)/, 'read-only');
  }
  const detail = read('src/app/api/company/hubs/[hubId]/route.ts');
  assert.doesNotMatch(detail, /companyOperationalWorkItem|supportTicket|workflowId/, 'no assignment or ticket gate');
});

test('the data layer never selects or returns credentials, access URLs, tenant data or addresses', () => {
  const source = read('src/lib/companyHubInventory.ts');
  for (const forbidden of ['baseUrl', 'cloudUrl', 'cloudflare', 'lanEndpoint', 'lanTls', 'Credential', 'permanentResolver', 'addressLine', 'postcode', 'customerAccount', 'ownerMembership', 'email']) {
    const selectLines = source.split('\n').filter((line) => /select|true/.test(line) && !/^\s*(\/\/|\*)/.test(line));
    assert.ok(!selectLines.some((line) => line.includes(`${forbidden}: true`)), `${forbidden} must not be selected`);
  }
  assert.match(source, /ownerMembershipId" IS NULL/);
  assert.match(source, /managementClass" = 'PROPERTY_DEVICE'/);
  assert.match(source, /IN \('INSTALLED', 'VIEW_ONLY'\)/);
  assert.match(source, /"retiredAt" IS NULL/);
  assert.match(source, /h\."homeId" = d\."homeId"/, 'devices are only counted for the Hub\'s own Home');
  assert.doesNotMatch(source, /analyticsCategory/, 'category-free property devices count');
});

test('search text is matched literally: LIKE wildcards and the escape character are escaped', () => {
  const source = read('src/lib/companyHubInventory.ts');
  assert.match(source, /replace\(\/\[\\\\%_\]\/g/);
  assert.doesNotMatch(source, /contains: text/, 'raw search text never reaches a LIKE pattern');
});

test('list work is bounded: stable order, capped page, one aggregate per count, no per-row queries', () => {
  const source = read('src/lib/companyHubInventory.ts');
  assert.match(source, /orderBy: \[\{ serialNumberSnapshot: 'asc' \}, \{ id: 'asc' \}\]/);
  assert.match(source, /take: query\.pageSize/);
  assert.equal((source.match(/\$queryRaw/g) ?? []).length >= 2, true);
  assert.doesNotMatch(source, /rows\.map\(async|for \(const row of rows\)[^]*await/, 'no per-Hub query loop');
  assert.equal(core.HUB_INVENTORY_MAX_PAGE_SIZE, 50);
});

test('navigation and Overview use one role predicate and the page does not poll', () => {
  assert.match(read('src/app/_staff/StaffShell.tsx'), /label: "Hubs"[^\n]*canViewHubInventory\(role\)/);
  assert.match(read('src/app/installer/overview/page.tsx'), /canViewHubInventory\(role\)/);
  for (const file of ['src/app/installer/hubs/HubsClient.tsx', 'src/app/installer/hubs/[hubId]/HubDetailClient.tsx']) {
    const source = read(file);
    assert.doesNotMatch(source, /setInterval|setTimeout|refetchInterval/, `${file} has no background polling`);
    assert.doesNotMatch(source, /baseUrl|cloudUrl|lanEndpoint/, `${file} shows no access URLs`);
  }
});

test('the view keeps online, sync and update separate and only carries safe list keys', () => {
  assert.equal(view.onlineLabel('NEVER'), 'Never reported');
  assert.equal(view.onlineTone('OFFLINE'), 'danger');
  assert.equal(view.updateStatusLabel('FAILED'), 'Update failed');
  assert.equal(view.countLabel(null, 'device'), 'Not applicable');
  assert.equal(view.countLabel(1, 'device'), '1 device');
  assert.equal(view.listQueryFrom(new URLSearchParams({ q: 'abc', lifecycle: 'all', page: '2', evil: '1', online: 'x'.repeat(200) })), 'q=abc&lifecycle=all&page=2');
  assert.equal(view.listQueryFrom(new URLSearchParams({ q: '<script>' })), '');
});

const urgentCare = await loadTs('src/lib/urgentCareCore.ts');

test('Urgent Care puts offline Hubs first and sorts Hub names numerically within a status', () => {
  const homes = [
    { state: 'ONLINE', reference: 'din-home-1' },
    { state: 'OFFLINE', reference: 'din-home-12' },
    { state: 'NEVER', reference: 'din-home-5' },
    { state: 'OFFLINE', reference: 'din-home-2' },
  ];
  assert.deepEqual(homes.sort(urgentCare.compareHubPriority).map(home => home.reference),
    ['din-home-2', 'din-home-12', 'din-home-5', 'din-home-1']);
});

test('Urgent Care counts low batteries, including zero, and treats unknown state separately', () => {
  const devices = [
    { state: 'ONLINE', battery: 0 }, { state: 'ONLINE', battery: 30 },
    { state: 'OFFLINE', battery: 29 }, { state: 'UNKNOWN', battery: null },
  ];
  assert.deepEqual(urgentCare.summarizeDevices(devices), { total: 4, online: 2, offline: 1, unknown: 1, lowBattery: 2 });
  assert.equal(urgentCare.batteryPercentage({ batteryReading: { percent: 0 } }), 0);
  for (const invalid of [null, '25', -1, 101, Infinity, NaN]) {
    assert.equal(urgentCare.batteryPercentage({ batteryReading: { percent: invalid } }), null);
  }
});

test('Urgent Care authorizes the fleet role before reading and sends private responses', () => {
  const route = read('src/app/api/company/urgent-care/route.ts');
  assert.match(route, /await requireEmployee\(request, \[\.\.\.HUB_INVENTORY_ROLES\]\);[\s\S]*await getUrgentCare\(\)/);
  assert.match(route, /private, no-store/);
});

test('Urgent Care uses the timestamp attached to the battery sample and preserves unknowns', () => {
  const observedAt = '2026-12-22T10:45:00.000Z';
  assert.equal(urgentCare.batteryReportedAt({ batteryReading: { percent: 0, observedAt } }), observedAt);
  assert.equal(urgentCare.batteryReportedAt({ batteryReading: { percent: 90 } }), null);
  assert.equal(urgentCare.batteryReportedAt({ batteryReading: { percent: 90, observedAt: 'invalid' } }), null);
  assert.equal(urgentCare.batteryReportedAt({ batteryReading: { percent: null, observedAt } }), null);
});
