import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { Stage1AuthError } from '@/lib/stage1Auth';
import { serializableTransaction } from '@/lib/serializableTransaction';
import { hashClaimReference } from '@/lib/stage1ClaimContract';
import { cleanupCustomerAccountIfOrphaned } from '@/lib/customerRelationshipCleanup';
import { deleteTenantPrivateDeviceCloudData } from '@/lib/nativeTenantDeviceCleanup';
import { retireNativeAutomations } from '@/lib/nativeAutomations/lifecycle';
import { refreshNativeAutomationCloudRevision } from '@/lib/nativeAutomations/delivery';
import { retireAlexaLinksWithoutHomes } from '@/lib/alexa/accountRemovalReport';

/**
 * "Delete my account": removes the account and its access to every Home in one transaction.
 *
 * The one thing it never does is remove a Home. Someone who owns a Home hands it over or removes it first (the
 * existing confirmed flows), so a Home is never left without an owner and nobody else loses access as a side effect.
 */

const RELATIONSHIP_MS = 365 * 24 * 60 * 60 * 1000;
const OUTBOX_MS = 30 * 24 * 60 * 60 * 1000;
const REMOVAL_REASON = 'account_deleted_by_user';

type Db = Pick<Prisma.TransactionClient, 'customerAccount'|'homeMembership'|'membershipInvitation'|'areaAccessRequest'
  |'homeClaimReservation'|'homeClaimReference'>;

export type AccountDeletionPreview = {
  schemaVersion: 'dinodia.v1';
  email: string;
  ownedHomes: { homeId: string; membershipId: string; postcode: string | null; otherPeople: number;
    handoverPending: boolean; ready: boolean }[];
  sharedHomes: { homeId: string; membershipId: string; role: 'TENANT'|'PROPERTY_MANAGER'; postcode: string | null }[];
  invitations: number;
  roomRequests: number;
  unfinishedSetups: number;
  transferOffers: number;
  installationsWaiting: { postcode: string | null }[];
  canDelete: boolean;
};

function transferOfferWhere(emailNormalized: string) {
  return { purpose: 'OWNERSHIP_TRANSFER' as const, state: { in: ['AVAILABLE' as const, 'RESERVED' as const] },
    transferRecipientEmailHash: hashClaimReference(`dinodia-transfer-recipient-v1:${emailNormalized}`),
    cancelledAt: null, revokedAt: null, invalidatedAt: null };
}

function invitationWhere(accountId: string, emailNormalized: string, now: Date) {
  return { state: 'PENDING' as const, expiresAt: { gt: now },
    OR: [{ targetAccountId: accountId }, { targetEmailNormalized: emailNormalized }] };
}

export async function accountDeletionPreview(accountId: string, db: Db = prisma, now = new Date()): Promise<AccountDeletionPreview> {
  const account = await db.customerAccount.findUnique({ where: { id: accountId }, select: { email: true, emailNormalized: true } });
  if (!account) throw new Stage1AuthError(404, 'RESOURCE_NOT_FOUND', 'This account no longer exists');
  const memberships = await db.homeMembership.findMany({ where: { customerAccountId: accountId, status: 'ACTIVE' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, homeId: true, role: true, home: { select: { postcode: true, lifecycle: true, installationStatus: true } } } });

  const ownedHomes: AccountDeletionPreview['ownedHomes'] = [];
  for (const row of memberships.filter((item) => item.role === 'OWNER')) {
    const [otherPeople, handover] = await Promise.all([
      db.homeMembership.count({ where: { homeId: row.homeId, status: 'ACTIVE', id: { not: row.id } } }),
      db.homeClaimReference.count({ where: { homeId: row.homeId, purpose: 'OWNERSHIP_TRANSFER', state: { in: ['AVAILABLE', 'RESERVED'] },
        cancelledAt: null, revokedAt: null, invalidatedAt: null } }),
    ]);
    ownedHomes.push({ homeId: row.homeId, membershipId: row.id, postcode: row.home.postcode, otherPeople,
      handoverPending: handover > 0, ready: row.home.lifecycle === 'ACTIVE' && row.home.installationStatus === 'COMPLETE' });
  }
  const sharedHomes = memberships.filter((item) => item.role !== 'OWNER').map((item) => ({ homeId: item.homeId,
    membershipId: item.id, role: item.role as 'TENANT'|'PROPERTY_MANAGER', postcode: item.home.postcode }));

  const [invitations, roomRequests, unfinishedSetups, waiting, transferOffers] = await Promise.all([
    db.membershipInvitation.count({ where: invitationWhere(accountId, account.emailNormalized, now) }),
    db.areaAccessRequest.count({ where: { requesterAccountId: accountId, status: 'PENDING', expiresAt: { gt: now } } }),
    db.homeClaimReservation.count({ where: { customerAccountId: accountId, state: 'ACTIVE', expiresAt: { gt: now } } }),
    db.homeClaimReservation.findMany({ where: { customerAccountId: accountId, state: 'CONVERTED_TO_PENDING_INSTALLATION',
      pendingSetup: { is: { state: 'PENDING_INSTALLATION' } } },
      select: { claimReference: { select: { home: { select: { postcode: true } } } } } }),
    db.homeClaimReference.count({ where: transferOfferWhere(account.emailNormalized) }),
  ]);
  const installationsWaiting = waiting.map((row) => ({ postcode: row.claimReference.home.postcode }));

  return { schemaVersion: 'dinodia.v1', email: account.email, ownedHomes, sharedHomes, invitations, roomRequests,
    unfinishedSetups, transferOffers, installationsWaiting,
    canDelete: ownedHomes.length === 0 && installationsWaiting.length === 0 };
}

