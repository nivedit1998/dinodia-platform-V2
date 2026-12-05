import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployee } from '@/lib/stage1Auth';
import { previewHubUpdateWave } from '@/lib/hubUpdateWaves';
import { headers, readWaveBody } from '../shared';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Read-only: shows exactly which Hubs, release, window and validity a signed manifest would start.
export async function POST(request: Request) {
  try {
    await requireEmployee(request, ['CXO']);
    const body = await readWaveBody(request, ['envelope'], 20 * 1024);
    const preview = await prisma.$transaction((tx) => previewHubUpdateWave(tx, body.envelope));
    return NextResponse.json({ ok: true, ...preview }, { headers });
  } catch (error) { return authErrorResponse(error); }
}
