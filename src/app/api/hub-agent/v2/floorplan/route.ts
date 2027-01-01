import { NextResponse } from 'next/server';
import { readBoundedText } from '@/lib/boundedBody';
import { readHubFloorplan } from '@/lib/hubFloorplan';
import { authErrorResponse, Stage1AuthError } from '@/lib/stage1Auth';
import { authenticateHub } from '@/lib/stage1HubAuth';

export const dynamic = 'force-dynamic';
const MAX_BODY_BYTES = 4096;

/** The Home's floor plan for its own active Hub, which keeps a copy for the wall panels. Read only; rooms are named by the Hub's own Area IDs. */
export async function POST(request: Request) {
  try {
    const hub = await authenticateHub(request, await readBoundedText(request, MAX_BODY_BYTES), { maxBodyBytes: MAX_BODY_BYTES });
    if (Object.keys(hub.body).sort().join('|') !== 'homeId|identityGeneration|schemaVersion|serial'
      || hub.body.schemaVersion !== 'dinodia.v1' || hub.body.homeId !== hub.installation.homeId) {
      throw new Stage1AuthError(400, 'floorplan_request_invalid', 'The floor plan request is invalid');
    }
    const plan = await readHubFloorplan(hub, { maxWait: 5_000, timeout: 8_000 });
    if (!plan) throw new Stage1AuthError(401, 'hub_floorplan_authority_changed', 'The enrolled hub no longer has current floor plan authority');
    return NextResponse.json({ schemaVersion: 'dinodia.v1', ok: true, hubInstallationId: hub.installation.id, ...plan },
      { headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' } });
  } catch (error) { return authErrorResponse(error); }
}
