import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), ts = require('typescript');

const loaded = { exports: {} };
new Function('require', 'module', 'exports', ts.transpileModule(fs.readFileSync('src/lib/hubUpdateLifecycle.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(require, loaded, loaded.exports);
const { activationUnresolved, withSupersession, reportedOutcome } = loaded.exports;

// Offers delivered before the lease time was recorded (every offer in Production on 13 Dec 2026).
// What happens to them after the migration decides whether Din Home 1 can take the next release.
const legacy = (sequence, attemptId, extra = {}) => ({ hubInstallationId: 'hub', sequence, state: 'REVOKED', mode: 'ACTIVATE', releaseId: `release-${sequence}`, releaseVersion: `2.0.${sequence}`,
  attemptId, expiresAt: new Date('2026-12-01T00:00:00Z'), lastOfferedAt: new Date('2026-12-01T00:00:00Z'), ...extra });
const hubReporting = (row, phase, code) => ({ updatePhase: phase, updateReleaseId: row.releaseId, updateAttemptId: row.attemptId, activeReleaseVersion: row.releaseVersion, updateResultCode: code,
  updateStatusAt: new Date('2026-12-14T01:00:00Z'), updateBusy: false, lastSuccessfulSyncAt: new Date('2026-12-14T01:05:00Z') });

test('a confirmed newer attempt releases every older legacy offer on the same Hub', () => {
  const older = legacy(4, 'attempt-d'), newest = legacy(6, 'attempt-f', { state: 'OFFERED' });
  const hub = hubReporting(newest, 'active', 'activated');
  assert.equal(activationUnresolved(older, hub), true, 'alone, its own result is no longer reported');
  assert.equal(reportedOutcome(newest, hub), 'CONFIRMED');
  const [row] = withSupersession([older], [{ hubInstallationId: 'hub', sequence: 6 }]);
  assert.equal(activationUnresolved(row, hub), false);
});

test('a failed or rolled-back newer attempt does NOT release them: that Hub stays blocked', () => {
  const older = legacy(4, 'attempt-d'), newest = legacy(6, 'attempt-f', { state: 'OFFERED' });
  for (const [phase, code] of [['failed', 'failed'], ['rolled_back', 'rolled_back']]) {
    const hub = hubReporting(newest, phase, code);
    assert.equal(activationUnresolved(newest, hub), false, 'the newer attempt itself is over');
    assert.equal(activationUnresolved(older, hub), true, 'a report about another attempt never clears this one');
  }
});
