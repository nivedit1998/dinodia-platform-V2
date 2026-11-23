import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = fs.readFileSync(path.join(process.cwd(), 'src/lib/nativeInstallationSyncMode.ts'), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } });
const mod = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
const { resolveNativeInstallationSyncMode: mode, FULL_HOME_CLEANUP_STATE: WAITING } = mod;

const base = { hubId: 'h', hubState: 'ACTIVE', hubLifecycleStatus: 'ACTIVE', cloudUrlVerifiedAt: new Date(0), remoteVerificationAt: new Date(0),
  homeId: 'home', homeLifecycle: 'WAITING_FOR_HUB_CLEANUP', installationStatus: 'COMPLETE', activeHubInstallationId: 'h',
  openAssignedInstallationWorkCount: 0, activeMembershipCount: 0, hubCleanupState: WAITING, now: new Date(1000) };

test('a deregistered Home with the waiting Hub state gets only the bounded cleanup mode', () => {
  assert.equal(mode(base), 'FULL_HOME_CLEANUP');
});

test('callers that do not pass the cleanup state keep UNAVAILABLE', () => {
  assert.equal(mode({ ...base, hubCleanupState: undefined }), 'UNAVAILABLE');
  assert.equal(mode({ ...base, hubCleanupState: null }), 'UNAVAILABLE');
});

test('cleanup mode requires every precondition', () => {
  for (const patch of [
    { hubCleanupState: 'ACKNOWLEDGED' }, { hubCleanupState: 'WAITING_FOR_TENANT_DEVICE_CLEANUP' },
    { activeMembershipCount: 1 }, { activeHubInstallationId: 'other' }, { hubState: 'PROVISIONED' },
    { hubLifecycleStatus: 'REVOKED' }, { installationStatus: 'IN_PROGRESS' },
  ]) assert.equal(mode({ ...base, ...patch }), 'UNAVAILABLE', JSON.stringify(patch));
});

test('other Home states never reach cleanup mode and existing modes are unchanged', () => {
  assert.equal(mode({ ...base, homeLifecycle: 'ACTIVE' }), 'ACTIVE');
  assert.equal(mode({ ...base, homeLifecycle: 'CLAIMABLE' }), 'INSTALLATION_BOOTSTRAP');
  assert.equal(mode({ ...base, homeLifecycle: 'RETIRED' }), 'UNAVAILABLE');
});
