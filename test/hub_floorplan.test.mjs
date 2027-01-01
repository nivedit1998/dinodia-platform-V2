import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), ts = require('typescript');
const load = (file, modules) => {
  const module = { exports: {} }, output = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', output)((id) => modules[id] || require(id), module, module.exports);
  return module.exports;
};
const hub = { installation: { id: 'hub', homeId: 'home' }, identity: { id: 'identity', serialNumber: 'serial', identityGeneration: 1 } };
function fixture({ installation = {}, home = {}, identity = { id: 'identity' }, broken, slow } = {}) {
  let planReads = 0, queries = 0;
  const tx = {
    hubInstallation: { findUnique: async () => ({ id: 'hub', homeId: 'home', manufacturingIdentityId: 'identity', serialNumberSnapshot: 'serial', state: 'ACTIVE', lifecycleStatus: 'ACTIVE', ...installation }) },
    home: { findUnique: async () => ({ lifecycle: 'ACTIVE', installationStatus: 'COMPLETE', activeHubInstallationId: 'hub', ...home }) },
    hubManufacturingIdentity: { findFirst: async () => identity }, homeMembership: { count: async () => 0 },
    homeDocument: { findUnique: async () => { planReads++; if (broken) throw new Error('database'); return { revision: 3, document: null }; } },
    area: { findMany: async () => [{ id: 'p1', osAreaId: 'area:b' }, { id: 'p2', osAreaId: 'area:a' }] },
  };
  const version = async () => { queries++; if (broken) throw new Error('database'); return slow ? new Promise(() => {}) : home.activeHubInstallationId ? [] : [{ version: 'a'.repeat(64) }]; };
  tx.$queryRaw = version;
  const api = load('src/lib/hubFloorplan.ts', {
    '@prisma/client': require('../src/generated/prisma'), './prisma': { prisma: { $transaction: (run) => run(tx), $queryRaw: version } },
    './homeFloorplan': load('src/lib/homeFloorplan.ts', {}), './nativeInstallationSyncMode': load('src/lib/nativeInstallationSyncMode.ts', {}),
    './stage1Crypto': { sha256: (text) => require('node:crypto').createHash('sha256').update(text).digest('hex') },
  });
  return { ...api, reads: () => planReads, queries: () => queries };
}
test('the hint is the version that comes with the plan, costs one query, and only literal true asks for it', async () => {
  const f = fixture(), plan = await f.readHubFloorplan(hub, {});
  assert.deepEqual(plan.floors[0].areas.map((room) => room.areaId), ['area:a', 'area:b']);
  assert.match(plan.floorplanDigest, /^[0-9a-f]{64}$/);
  const before = f.queries(), reads = f.reads(); assert.deepEqual(await f.floorplanHint(hub), { floorplanVersion: plan.floorplanVersion });
  assert.equal(f.queries() - before, 1); assert.equal(f.reads(), reads, 'the plan itself is not read');
  for (const value of ['true', 1, {}, false, undefined]) assert.equal(f.asksForFloorplanVersion({ homePanelFloorplanV1: value }), false);
  assert.equal(f.asksForFloorplanVersion({ homePanelFloorplanV1: true }), true);
});
test('without current authority the plan is not even read', async () => {
  for (const [name, change] of Object.entries({
    'another identity bound': { installation: { manufacturingIdentityId: 'new' } }, 'identity revoked': { identity: null },
    'another serial': { installation: { serialNumberSnapshot: 'x' } }, 'moved to another Home': { installation: { homeId: 'other' } },
    'replaced': { installation: { lifecycleStatus: 'REPLACED' } }, 'superseded': { home: { activeHubInstallationId: 'newer' } },
    'deregistered': { home: { lifecycle: 'WAITING_FOR_HUB_CLEANUP' } }, 'still installing': { home: { installationStatus: 'IN_PROGRESS' } },
    'claimable': { home: { lifecycle: 'CLAIMABLE' } },
  })) { const f = fixture(change); assert.equal(await f.readHubFloorplan(hub, {}), null, name); assert.equal(f.reads(), 0, name); }
});
test('a Hub that is no longer the active one gets no hint', async () => assert.deepEqual(await fixture({ home: { activeHubInstallationId: 'newer' } }).floorplanHint(hub), {}));
test('a failed or stuck read leaves the hint out', async () => {
  assert.deepEqual(await fixture({ broken: true }).floorplanHint(hub), {});
  const started = Date.now(); assert.deepEqual(await fixture({ slow: true }).floorplanHint(hub), {}); assert.ok(Date.now() - started < 4000);
});
test('a body is refused as soon as it is too long, even with no declared length', async () => {
  class AuthError extends Error { constructor(status) { super(); this.status = status; } }
  const { readBoundedText } = load('src/lib/boundedBody.ts', { './stage1Auth': { Stage1AuthError: AuthError } });
  let sent = 0; const endless = new ReadableStream({ pull(c) { sent++; c.enqueue(new Uint8Array(1024)); } });
  await assert.rejects(readBoundedText(new Request('http://x', { method: 'POST', body: endless, duplex: 'half' }), 4096), { status: 413 }); assert.ok(sent < 10);
  await assert.rejects(readBoundedText(new Request('http://x', { method: 'POST', body: new Uint8Array([255]) }), 4096), { status: 400 });
  assert.equal(await readBoundedText(new Request('http://x', { method: 'POST', body: 'é' }), 4096), 'é');
});
