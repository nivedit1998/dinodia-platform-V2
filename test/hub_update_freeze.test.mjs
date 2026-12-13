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

test('the rollback build stays ready once the retirement migration has been applied', () => {
  const foundation = load('src/lib/foundation.ts', { './runtimeTarget.mjs': { runtimeTargetIsValid: () => true }, './buildIdentity.mjs': { safeBuildId: () => null } });
  const names = ['20261213010000_hub_update_offer_retirement', '20261122010000_hub_update_offers'];
  assert.equal(foundation.COMPATIBLE_ADDITIVE_MIGRATIONS[names[0]], '775790ad06051e14af95d30c5c32bc524c0c34a95cf323683d8d391256db0cb0');
  const applied = names.map((migration_name) => ({ migration_name, checksum: foundation.COMPATIBLE_ADDITIVE_MIGRATIONS[migration_name] }));
  assert.equal(foundation.isSchemaReady([...applied, { migration_name: foundation.REQUIRED_MIGRATION, checksum: 'b'.repeat(64) }], foundation.REQUIRED_MODEL_COUNT + 1, 'b'.repeat(64)), true);
});