async function endTenantMembership(tx: Prisma.TransactionClient, input: { accountId: string; homeId: string;
  membershipId: string; hubInstallationId: string | null; accessRevision: number; managementRevision: number; now: Date }) {
  const { accountId, homeId, membershipId, hubInstallationId, now } = input;
  const nextAccessRevision = input.accessRevision + 1;
  const nextManagementRevision = input.managementRevision + 1;
  await tx.tenantAreaGrant.updateMany({ where: { membershipId, homeId, revokedAt: null },
    data: { revokedAt: now, revokeReason: REMOVAL_REASON, policyRevision: nextAccessRevision } });

  const privateDevices = await tx.nativeDevice.findMany({ where: { homeId, ownerMembershipId: membershipId, managementClass: 'TENANT_DEVICE' },
    select: { id: true, hubInstallationId: true, lifecycle: true, osDeviceId: true,
      assignments: { where: { validUntil: null }, select: { areaId: true } } } });
  const affectedHubIds = new Set<string>(hubInstallationId ? [hubInstallationId] : []);
  for (const device of privateDevices) {
    affectedHubIds.add(device.hubInstallationId);
    if (device.lifecycle === 'RETIRED' || device.lifecycle === 'REMOVED') continue;
    const key = `tenant-membership-removal:${membershipId}:${nextAccessRevision}:device:${device.id}`;
    await tx.nativeDomainOutbox.upsert({ where: { idempotencyKey: key }, update: {}, create: {
      homeId, hubInstallationId: device.hubInstallationId, aggregateType: 'NativeDevice', aggregateId: device.id,
      eventType: 'TENANT_DEVICE_DECOMMISSION', idempotencyKey: key,
      payload: { operation: 'REMOVE_TENANT_DEVICE', deviceId: device.id, osDeviceId: device.osDeviceId,
        areaIds: device.assignments.map((assignment) => assignment.areaId), membershipId,
        policyRevision: nextAccessRevision, managementRevision: nextManagementRevision },
      expiresAt: new Date(now.getTime() + OUTBOX_MS) } });
  }
  if (hubInstallationId) {
    const key = `tenant-membership-removal:${membershipId}:${nextAccessRevision}`;
    await tx.nativeDomainOutbox.upsert({ where: { idempotencyKey: key }, update: {}, create: {
      homeId, hubInstallationId, aggregateType: 'HomeMembership', aggregateId: membershipId,
      eventType: 'TENANT_MEMBERSHIP_REVOKED', idempotencyKey: key,
      payload: { operation: 'REMOVE_TENANT_MEMBERSHIP', membershipId, policyRevision: nextAccessRevision, managementRevision: nextManagementRevision },
      expiresAt: new Date(now.getTime() + OUTBOX_MS) } });
  }
  if (affectedHubIds.size) await tx.hubInstallation.updateMany({ where: { homeId, id: { in: [...affectedHubIds] } },
    data: { cleanupState: 'WAITING_FOR_TENANT_DEVICE_CLEANUP', cleanupGeneration: { increment: 1 } } });
  if (privateDevices.length) {
    const ids = privateDevices.map((device) => device.id);
    await deleteTenantPrivateDeviceCloudData(tx, { homeId, deviceIds: ids });
    await tx.nativeDevice.deleteMany({ where: { id: { in: ids }, homeId, ownerMembershipId: membershipId, managementClass: 'TENANT_DEVICE' } });
  }
  await retireNativeAutomations(tx, { homeId, createdByMembershipId: membershipId, now, actorId: accountId, reason: REMOVAL_REASON });
}

