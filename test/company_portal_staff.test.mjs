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
const core = await loadTs('src/app/_staff/portalCore.ts');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('return destinations are limited to staff portal paths', () => {
  assert.equal(core.safeNextPath('/installer/home-support?ticketId=abc'), '/installer/home-support?ticketId=abc');
  assert.equal(core.safeNextPath('/installer'), '/installer');
  assert.equal(core.safeNextPath('/company/support/tickets'), '/company/support/tickets');
  for (const hostile of ['https://evil.example/installer', '//evil.example', '/\\evil.example', '/installer/../api/company/auth/session', 'javascript:alert(1)', '/company/login', '/api/health', '', '   ', null, undefined, '/installer\u0000', '/' + 'a'.repeat(700)]) {
    assert.equal(core.safeNextPath(hostile), '/installer', `must reject ${String(hostile).slice(0, 30)}`);
  }
  assert.equal(core.safeNextPath('/nope', ''), '');
});

test('login redirect keeps the place without leaking other URLs', () => {
  assert.equal(core.loginPathFor('/installer/provision?workflowId=w1', 'expired'), '/company/login?next=%2Finstaller%2Fprovision%3FworkflowId%3Dw1&reason=expired');
  assert.equal(core.loginPathFor('https://evil.example/x'), '/company/login');
  assert.equal(core.loginPathFor('/installer/home-support'), '/company/login?next=%2Finstaller%2Fhome-support');
});

test('failures are classified so expiry is never confused with connectivity', () => {
  assert.equal(core.classifyFailure(0, null), 'network');
  assert.equal(core.classifyFailure(401, 'recent_authentication_required'), 'reauth');
  assert.equal(core.classifyFailure(401, 'employee_session_invalid'), 'ended');
  assert.equal(core.classifyFailure(403, 'employee_role_denied'), 'forbidden');
  assert.equal(core.classifyFailure(404, null), 'not-found');
  assert.equal(core.classifyFailure(409, null), 'conflict');
  assert.equal(core.classifyFailure(429, null), 'rate-limited');
  assert.equal(core.classifyFailure(503, null), 'unavailable');
  assert.equal(core.classifyFailure(500, 'internal_error'), 'server');
  assert.equal(core.classifyFailure(400, 'work_reason_required'), 'validation');
});

test('API errors in both shapes are read, and server faults never show internals', () => {
  assert.deepEqual(core.readApiError({ ok: false, error: 'A reason is required', errorCode: 'work_reason_required' }), { message: 'A reason is required', code: 'work_reason_required' });
  assert.deepEqual(core.readApiError({ error: { message: 'Order is on hold', code: 'PLAQUE_BLOCKED' } }), { message: 'Order is on hold', code: 'PLAQUE_BLOCKED' });
  assert.deepEqual(core.readApiError(null), { message: '', code: null });
  assert.match(core.friendlyMessage('server', 'Request could not be completed', 'internal_error', 'x'), /Nothing was confirmed|Something went wrong/);
  assert.match(core.friendlyMessage('network', '', null, 'x'), /Nothing was confirmed/);
  assert.match(core.friendlyMessage('reauth', '', 'recent_authentication_required', 'x'), /confirm your password/i);
  assert.equal(core.friendlyMessage('validation', 'A reason is required', 'work_reason_required', 'x'), 'A reason is required');
  assert.equal(core.friendlyMessage('validation', '', null, 'Fallback text'), 'Fallback text');
});

