import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');
const loadTs = async (file) => import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText).toString('base64')}`);
const lib = await loadTs('src/lib/homePanelReport.ts');
const words = await loadTs('src/app/_staff/homePanelView.ts');
const now = new Date('2027-01-01T12:00:00.000Z'), at = now.getTime();
const id = (n) => `panel:00000000-0000-4000-8000-00000000000${n}`;
const panel = (change = {}) => ({ panelId: id(1), name: 'Hallway', reportedVersion: '1.0.1', state: 'connected', lastSeenAt: '2027-01-01T11:59:50.000Z', carriedVersion: '1.0.1', ...change });
const report = (...panels) => ({ schemaVersion: 1, panels });
const accepted = (value, generation = 1) => { const c = { syncV2: true, ...(value === undefined ? {} : { homePanels: value }) }; lib.acceptHomePanels(c, generation, now); return c; };
const hub = (value, change = {}) => ({ capabilitySummary: accepted(value), manufacturingIdentity: { identityGeneration: 1, status: 'ACTIVE' }, isHomesActiveHub: true, lastSeenAt: now, lifecycleStatus: 'ACTIVE', cleanupState: null, ...change });
const view = (value, change, time = at, names = true) => lib.viewHomePanels(hub(value, change), time, names);

test('only the agreed shape is accepted', () => {
  assert.equal(lib.parseHomePanels(report(panel()), at).length, 1);
  assert.deepEqual(lib.parseHomePanels(report(), at), []);
  assert.equal(lib.parseHomePanels(report(...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => panel({ panelId: id(n) }))), at).length, 8);
  for (const bad of [null, [], {}, { schemaVersion: 2, panels: [] }, { ...report(), extra: 1 }, { schemaVersion: 1, panels: {} },
    report(...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => panel({ panelId: id(n) }))), report(panel(), panel()),
    ...[{ areaIds: [] }, { panelId: 'x' }, { name: '' }, { name: 'a\u202eb' }, { name: 'a\nb' }, { name: 'x'.repeat(161) }, { name: 1 }, { reportedVersion: '1.0' }, { reportedVersion: '01.0.0' },
      { carriedVersion: '<b>' }, { state: 'broken' }, { lastSeenAt: 'yesterday' }, { lastSeenAt: '2027-01-01T13:00:00.000Z' },
      { lastSeenAt: '2026-02-30T10:00:00.000Z' }, { lastSeenAt: '2026-12-31T24:00:00.000Z' }, { lastSeenAt: '2027-01-01T11:59:50Z' }, { state: ['connected'] }, { state: { toString: 'connected' } },
      { panelId: 'panel:------------------------------------' }, { panelId: 'panel:00000000-0000-0000-0000-000000000001' }, { panelId: id(1).toUpperCase() }].map((change) => report(panel(change)))]) {
    assert.equal(lib.parseHomePanels(bad, at), null, JSON.stringify(bad));
  }
});
test('missing, unreadable, empty and old reports are four different answers', () => {
  assert.equal(view(undefined).report, 'NOT_REPORTED');
  assert.equal(view({ nonsense: true }).report, 'UNREADABLE');
  assert.deepEqual(view(report()), { report: 'REPORTED', lastKnown: false, panels: [] });
  assert.equal(view(report(panel()), {}, at + 420_001).lastKnown, true);
  assert.equal(view(report(panel()), { lastSeenAt: new Date(at + 420_001) }, at + 420_002).lastKnown, true, 'a newer heartbeat without panels does not refresh an old list');
  assert.deepEqual([undefined, { nonsense: true }, report(), report(panel())].map((value) => words.noPanelsText(view(value))), ['Not reported', 'Report could not be read', 'None', null]);
});
test('a raw value is never trusted on read, and other installations are not mixed', () => {
  assert.equal(lib.viewHomePanels({ ...hub(report(panel())), capabilitySummary: { homePanels: report(panel()) } }, at, true).report, 'NOT_REPORTED');
  assert.equal(view(report(panel()), { manufacturingIdentity: { identityGeneration: 2, status: 'ACTIVE' } }).report, 'NOT_REPORTED');
  for (const change of [{ lifecycleStatus: 'REPLACED' }, { lifecycleStatus: 'REVOKED' }, { lifecycleStatus: 'PENDING' }, { isHomesActiveHub: false }, { manufacturingIdentity: { identityGeneration: 1, status: 'REVOKED' } }, { cleanupState: 'WAITING_FOR_FULL_HOME_DEREGISTRATION' }]) assert.deepEqual(view(report(panel()), change), { report: 'NOT_APPLICABLE', lastKnown: false, panels: [] });
});
test('a sync body can neither add, change nor remove the list', () => {
  const stored = accepted(report(panel())).homePanels;
  assert.deepEqual(lib.keepHomePanels({ syncV2: true, homePanels: report() }, stored), { syncV2: true, homePanels: stored });
  assert.deepEqual(lib.keepHomePanels({ syncV2: true, homePanels: report(panel()) }, null), { syncV2: true });
});
test('software words compare numbers, and names stay out of the list view', () => {
  const say = (reportedVersion, carriedVersion) => words.panelSoftwareLabel(view(report(panel({ reportedVersion, carriedVersion }))).panels[0]);
  assert.equal(say('1.0.1', '1.0.1'), 'Up to date');
  assert.equal(say('1.0.9', '1.0.10'), 'Update waiting: 1.0.10');
  assert.equal(say('1.0.2', '1.0.1'), 'Newer than the Hub carries (1.0.1)');
  assert.equal(words.panelSoftwareLabel(view(report(panel({ carriedVersion: '1.0.2' }))).panels[0], true), 'Update was waiting: 1.0.2');
  assert.equal(say(null, '1.0.1'), 'Version not reported');
  assert.equal(say('1.0.1', null), 'The Hub carries no panel software');
  assert.equal(view(report(panel())).panels[0].name, 'Hallway');
  const text = JSON.stringify(view(report(panel()), {}, at, false));
  assert(!text.includes('Hallway') && !text.includes('panel:'));
});
test('only staff routes read the list', () => {
  const users = fs.readdirSync('src', { recursive: true }).filter((file) => /\.tsx?$/.test(file) && !file.includes('generated') && fs.readFileSync(`src/${file}`, 'utf8').includes('viewHomePanels')).sort();
  assert.deepEqual(users, ['app/api/company/support/tickets/route.ts', 'app/api/installer/home-support/homes/[homeId]/os-access/status/route.ts', 'lib/companyHubInventory.ts', 'lib/homePanelReport.ts']);
});
