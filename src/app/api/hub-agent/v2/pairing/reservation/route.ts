import { prisma } from '@/lib/prisma';
import { canBindFirstInstallTunnel } from '@/lib/firstInstallTunnel';
import { NextResponse } from 'next/server';
import { authErrorResponse, Stage1AuthError } from '@/lib/stage1Auth';
import { authenticateHub } from '@/lib/stage1HubAuth';

export const dynamic = 'force-dynamic';

/**
 * Return only the installation-bound Cloudflare reservation to the paired hub.
 * The browser never supplies or chooses these values in production.  The hub
 * asks for them over its authenticated outbound channel immediately before
 * opening the local Connect Cloudflare ceremony.
 */
export async function POST(request: Request) {
  try {
    const raw = await request.text();
    const hub = await authenticateHub(request, raw, { allowIdentity: true });
    if (!hub.installation.reservedHostname || !hub.installation.reservedTunnelName) throw new Stage1AuthError(409, 'cloudflare_reservation_missing', 'The installation has no reserved Cloudflare identity');
    const firstInstallAllowed = !hub.installation.cloudflareTunnelId && Boolean(hub.installation.cloudflareReservationToken)
      && await prisma.$transaction(async (tx) => {
        return canBindFirstInstallTunnel(tx, {
          installationId: hub.installation.id, homeId: hub.installation.homeId,
          identityId: hub.identity.id, reservationToken: hub.installation.cloudflareReservationToken,
        });
      });
    return NextResponse.json({
      ok: true,
      ...(firstInstallAllowed ? { firstInstallAllowed: true } : {}),
      reservedHostname: hub.installation.reservedHostname,
      reservedTunnelName: hub.installation.reservedTunnelName,
      tunnelId: hub.installation.cloudflareTunnelId,
      reservationToken: hub.installation.cloudflareReservationToken,
    }, { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) {
    return authErrorResponse(error);
  }
}
