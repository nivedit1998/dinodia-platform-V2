import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployeeRecentAuth, Stage1AuthError } from '@/lib/stage1Auth';
import { overrideHubUpdateExpansion } from '@/lib/hubUpdateWaves';
import { headers, readWaveBody, WAVE_ID } from '../shared';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Let a release that is not proven on its first Hubs go further. Deliberately separate from stop and
// start: CXO only, recent sign-in, same origin, a written reason, and an audit entry.
export async function POST(request: Request) {
  try {
    const actor = await requireEmployeeRecentAuth(request, ['CXO']);
    const body = await readWaveBody(request, ['releaseId', 'waveId', 'reason'], 2048);
    const { releaseId, waveId, reason } = body;
    if (typeof releaseId !== 'string' || !WAVE_ID.test(releaseId) || typeof waveId !== 'string' || !WAVE_ID.test(waveId) || typeof reason !== 'string') throw new Stage1AuthError(400, 'hub_update_body_invalid');
    const result = await prisma.$transaction((tx) => overrideHubUpdateExpansion(tx, actor, releaseId, waveId, reason), { isolationLevel: 'Serializable', maxWait: 5000, timeout: 15000 });
    return NextResponse.json({ ok: true, ...result }, { headers });
  } catch (error) { return authErrorResponse(error); }
}
