import { prisma } from './prisma';
import { serializableTransaction } from './serializableTransaction';
import { Stage1AuthError } from './stage1Auth';
import { FULL_HOME_CLEANUP_STATE } from './nativeInstallationSyncMode';

/**
 * Completes full-Home deregistration after the enrolled Hub proves, with a signed request, that it applied the
 * exact cleanup generation the Platform recorded at commit. Only then is the physical Home released for a new
 * owner (Home CLAIMABLE, the existing Company QR reference AVAILABLE again). Replays and stale generations are
 * safe: a replay returns the recorded result, a stale or unknown generation is a 409 that changes nothing.
 */
export async function acknowledgeHomeDeregistrationCleanup(input: {
  hubInstallationId: string;
  homeId: string;
  cleanupGeneration: number;
  /** Tenant devices the Hub forgot without a confirmed network leave after the cleanup timeout. */
  forcedDeviceCount?: number;
}) {
  const { hubInstallationId, homeId, cleanupGeneration } = input;
  const forcedDeviceCount = Math.min(500, Math.max(0, Math.trunc(input.forcedDeviceCount ?? 0)));
  if (!Number.isSafeInteger(cleanupGeneration) || cleanupGeneration < 1) {
    throw new Stage1AuthError(400, 'home_cleanup_acknowledgement_invalid', 'A cleanup generation is required');
  }
  return serializableTransaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Home" WHERE "id" = ${homeId}::uuid FOR UPDATE`;
    const now = new Date();
    const [home, hub] = await Promise.all([
      tx.home.findUnique({ where: { id: homeId }, select: { id: true, lifecycle: true, activeHubInstallationId: true } }),
      tx.hubInstallation.findUnique({ where: { id: hubInstallationId }, select: {
        id: true, homeId: true, lifecycleStatus: true, cleanupState: true, cleanupGeneration: true } }),
    ]);
    if (!home || !hub || hub.homeId !== homeId || home.activeHubInstallationId !== hub.id || hub.lifecycleStatus !== 'ACTIVE') {
      throw new Stage1AuthError(409, 'home_cleanup_authority_changed', 'This Hub is not the active Hub of the deregistered Home');
    }
    if (hub.cleanupState === 'ACKNOWLEDGED' && hub.cleanupGeneration === cleanupGeneration && home.lifecycle !== 'WAITING_FOR_HUB_CLEANUP') {
      return { ok: true as const, homeId, state: 'RELEASED' as const, cleanupGeneration, idempotentReplay: true };
    }
    if (home.lifecycle !== 'WAITING_FOR_HUB_CLEANUP' || hub.cleanupState !== FULL_HOME_CLEANUP_STATE
      || hub.cleanupGeneration !== cleanupGeneration) {
      throw new Stage1AuthError(409, 'home_cleanup_generation_stale', 'The cleanup generation is not the one currently awaited');
    }
    const [memberships, liveOffline, pendingSupportRevoke] = await Promise.all([
      tx.homeMembership.count({ where: { homeId, status: 'ACTIVE' } }),
      tx.offlineMembershipAuthorisation.count({ where: { homeId, revokedAt: null } }),
      tx.supportSession.count({ where: { homeId, hubInstallationId, status: 'PENDING_HUB_REVOKE' } }),
    ]);
    if (memberships > 0 || liveOffline > 0) {
      throw new Stage1AuthError(409, 'home_cleanup_authority_changed', 'Customer authority still exists for this Home');
    }
    if (pendingSupportRevoke > 0) {
      throw new Stage1AuthError(409, 'home_cleanup_support_revocation_pending', 'Support access revocation must be confirmed by the Hub first');
    }
    // The physical Company QR reference is reused (same pattern as releasing an expired reservation).
    const reference = await tx.homeClaimReference.findFirst({ where: { homeId, hubInstallationId, purpose: 'INITIAL_OWNER' },
      orderBy: { generation: 'desc' }, select: { id: true } });
    if (!reference) throw new Stage1AuthError(409, 'home_cleanup_claim_reference_missing', 'The Home has no Company QR reference to release');
    await tx.homeClaimReference.update({ where: { id: reference.id }, data: {
      state: 'AVAILABLE', claimedAccountId: null, reservedAt: null, consumedAt: null, cancelledAt: null, revokedAt: null, invalidatedAt: null,
    } });
    const released = await tx.home.updateMany({ where: { id: homeId, lifecycle: 'WAITING_FOR_HUB_CLEANUP' },
      data: { lifecycle: 'CLAIMABLE', managementRevision: { increment: 1 } } });
    if (released.count !== 1) throw new Stage1AuthError(409, 'home_cleanup_generation_stale', 'The Home changed during release');
    await tx.hubInstallation.update({ where: { id: hubInstallationId }, data: { cleanupState: 'ACKNOWLEDGED' } });
    await tx.auditEvent.create({ data: { homeId, actorType: 'HUB', actorId: hubInstallationId, category: 'SECURITY',
      action: 'full_home_deregistration_hub_acknowledged', targetType: 'Home', targetId: homeId,
      metadata: { cleanupGeneration, outcome: 'released_for_new_owner', forcedDeviceCount },
      purgeAt: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000) } });
    return { ok: true as const, homeId, state: 'RELEASED' as const, cleanupGeneration, idempotentReplay: false };
  }, 4, { maxWaitMs: 5_000, timeoutMs: 15_000 });
}
