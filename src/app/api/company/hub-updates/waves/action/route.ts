import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployeeRecentAuth, Stage1AuthError } from '@/lib/stage1Auth';
import { transitionHubUpdateWave } from '@/lib/hubUpdateWaves';
import { headers, readWaveBody, WAVE_ID } from '../shared';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Pause or stop a whole wave (CXO or Senior Operations Manager: a stop never waits for the CXO);
// resuming re-opens a path to production Homes, so it needs the CXO.
export async function POST(request: Request) {
  try {
    const actor = await requireEmployeeRecentAuth(request, ['CXO', 'SENIOR_OPERATIONS_MANAGER']);
    const body = await readWaveBody(request, ['releaseId', 'waveId', 'action'], 512);
    const { releaseId, waveId, action } = body;
    if (typeof releaseId !== 'string' || !WAVE_ID.test(releaseId) || typeof waveId !== 'string' || !WAVE_ID.test(waveId)
      || (action !== 'pause' && action !== 'resume' && action !== 'revoke')) throw new Stage1AuthError(400, 'hub_update_body_invalid');
    if (action === 'resume' && actor.role !== 'CXO') throw new Stage1AuthError(403, 'employee_role_denied');
    const result = await prisma.$transaction((tx) => transitionHubUpdateWave(tx, actor, releaseId, waveId, action), { isolationLevel: 'Serializable', maxWait: 5000, timeout: 15000 });
    return NextResponse.json({ ok: true, ...result }, { headers });
  } catch (error) { return authErrorResponse(error); }
}