async function endManagerMembership(tx: Prisma.TransactionClient, input: { accountId: string; homeId: string;
  membershipId: string; now: Date }) {
  const { accountId, homeId, membershipId, now } = input;
  await tx.membershipInvitation.updateMany({ where: { inviterMembershipId: membershipId, state: 'PENDING' },
    data: { state: 'REVOKED', revokedAt: now } });
  await retireNativeAutomations(tx, { homeId, createdByMembershipId: membershipId, now, actorId: accountId, reason: REMOVAL_REASON });
  // The owner's "which manager hears about what" list must not keep pointing at someone who has gone.
  const owner = await tx.homeMembership.findFirst({ where: { homeId, role: 'OWNER', status: 'ACTIVE' }, select: { id: true } });
  if (!owner) return;
  const assignment = await tx.memberPreferenceDocument.findUnique({
    where: { membershipId_kind: { membershipId: owner.id, kind: 'MANAGER_NOTIFICATION_ASSIGNMENT' } },
    select: { id: true, document: true } });
  if (!assignment?.document || typeof assignment.document !== 'object' || Array.isArray(assignment.document)) return;
  const document = assignment.document as { version?: unknown; assignments?: unknown };
  if (document.version !== 1 || !Array.isArray(document.assignments)) return;
  const kept = document.assignments.filter((item) => item && typeof item === 'object' && !Array.isArray(item)
    && (item as { membershipId?: unknown }).membershipId !== membershipId);
  if (kept.length !== document.assignments.length) await tx.memberPreferenceDocument.update({ where: { id: assignment.id },
    data: { document: { version: 1, assignments: kept } as Prisma.InputJsonValue, revision: { increment: 1 } } });
}

async function endSharedMembership(tx: Prisma.TransactionClient, accountId: string, membershipId: string, now: Date) {
  await tx.$queryRaw`SELECT "id" FROM "HomeMembership" WHERE "id" = ${membershipId}::uuid FOR UPDATE`;
  const membership = await tx.homeMembership.findUniqueOrThrow({ where: { id: membershipId },
    select: { id: true, homeId: true, role: true, accessRevision: true } });
  const homeId = membership.homeId;
  await tx.$queryRaw`SELECT "id" FROM "Home" WHERE "id" = ${homeId}::uuid FOR UPDATE`;
  const home = await tx.home.findUniqueOrThrow({ where: { id: homeId }, select: { managementRevision: true, activeHubInstallationId: true } });
  await tx.home.update({ where: { id: homeId }, data: { managementRevision: { increment: 1 } } });
  await tx.homeMembership.update({ where: { id: membershipId }, data: { status: 'REMOVED', removedAt: now,
    removalReason: REMOVAL_REASON, accessRevision: { increment: 1 } } });

  if (membership.role === 'TENANT') {
    await endTenantMembership(tx, { accountId, homeId, membershipId, hubInstallationId: home.activeHubInstallationId,
      accessRevision: membership.accessRevision, managementRevision: home.managementRevision, now });
  } else {
    await endManagerMembership(tx, { accountId, homeId, membershipId, now });
  }

  await tx.offlineMembershipAuthorisation.updateMany({ where: { membershipId, homeId, revokedAt: null },
    data: { revokedAt: now, revokeReason: REMOVAL_REASON, policyRevision: home.managementRevision + 1 } });
  if (home.activeHubInstallationId) await refreshNativeAutomationCloudRevision(tx, { homeId, hubInstallationId: home.activeHubInstallationId });

  const support = await tx.supportAccessRequest.findMany({ where: { homeId,
    OR: [{ targetMembershipId: membershipId }, { approvedByMembershipId: membershipId }],
    status: { in: ['REQUESTED', 'APPROVED', 'ISSUED', 'REDEEMED'] } }, select: { id: true } });
  if (support.length) {
    const ids = support.map((row) => row.id);
    await tx.supportSession.updateMany({ where: { accessRequestId: { in: ids }, status: { in: ['ACTIVE', 'PENDING_HUB_REVOKE'] } },
      data: { status: 'PENDING_HUB_REVOKE', desiredRevokedAt: now, endedAt: now } });
    await tx.supportAccessRequest.updateMany({ where: { id: { in: ids } },
      data: { status: 'REVOKED', desiredRevokedAt: now, revision: { increment: 1 } } });
  }
  await tx.memberPreferenceDocument.deleteMany({ where: { membershipId } });
  await tx.alexaNativeEndpointProjection.deleteMany({ where: { homeId, membershipId } });
  await tx.alexaNativeHomeScope.deleteMany({ where: { homeId, membershipId } });
  await tx.auditEvent.create({ data: { homeId, actorType: 'CUSTOMER', actorId: accountId, category: 'ACCESS',
    action: 'membership_removed_account_deleted', targetType: 'HomeMembership', targetId: membershipId,
    metadata: { role: membership.role }, purgeAt: new Date(now.getTime() + RELATIONSHIP_MS) } });
}

