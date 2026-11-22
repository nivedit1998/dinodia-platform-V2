import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployee, requireEmployeeRecentAuth, Stage1AuthError } from '@/lib/stage1Auth';
import { approvalSummary, classifyProgress, createHubUpdateOffer, otaOffersEnabled, type OfferInput } from '@/lib/hubUpdateOffers';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'no-store' };

// Read-only per-Hub release progress. Distinguishes offered / downloaded / deferred / installing /
// locally healthy / cloud confirmed / rolled back / failed / stale, and never reads a stale
// report as proof of anything.
export async function GET(request: Request) {
  try {
    await requireEmployee(request, ['CXO', 'SENIOR_OPERATIONS_MANAGER']);
    const now = new Date();
    const rows = await prisma.hubUpdateOffer.findMany({ orderBy: { createdAt: 'desc' }, take: 50, include: { hubInstallation: { select: {
      id: true, serialNumberSnapshot: true, updatePhase: true, updateReleaseId: true, updateAttemptId: true, activeReleaseVersion: true, updateResultCode: true,
      updateStatusAt: true, updateBusy: true, lastSuccessfulSyncAt: true, lastSeenAt: true, updaterTrustState: true } } } });
    return NextResponse.json({ ok: true, offersEnabled: otaOffersEnabled(), generatedAt: now.toISOString(), offers: rows.map((row) => ({
      id: row.id, hubInstallationId: row.hubInstallationId, hubSerial: row.hubInstallation.serialNumberSnapshot, releaseId: row.releaseId, releaseVersion: row.releaseVersion,
      sequence: row.sequence, mode: row.mode, state: row.state, manifestDigest: row.manifestDigest, expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(), createdByEmployeeId: row.createdByEmployeeId, lastOfferedAt: row.lastOfferedAt ? row.lastOfferedAt.toISOString() : null, offerCount: row.offerCount,
      approval: approvalSummary(row),
      progress: classifyProgress(row, row.hubInstallation, now),
      hub: { trustState: row.hubInstallation.updaterTrustState, activeReleaseVersion: row.hubInstallation.activeReleaseVersion, lastSeenAt: row.hubInstallation.lastSeenAt ? row.hubInstallation.lastSeenAt.toISOString() : null,
        updateStatusAt: row.hubInstallation.updateStatusAt ? row.hubInstallation.updateStatusAt.toISOString() : null },
    })) }, { headers });
  } catch (error) { return authErrorResponse(error); }
}

// Creating an offer is a sensitive action: CXO only, with a recent sign-in, same-origin, bounded body.
export async function POST(request: Request) {
  try {
    const actor = await requireEmployeeRecentAuth(request, ['CXO']);
    const expectedOrigin = new URL(process.env.NEXT_PUBLIC_APP_URL || request.url).origin;
    if (request.headers.get('origin') !== expectedOrigin) throw new Stage1AuthError(403, 'hub_update_origin_required');
    const text = await request.text();
    if (Buffer.byteLength(text) > 20 * 1024) throw new Stage1AuthError(413, 'hub_update_body_invalid');
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new Stage1AuthError(400, 'hub_update_body_invalid'); }
    const input = body as { hubInstallationId?: unknown; mode?: unknown; envelope?: unknown } | null;
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).sort().join('|') !== 'envelope|hubInstallationId|mode'
      || typeof input.hubInstallationId !== 'string' || !uuid.test(input.hubInstallationId) || (input.mode !== 'STAGE' && input.mode !== 'ACTIVATE')) throw new Stage1AuthError(400, 'hub_update_body_invalid');
    const offer: OfferInput = { hubInstallationId: input.hubInstallationId, mode: input.mode, envelope: input.envelope };
    const result = await prisma.$transaction((tx) => createHubUpdateOffer(tx, actor, offer), { maxWait: 5000, timeout: 15000 });
    return NextResponse.json({ ok: true, ...result }, { status: result.idempotent ? 200 : 201, headers });
  } catch (error) { return authErrorResponse(error); }
}
