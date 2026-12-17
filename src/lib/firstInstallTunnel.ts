import type { Prisma } from '@prisma/client';
import { isCurrentFirstInstallation } from '@/lib/nativeInstallationSyncMode';

export async function canBindFirstInstallTunnel(
  tx: Prisma.TransactionClient,
  { installationId, homeId, identityId, reservationToken }: {
    installationId: string;
    homeId: string;
    identityId: string;
    reservationToken: string | null;
  },
): Promise<boolean> {
  if (!reservationToken) return false;
  const [installation, home, workCount, memberCount] = await Promise.all([
    tx.hubInstallation.findFirst({ where: { id: installationId, homeId,
      manufacturingIdentityId: identityId, cloudflareTunnelId: null,
      cloudflareReservationToken: reservationToken },
      select: { id: true, state: true, lifecycleStatus: true } }),
    tx.home.findUnique({ where: { id: homeId },
      select: { lifecycle: true, installationStatus: true, activeHubInstallationId: true } }),
    tx.companyOperationalWorkItem.count({ where: { homeId,
      hubInstallationId: installationId, kind: 'INITIAL_HUB_INSTALLATION',
      state: { in: ['IN_PROGRESS', 'REOPENED'] }, assignedEmployee: { status: 'ACTIVE' } } }),
    tx.homeMembership.count({ where: { homeId, status: 'ACTIVE' } }),
  ]);
  return Boolean(home && installation && isCurrentFirstInstallation(home, installation)
    && workCount === 1 && memberCount === 0);
}