test('next step explains what to do for each hub state', () => {
  const base = { homeId: 'h', hubInstallationId: 'hub', state: 'ASSIGNED' };
  assert.match(core.nextStepFor({ ...base, homeId: null, hubInstallationId: null }).headline, /Provision/);
  assert.equal(core.nextStepFor({ ...base, hubInstallation: { secureVerified: false, reachability: 'STALE', localUrl: null, localState: 'STALE', remoteAccess: { state: 'UNCONFIGURED', retryAvailableLocally: false } } }).headline, 'Reserve the secure endpoint');
  assert.match(core.nextStepFor({ ...base, hubInstallation: { secureVerified: true, reachability: 'STALE', localUrl: null, localState: 'STALE', remoteAccess: { state: 'READY', retryAvailableLocally: false } } }).headline, /not checked in/);
  assert.equal(core.nextStepFor({ ...base, hubInstallation: { secureVerified: true, reachability: 'RECENT', localUrl: null, localState: 'STALE', remoteAccess: { state: 'READY', retryAvailableLocally: false } } }).tone, 'success');
  const recovery = core.nextStepFor({ ...base, hubInstallation: { secureVerified: true, reachability: 'RECENT', localUrl: 'http://x', localState: 'CURRENT', remoteAccess: { state: 'RECONNECT_REQUIRED', retryAvailableLocally: true } } });
  assert.equal(recovery.tone, 'warning');
  assert.match(recovery.detail, /Home network/);
  assert.match(core.nextStepFor({ ...base, hubInstallation: { secureVerified: true, reachability: 'RECENT', localUrl: null, localState: 'STALE', remoteAccess: { state: 'RECONNECTING', retryAvailableLocally: false } } }).detail, /Home network/);
});

test('plaque order actions match the allowed transitions and cancellation needs a reason', () => {
  const byStatus = (status) => core.plaqueActionsFor(status).map((a) => a.action);
  assert.deepEqual(byStatus('REQUESTED'), ['START_PRODUCTION', 'CANCEL']);
  assert.deepEqual(byStatus('IN_PRODUCTION'), ['DISPATCH', 'CANCEL']);
  assert.deepEqual(byStatus('DISPATCHED'), ['COMPLETE', 'CANCEL']);
  assert.deepEqual(byStatus('COMPLETED'), []);
  assert.deepEqual(byStatus('CANCELLED'), []);
  for (const status of ['REQUESTED', 'IN_PRODUCTION', 'DISPATCHED']) {
    const cancel = core.plaqueActionsFor(status).find((a) => a.action === 'CANCEL');
    assert.equal(cancel.needsReason, true);
    assert.equal(cancel.blockedByHold, false, 'a held order can still be cancelled');
    assert.ok(core.plaqueActionsFor(status).filter((a) => a.action !== 'CANCEL').every((a) => a.blockedByHold));
  }
  assert.equal(core.canPrintPlaques('REQUESTED'), false);
  assert.equal(core.canPrintPlaques('IN_PRODUCTION'), true);
  assert.equal(core.canPrintPlaques('COMPLETED'), true);
  assert.equal(core.canPrintPlaques('CANCELLED'), false);
});

test('cancellation reasons are validated like the server does', () => {
  assert.equal(core.validateReason('Customer changed their mind'), null);
  assert.ok(core.validateReason('   '));
  assert.ok(core.validateReason('x'.repeat(501)));
  assert.ok(core.validateReason('bad\u0007reason'));
  assert.equal(core.validateReason('x'.repeat(500)), null);
});

test('time and label helpers behave', () => {
  assert.equal(core.formatRemaining(3 * 3600 + 5 * 60 + 9), '3h 05m');
  assert.equal(core.formatRemaining(125), '2m');
  assert.equal(core.formatRemaining(7), '7s');
  assert.equal(core.formatRemaining(-5), '0s');
  const now = Date.parse('2026-11-21T12:00:00Z');
  assert.equal(core.formatRelative('2026-11-21T11:59:40Z', now), 'Just now');
  assert.equal(core.formatRelative('2026-11-21T11:30:00Z', now), '30 min ago');
  assert.equal(core.formatRelative(null, now), 'Never');
  assert.equal(core.stateLabel('ASSIGNED'), 'Ready to start');
  assert.equal(core.stateTone('IN_PROGRESS'), 'warning');
  assert.equal(core.kindLabel('INITIAL_HUB_INSTALLATION'), 'First hub installation');
  assert.equal(core.roleLabel('SENIOR_OPERATIONS_MANAGER'), 'Operations manager');
  assert.equal(core.isPrivileged('INSTALLER'), false);
  assert.equal(core.isPrivileged('CXO'), true);
});

