import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployee, requireEmployeeRecentAuth, Stage1AuthError } from '@/lib/stage1Auth';
import { otaOffersEnabled } from '@/lib/hubUpdateOffers';
import { listHubUpdateRollouts, startHubUpdateWave } from '@/lib/hubUpdateWaves';
import { headers, readWaveBody } from './shared';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Rollouts grouped by release and wave, with honest per-Hub progress. CXO and Senior Operations
// Manager may read it, because both may stop a wave.
export async function GET(request: Request) {
  try {
    await requireEmployee(request, ['CXO', 'SENIOR_OPERATIONS_MANAGER']);
    const now = new Date();
    const rollouts = await prisma.$transaction((tx) => listHubUpdateRollouts(tx, now));
    return NextResponse.json({ ok: true, offersEnabled: otaOffersEnabled(), maxWaveHubs: Math.max(1, Number(process.env.DINODIA_OTA_MAX_TARGET_HUBS || 1) || 1), generatedAt: now.toISOString(), rollouts }, { headers });
  } catch (error) { return authErrorResponse(error); }
}

// Start one wave from a Mac-signed manifest. CXO only, recent sign-in, the approver must echo the
// manifest digest shown in the preview, and the whole wave is created or nothing is.
export async function POST(request: Request) {
  try {
    const actor = await requireEmployeeRecentAuth(request, ['CXO']);
    const body = await readWaveBody(request, ['envelope', 'confirmManifestDigest'], 20 * 1024);
    if (typeof body.confirmManifestDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.confirmManifestDigest)) throw new Stage1AuthError(400, 'hub_update_body_invalid');
    const result = await prisma.$transaction((tx) => startHubUpdateWave(tx, actor, body.envelope, body.confirmManifestDigest as string),
      { isolationLevel: 'Serializable', maxWait: 5000, timeout: 15000 });
    return NextResponse.json({ ok: true, ...result }, { status: result.idempotent ? 200 : 201, headers });
  } catch (error) { return authErrorResponse(error); }
}
