import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { hubFloors } from '@/lib/homeFloorplan';
import { authErrorResponse, Stage1AuthError } from '@/lib/stage1Auth';
import { authenticateHub } from '@/lib/stage1HubAuth';

export const dynamic = 'force-dynamic';

/** The Home's floor plan for its own Hub, which keeps a copy for the wall panels. Read only; rooms are named by the Hub's own Area IDs. */
export async function POST(request: Request) {
  try {
    if (Number(request.headers.get('content-length') || 0) > 4096) throw new Stage1AuthError(413, 'hub_body_too_large', 'The floor plan request is too large');
    const hub = await authenticateHub(request, await request.text(), { maxBodyBytes: 4096 });
    const homeId = hub.installation.homeId;
    if (Object.keys(hub.body).sort().join('|') !== 'homeId|identityGeneration|schemaVersion|serial'
      || hub.body.schemaVersion !== 'dinodia.v1' || hub.body.homeId !== homeId || hub.installation.state !== 'ACTIVE') {
      throw new Stage1AuthError(400, 'floorplan_request_invalid', 'The floor plan request is invalid');
    }
    const [row, areas] = await Promise.all([
      prisma.homeDocument.findUnique({ where: { homeId_kind: { homeId, kind: 'FLOORPLAN' } }, select: { revision: true, document: true } }),
      // The same rooms in the same order as the app's floor plan, so both show the same places.
      prisma.area.findMany({ where: { homeId, status: 'ACTIVE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 64, select: { id: true, osAreaId: true } }),
    ]);
    return NextResponse.json({ schemaVersion: 'dinodia.v1', ok: true, homeId, revision: row?.revision ?? 0, floors: hubFloors(areas, row?.document) },
      { headers: { 'Cache-Control': 'no-store, private', Pragma: 'no-cache' } });
  } catch (error) { return authErrorResponse(error); }
}