test('portal screens no longer use blocking browser dialogs and keep the polling budget', () => {
  const files = ['src/app/installer/_work/AssignedWork.tsx', 'src/app/installer/room-plaque-requests/RoomPlaqueRequestsClient.tsx', 'src/app/installer/installation-requests/InstallationRequestsClient.tsx', 'src/app/installer/home-support/HomeSupport.tsx', 'src/app/installer/claim-recovery/ClaimRecoveryClient.tsx', 'src/app/installer/provision/ProvisionClient.tsx'];
  for (const file of files) {
    const source = read(file);
    assert.ok(!/window\.(prompt|confirm|alert)\(/.test(source), `${file} must use accessible dialogs`);
  }
  const provider = read('src/app/_staff/StaffProvider.tsx');
  assert.equal((provider.match(/60_000/g) || []).length, 1, 'one 60-second session check, no new timers');
  const work = read('src/app/installer/_work/AssignedWork.tsx');
  assert.equal((work.match(/60_000/g) || []).length, 1, 'Assigned work keeps its single 60-second refresh');
  const banner = read('src/app/PortalSessionStatus.tsx');
  assert.ok(/pathname !== "\/company"/.test(banner), 'the legacy banner must not duplicate the shell on /installer');
});

test('session status stays additive and does not leak employee data beyond id and role', () => {
  const route = read('src/app/api/company/auth/session/route.ts');
  const get = route.slice(route.indexOf('export async function GET'));
  assert.ok(/employee: \{ id: principal\.id, role: principal\.role \}/.test(get));
  assert.ok(!/email|displayName|passwordHash/.test(get));
});

test('shell and login follow the access-control rules', () => {
  const login = read('src/app/company/login/LoginClient.tsx');
  assert.ok(/safeNextPath\(params\.get\("next"\), "\/installer\/overview"\)/.test(login), 'login must validate the next parameter');
  const shell = read('src/app/_staff/StaffShell.tsx');
  assert.ok(/visible: \(role\) => isPrivileged\(role\)/.test(shell), 'privileged navigation is role-gated');
  const provider = read('src/app/_staff/StaffProvider.tsx');
  assert.ok(/recent_authentication|requestReauth/.test(provider));
  assert.ok(/result\.kind === "ended"\) markEnded/.test(provider) || /kind === "ended"\) markEnded/.test(provider));
});

test('every staff page keeps a monotonic, server-anchored 24-hour expiry and separates expiry from connectivity', () => {
  const provider = read('src/app/_staff/StaffProvider.tsx');
  const shell = read('src/app/_staff/StaffShell.tsx');
  assert.match(provider, /performance\.now\(\)/);
  assert.match(provider, /visibilitychange/);
  assert.match(provider, /serverNow/);
  assert.doesNotMatch(provider + shell, /localStorage|sessionStorage|document\.cookie/);
  assert.match(shell, /not extended by activity/);
  assert.match(shell, /has not been ended/, 'a connection problem is not reported as expiry');
  assert.match(provider, /result\.kind === "ended" \|\| result\.kind === "forbidden"/, 'only an explicit rejection ends the session');
  assert.match(provider, /setSessionState\("unavailable"\)/);
});

test('sensitive values stay in memory and are cleared when the tab is hidden', () => {
  for (const file of ['src/app/installer/provision/ProvisionClient.tsx', 'src/app/installer/claim-recovery/ClaimRecoveryClient.tsx', 'src/app/installer/home-support/HomeSupport.tsx', 'src/app/installer/room-plaque-requests/RoomPlaqueRequestsClient.tsx']) {
    const source = read(file);
    assert.match(source, /visibilitychange|document\.hidden/, `${file} clears on hide`);
    assert.doesNotMatch(source, /localStorage|sessionStorage/, `${file} never persists secrets`);
  }
});
