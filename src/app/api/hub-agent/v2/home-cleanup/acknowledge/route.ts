import { NextResponse } from 'next/server';
import { authErrorResponse, Stage1AuthError } from '@/lib/stage1Auth';
import { authenticateHub } from '@/lib/stage1HubAuth';
import { acknowledgeHomeDeregistrationCleanup } from '@/lib/homeDeregistrationHubRelease';

export const dynamic = 'force-dynamic';

/** Signed Hub acknowledgement that the exact full-Home deregistration cleanup generation was applied locally. */
export async function POST(request: Request) {
  try {
    const raw = await request.text();
    const hub = await authenticateHub(request, raw);
    const { serial, identityGeneration, ...body } = hub.body as Record<string, unknown>;
    void serial; void identityGeneration;
    const allowed = new Set(['cleanupGeneration', 'forcedDeviceCount']);
    if (Object.keys(body).some((key) => !allowed.has(key)) || typeof body.cleanupGeneration !== 'number'
      || (body.forcedDeviceCount !== undefined && (!Number.isInteger(body.forcedDeviceCount) || (body.forcedDeviceCount as number) < 0 || (body.forcedDeviceCount as number) > 500))) {
      throw new Stage1AuthError(400, 'home_cleanup_acknowledgement_invalid', 'The cleanup acknowledgement is invalid');
    }
    const result = await acknowledgeHomeDeregistrationCleanup({
      hubInstallationId: hub.installation.id, homeId: hub.installation.homeId, cleanupGeneration: body.cleanupGeneration,
      forcedDeviceCount: typeof body.forcedDeviceCount === 'number' ? body.forcedDeviceCount : 0 });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) { return authErrorResponse(error); }
}
