import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), ts = require('typescript');
const load = (file, deps) => {
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText)((id) => deps[id] ?? require(id), loaded, loaded.exports);
  return loaded.exports;
};

test('the rollback build keeps signed updates off even when the deployment flag is on', async () => {
  const freeze = load('src/lib/hubUpdateFreeze.ts', {});
  const offers = load('src/lib/hubUpdateOffers.ts', { '@/lib/hubUpdateFreeze': freeze, '@/lib/stage1Auth': { Stage1AuthError: Error } });
  process.env.DINODIA_NATIVE_OTA_OFFERS_ENABLED = 'true';
  assert.equal(offers.otaOffersEnabled(), false);
  assert.equal(await offers.selectOfferForHub({}, { id: 'hub' }), null, 'no lease and no query');
  await assert.rejects(() => offers.createHubUpdateOffer({}, { id: 'a', role: 'CXO' }, {}), /hub_update_offers_disabled|403|503/);
});
