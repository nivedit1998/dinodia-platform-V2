// Runs every "delete my account" combination against a throwaway local Postgres. Never touches any other database.
//   node scripts/account_deletion_db_checks.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const container = `dinodia-account-delete-${process.pid}`;
const port = 56000 + (process.pid % 900);
const url = `postgresql://postgres:local-only@127.0.0.1:${port}/deletion`;
const run = (command, args, env) => {
  const result = spawnSync(command, args, { cwd: root, env: env ?? process.env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
};
let db;
try {
  run('docker', ['run', '-d', '--name', container, '-e', 'POSTGRES_PASSWORD=local-only', '-e', 'POSTGRES_DB=deletion', '-p', `127.0.0.1:${port}:5432`, 'postgres:16-alpine']);
  // The image restarts Postgres once during first boot, so wait for the TCP listener rather than the socket.
  for (let i = 0; spawnSync('docker', ['exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).status !== 0; i += 1) {
    if (i > 100) throw new Error('Postgres did not start');
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  Object.assign(process.env, { DATABASE_URL: url, DIRECT_URL: url, CLAIM_REFERENCE_PEPPER: 'x'.repeat(64) });
  run('npx', ['prisma', 'migrate', 'deploy'], { ...process.env });

  const jiti = createJiti(import.meta.url, { alias: { '@prisma/client': path.join(root, 'src/generated/prisma'), '@': path.join(root, 'src') } });
  const { prisma } = await jiti.import('@/lib/prisma');
  db = prisma;
  const route = await jiti.import('@/app/api/v2/me/account/route');
  const { sha256 } = await jiti.import('@/lib/stage1Crypto');
  const { hashPassword } = await jiti.import('@/lib/passwords');
  const { hashClaimReference } = await jiti.import('@/lib/stage1ClaimContract');

  const id = () => crypto.randomUUID();
  const later = () => new Date(Date.now() + 86_400_000);
  const PASSWORD = 'a-long-local-test-password';
  const passwordHash = await hashPassword(PASSWORD);

  async function person(name) {
    const email = `${name}-${id().slice(0, 8)}@example.test`;
    const account = await db.customerAccount.create({ data: { displayName: name, username: email, usernameNormalized: email,
      email, emailNormalized: email, emailVerifiedAt: new Date(), passwordHash } });
    const device = await db.trustedDevice.create({ data: { customerAccountId: account.id, deviceInstallationId: id(),
      publicKey: id(), publicKeyThumbprint: id(), deviceName: 'Test phone' } });
    const token = `dno-customer-access-${crypto.randomBytes(32).toString('base64url')}`;
    await db.customerSession.create({ data: { customerAccountId: account.id, trustedDeviceId: device.id, refreshTokenHash: sha256(id()),
      accessTokenHash: sha256(token), accessTokenExpiresAt: later(), securityVersion: account.securityVersion,
      trustedDeviceSessionVersion: device.sessionVersion, expiresAt: later(), absoluteExpiresAt: later() } });
    return { ...account, token };
  }
  async function home(lifecycle = 'ACTIVE', installationStatus = 'COMPLETE', ownedBy) {
    const row = await db.home.create({ data: { lifecycle: 'CLAIMABLE', installationStatus, postcode: 'AB1 2CD',
      addressLine1: '1 Test Street', city: 'Testville', country: 'GB', timezone: 'Europe/London', addressStatus: 'VERIFIED' } });
    const identity = await db.hubManufacturingIdentity.create({ data: { serialNumber: id(), signingPublicKey: id(), encryptionPublicKey: id(), signingKeyFingerprint: id(), encryptionKeyFingerprint: id() } });
    const hub = await db.hubInstallation.create({ data: { homeId: row.id, manufacturingIdentityId: identity.id,
      serialNumberSnapshot: identity.serialNumber, lifecycleStatus: 'ACTIVE', cloudUrlVerifiedAt: new Date(), remoteVerificationAt: new Date() } });
    const area = await db.area.create({ data: { homeId: row.id, osAreaId: id(), originalName: 'Room' } });
    const ownerMember = lifecycle === 'ACTIVE' ? await db.homeMembership.create({ data: { customerAccountId: (ownedBy ?? await person('owner')).id, homeId: row.id, role: 'OWNER' } }) : null;
    await db.home.update({ where: { id: row.id }, data: { activeHubInstallationId: hub.id, lifecycle } });
    return { ...row, hubId: hub.id, areaId: area.id, ownerMember };
  }
  const join = async (who, where, role) => {
    const member = await db.homeMembership.create({ data: { customerAccountId: who.id, homeId: where.id, role } });
    if (role === 'TENANT') await db.tenantAreaGrant.create({ data: { membershipId: member.id, areaId: where.areaId, homeId: where.id } });
    return member;
  };
  const invite = (from, where, to, state = 'PENDING') => db.membershipInvitation.create({ data: { homeId: where.id,
    inviterMembershipId: from.id, targetEmail: to.email, targetEmailNormalized: to.emailNormalized, targetAccountId: to.id,
    role: 'TENANT', state, tokenHash: id(), expiresAt: later(), areas: { create: [{ areaId: where.areaId, homeId: where.id }] } } });
  const request = (who, method, body) => new Request('http://local.test/api/v2/me/account', { method,
    headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const preview = async (who) => (await route.GET(request(who, 'GET'))).json();
  const remove = async (who, ids, password = PASSWORD) => {
    const response = await route.DELETE(request(who, 'DELETE', { password, sharedMembershipIds: ids }));
    return { status: response.status, body: await response.json() };
  };
  const removeShown = async (who) => remove(who, (await preview(who)).sharedHomes.map((item) => item.membershipId));
  const exists = async (who) => Boolean(await db.customerAccount.findUnique({ where: { id: who.id } }));
  const passed = [];
  const check = async (name, body) => { await body(); passed.push(name); console.log(`ok  ${name}`); };
  const deleted = async (who) => {
    const result = await removeShown(who);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(await exists(who), false);
  };

  const main = await home();
  const ownerMember = main.ownerMember;

  await check('account with no Home at all', async () => deleted(await person('nobody')));

  await check('tenant of two Homes, with their own device, invitation and room request', async () => {
    const tenant = await person('tenant');
    const other = await home();
    const otherOwner = other.ownerMember;
    const bystander = await person('bystander');
    const bystanderMember = await join(bystander, main, 'TENANT');
    const first = await join(tenant, main, 'TENANT');
    const second = await join(tenant, other, 'TENANT');
    await db.nativeDevice.create({ data: { homeId: main.id, hubInstallationId: main.hubId, osDeviceId: id(), originalName: 'Lamp',
      technicalLabel: 'tenant_device', managementClass: 'TENANT_DEVICE', deviceType: 'matter', ownerMembershipId: first.id } });
    await invite(ownerMember, main, tenant, 'ACCEPTED');
    const rule = await db.nativeAutomation.create({ data: { homeId: main.id, name: 'Evening', definitionChecksum: 'c'.repeat(64),
      timezone: 'Europe/London', status: 'ACTIVE', createdByMembershipId: first.id,
      triggers: { create: [{ kind: 'SCHEDULE', configuration: { at: '18:00' } }] } } });
    const third = await home();
    const pending = await invite(third.ownerMember, third, tenant);
    const qr = await db.areaQrCredential.create({ data: { areaId: third.areaId, resolverHash: id() } });
    await db.areaAccessRequest.create({ data: { areaQrCredentialId: qr.id, areaId: third.areaId, homeId: third.id,
      requesterAccountId: tenant.id, expiresAt: later() } });

    const seen = await preview(tenant);
    assert.deepEqual([seen.sharedHomes.length, seen.invitations, seen.roomRequests, seen.canDelete], [2, 1, 1, true]);
    await deleted(tenant);
    assert.equal(await db.nativeDevice.count({ where: { homeId: main.id } }), 0);
    const retired = await db.nativeAutomation.findUnique({ where: { id: rule.id }, include: { triggers: true } });
    assert.ok(!retired || (retired.status === 'RETIRED' && retired.triggers.length === 0 && retired.createdByMembershipId === null));
    assert.equal(await db.tenantAreaGrant.count({ where: { membershipId: { in: [first.id, second.id] }, revokedAt: null } }), 0);
    assert.equal(await db.nativeDomainOutbox.count({ where: { eventType: 'TENANT_MEMBERSHIP_REVOKED' } }), 2);
    assert.equal((await db.membershipInvitation.findUnique({ where: { id: pending.id } }))?.state ?? 'DECLINED', 'DECLINED');
    assert.equal(await exists(bystander), true);
    assert.equal((await db.homeMembership.findUnique({ where: { id: bystanderMember.id } })).status, 'ACTIVE');
    assert.equal((await db.homeMembership.findUnique({ where: { id: otherOwner.id } })).status, 'ACTIVE');
    assert.equal((await route.GET(request(tenant, 'GET'))).status, 401, 'the old session must stop working');
  });

  await check('property manager who is also a tenant elsewhere', async () => {
    const both = await person('both');
    const other = await home();
    const manager = await join(both, main, 'PROPERTY_MANAGER');
    await join(both, other, 'TENANT');
    const invitee = await person('invitee');
    await invite(manager, main, invitee);
    await db.memberPreferenceDocument.create({ data: { membershipId: ownerMember.id, kind: 'MANAGER_NOTIFICATION_ASSIGNMENT',
      document: { version: 1, assignments: [{ membershipId: manager.id }] } } });
    await deleted(both);
    const kept = await db.memberPreferenceDocument.findUnique({ where: { membershipId_kind: { membershipId: ownerMember.id, kind: 'MANAGER_NOTIFICATION_ASSIGNMENT' } } });
    assert.deepEqual(kept.document.assignments, []);
    assert.equal(await db.membershipInvitation.count({ where: { targetAccountId: invitee.id, state: 'PENDING' } }), 0);
  });

  await check('homeowner who is also a tenant is stopped until the owned Home is gone, then can delete', async () => {
    const mixed = await person('mixed');
    const owned = await home('ACTIVE', 'COMPLETE', mixed);
    const ownedMember = owned.ownerMember;
    const lodger = await join(await person('lodger'), owned, 'TENANT');
    await invite(ownedMember, owned, await person('someone'));
    const rented = await join(mixed, main, 'TENANT');
    const seen = await preview(mixed);
    assert.deepEqual([seen.ownedHomes.length, seen.ownedHomes[0].otherPeople, seen.sharedHomes.length, seen.canDelete], [1, 1, 1, false]);
    assert.equal((await removeShown(mixed)).status, 409);
    assert.equal((await db.homeMembership.findUnique({ where: { id: rented.id } })).status, 'ACTIVE', 'a refusal changes nothing');
    assert.equal((await db.homeMembership.findUnique({ where: { id: lodger.id } })).status, 'ACTIVE');
    // What removing the Home leaves behind: memberships ended and its invitations purged.
    await db.$transaction([
      db.home.update({ where: { id: owned.id }, data: { lifecycle: 'WAITING_FOR_HUB_CLEANUP' } }),
      db.homeMembership.updateMany({ where: { homeId: owned.id }, data: { status: 'REMOVED', removedAt: new Date() } }),
      db.membershipInvitation.deleteMany({ where: { homeId: owned.id } }),
    ]);
    await deleted(mixed);
  });

  await check('wrong password changes nothing', async () => {
    const who = await person('wrong');
    assert.equal((await remove(who, [], 'not-the-password-at-all')).status, 403);
    assert.equal(await exists(who), true);
  });

  await check('a Home added after the list was shown stops the deletion', async () => {
    const who = await person('stale');
    await join(who, main, 'TENANT');
    assert.equal((await remove(who, [])).status, 409);
    assert.equal(await db.homeMembership.count({ where: { customerAccountId: who.id, status: 'ACTIVE' } }), 1);
  });

  async function reservationFor(who, state, setupState) {
    const target = await home('CLAIM_RESERVED', 'COMPLETE');
    const reference = await db.homeClaimReference.create({ data: { homeId: target.id, hubInstallationId: target.hubId,
      purpose: 'INITIAL_OWNER', companyQrReferenceHash: id(), resolverGeneration: 1, state: 'RESERVED', claimedAccountId: who.id } });
    const reservation = await db.homeClaimReservation.create({ data: { claimReferenceId: reference.id, customerAccountId: who.id, state, expiresAt: later() } });
    await db.pendingHomeSetup.create({ data: { claimReferenceId: reference.id, reservationId: reservation.id, customerAccountId: who.id,
      state: setupState, requiredStep: 'ADDRESS' } });
    return { target, reference };
  }

  await check('half-finished Home setup is released for someone else', async () => {
    const who = await person('setup');
    const { target, reference } = await reservationFor(who, 'ACTIVE', 'ADDRESS_REQUIRED');
    assert.equal((await preview(who)).unfinishedSetups, 1);
    await deleted(who);
    assert.equal((await db.homeClaimReference.findUnique({ where: { id: reference.id } })).state, 'AVAILABLE');
    assert.equal((await db.home.findUnique({ where: { id: target.id } })).lifecycle, 'CLAIMABLE');
  });

  await check('Home waiting to be installed needs support first', async () => {
    const who = await person('waiting');
    await reservationFor(who, 'CONVERTED_TO_PENDING_INSTALLATION', 'PENDING_INSTALLATION');
    const seen = await preview(who);
    assert.deepEqual([seen.installationsWaiting.length, seen.canDelete], [1, false]);
    assert.equal((await removeShown(who)).status, 409);
    assert.equal(await exists(who), true);
  });

  await check('a Home being handed to them is declined', async () => {
    const who = await person('recipient');
    const offer = await db.homeClaimReference.create({ data: { homeId: main.id, hubInstallationId: main.hubId, purpose: 'OWNERSHIP_TRANSFER',
      companyQrReferenceHash: id(), resolverGeneration: 2, outgoingOwnerMembershipId: ownerMember.id,
      transferRecipientEmailHash: hashClaimReference(`dinodia-transfer-recipient-v1:${who.emailNormalized}`) } });
    assert.equal((await preview(who)).transferOffers, 1);
    await deleted(who);
    assert.equal((await db.homeClaimReference.findUnique({ where: { id: offer.id } })).state, 'CANCELLED');
    assert.equal((await db.homeMembership.findUnique({ where: { id: ownerMember.id } })).status, 'ACTIVE');
  });

  await check('the same email can be used again afterwards', async () => {
    const who = await person('again');
    await deleted(who);
    await db.customerAccount.create({ data: { displayName: 'again', username: who.email, usernameNormalized: who.email,
      email: who.email, emailNormalized: who.email, passwordHash } });
  });

  console.log(`\n${passed.length} account deletion checks passed`);
} finally {
  await db?.$disconnect().catch(() => undefined);
  spawnSync('docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
}