/** A Home setup this person started but never finished: give the Home back so someone else can set it up. */
async function releaseUnfinishedSetups(tx: Prisma.TransactionClient, accountId: string, now: Date) {
  const reservations = await tx.homeClaimReservation.findMany({ where: { customerAccountId: accountId, state: 'ACTIVE' },
    select: { id: true, claimReferenceId: true, claimReference: { select: { homeId: true, purpose: true } } } });
  for (const reservation of reservations) {
    await tx.pendingHomeSetup.deleteMany({ where: { reservationId: reservation.id } });
    await tx.homeClaimReservation.update({ where: { id: reservation.id }, data: { state: 'CANCELLED', releaseReason: REMOVAL_REASON } });
    await tx.homeClaimReference.update({ where: { id: reservation.claimReferenceId },
      data: { state: 'AVAILABLE', reservedAt: null, claimedAccountId: null, consumedAt: null } });
    // A handover belongs to a Home that is still lived in; only a new Home goes back to being claimable.
    if (reservation.claimReference.purpose !== 'OWNERSHIP_TRANSFER') {
      await tx.home.update({ where: { id: reservation.claimReference.homeId }, data: { lifecycle: 'CLAIMABLE' } });
    }
  }
}

export async function deleteCustomerAccount(input: { accountId: string; sharedMembershipIds: string[] }) {
  return serializableTransaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "CustomerAccount" WHERE "id" = ${input.accountId}::uuid FOR UPDATE`;
    const now = new Date();
    const preview = await accountDeletionPreview(input.accountId, tx, now);
    if (preview.ownedHomes.length) {
      throw new Stage1AuthError(409, 'REVISION_CONFLICT', 'Hand over or remove the Homes you own first');
    }
    if (preview.installationsWaiting.length) {
      throw new Stage1AuthError(409, 'REVISION_CONFLICT', 'A Home is still waiting to be installed. Contact Dinodia support first');
    }
    // Never remove access the person was not shown.
    const shown = [...new Set(input.sharedMembershipIds)].sort();
    const current = preview.sharedHomes.map((home) => home.membershipId).sort();
    if (JSON.stringify(shown) !== JSON.stringify(current)) {
      throw new Stage1AuthError(409, 'REVISION_CONFLICT', 'Your Homes have changed. Review the list again before deleting');
    }
    const account = await tx.customerAccount.findUniqueOrThrow({ where: { id: input.accountId }, select: { emailNormalized: true } });

    for (const membershipId of current) await endSharedMembership(tx, input.accountId, membershipId, now);

    await tx.membershipInvitation.updateMany({ where: invitationWhere(input.accountId, account.emailNormalized, now),
      data: { state: 'DECLINED', declinedAt: now } });
    await tx.areaAccessRequest.updateMany({ where: { requesterAccountId: input.accountId, status: 'PENDING' },
      data: { status: 'CANCELLED', cancelledAt: now } });
    await releaseUnfinishedSetups(tx, input.accountId, now);

    const offers = await tx.homeClaimReference.findMany({ where: transferOfferWhere(account.emailNormalized), select: { id: true, homeId: true } });
    for (const offer of offers) {
      await tx.homeClaimReference.update({ where: { id: offer.id }, data: { state: 'CANCELLED', cancelledAt: now,
        invalidatedAt: now, transferCodeHash: null, transferRecipientEmail: null } });
      await tx.homeClaimChallenge.updateMany({ where: { claimReferenceId: offer.id, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
      await tx.auditEvent.create({ data: { homeId: offer.homeId, actorType: 'CUSTOMER', actorId: input.accountId, category: 'SECURITY',
        action: 'ownership_transfer_declined_account_deleted', targetType: 'HomeClaimReference', targetId: offer.id,
        metadata: { outcome: 'cancelled' }, purgeAt: new Date(now.getTime() + RELATIONSHIP_MS) } });
    }

    await retireAlexaLinksWithoutHomes(tx, input.accountId, now);
    const result = await cleanupCustomerAccountIfOrphaned(tx, input.accountId, now, REMOVAL_REASON, 'customer_account_self_deletion');
    // Anything still attached means a case this flow does not know about: keep the account rather than half-delete it.
    if (!result.deleted) throw new Stage1AuthError(409, 'REVISION_CONFLICT', 'Something is still linked to this account. Contact Dinodia support');
    return { schemaVersion: 'dinodia.v1' as const, ok: true as const, state: 'DELETED' as const };
  });
}
