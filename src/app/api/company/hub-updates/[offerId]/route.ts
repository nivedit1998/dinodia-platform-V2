import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authErrorResponse, requireEmployeeRecentAuth, Stage1AuthError } from '@/lib/stage1Auth';
import { transitionHubUpdateOffer } from '@/lib/hubUpdateOffers';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'no-store' };

// Pause / resume / revoke. Stopping is deliberately available to the operations manager as well,
// because a stop must never wait for the CXO. Pause stops NEW offers immediately; a Hub that is
// offline keeps no authority beyond the signed manifest's own (short) expiry.
export async function POST(request: Request, context: { params: Promise<{ offerId: string }> }) {
  try {
    const actor = await requireEmployeeRecentAuth(request, ['CXO', 'SENIOR_OPERATIONS_MANAGER']);
    const { offerId } = await context.params;
    if (!uuid.test(offerId)) throw new Stage1AuthError(400, 'hub_update_body_invalid');
    const expectedOrigin = new URL(process.env.NEXT_PUBLIC_APP_URL || request.url).origin;
    if (request.headers.get('origin') !== expectedOrigin) throw new Stage1AuthError(403, 'hub_update_origin_required');
    const text = await request.text();
    if (Buffer.byteLength(text) > 512) throw new Stage1AuthError(413, 'hub_update_body_invalid');
    let body: { action?: unknown } | null;
    try { body = JSON.parse(text); } catch { throw new Stage1AuthError(400, 'hub_update_body_invalid'); }
    const action = body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).join('|') === 'action' ? body.action : null;
    if (action !== 'pause' && action !== 'resume' && action !== 'revoke') throw new Stage1AuthError(400, 'hub_update_body_invalid');
    // Resuming re-opens a path to production Homes, so it needs the CXO.
    if (action === 'resume' && actor.role !== 'CXO') throw new Stage1AuthError(403, 'employee_role_denied');
    const result = await prisma.$transaction((tx) => transitionHubUpdateOffer(tx, actor, offerId, action), { maxWait: 5000, timeout: 15000 });
    return NextResponse.json({ ok: true, ...result }, { headers });
  } catch (error) { return authErrorResponse(error); }
}
