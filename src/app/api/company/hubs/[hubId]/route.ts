import { NextResponse } from 'next/server';
import { authErrorResponse, requireEmployee, Stage1AuthError } from '@/lib/stage1Auth';
import { HUB_INVENTORY_ROLES } from '@/lib/companyHubInventoryCore';
import { getHubInventoryDetail } from '@/lib/companyHubInventory';

export const dynamic = 'force-dynamic';

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store, max-age=0', Pragma: 'no-cache', Vary: 'Cookie' } as const;

/** Read-only Hub detail. The same CXO check as the list; no assignment or support ticket is involved. */
export async function GET(request: Request, context: { params: Promise<{ hubId: string }> }) {
  try {
    await requireEmployee(request, [...HUB_INVENTORY_ROLES]);
    const { hubId } = await context.params;
    const detail = await getHubInventoryDetail(hubId);
    if (!detail) throw new Stage1AuthError(404, 'hub_not_found', 'This Hub could not be found');
    return NextResponse.json({ ok: true, ...detail }, { headers: PRIVATE_HEADERS });
  } catch (error) { return authErrorResponse(error); }
}
