import { NextResponse } from 'next/server';
import { authErrorResponse, requireEmployee, Stage1AuthError } from '@/lib/stage1Auth';
import { HUB_INVENTORY_ROLES, parseHubInventoryQuery } from '@/lib/companyHubInventoryCore';
import { listHubInventory } from '@/lib/companyHubInventory';

export const dynamic = 'force-dynamic';

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store, max-age=0', Pragma: 'no-cache', Vary: 'Cookie' } as const;

/** Read-only fleet list. CXO only, checked against the database on every request. */
export async function GET(request: Request) {
  try {
    await requireEmployee(request, [...HUB_INVENTORY_ROLES]);
    const parsed = parseHubInventoryQuery(new URL(request.url).searchParams);
    if (!parsed.ok) throw new Stage1AuthError(400, 'hub_inventory_query_invalid', parsed.message);
    const page = await listHubInventory(parsed.value);
    return NextResponse.json({ ok: true, ...page }, { headers: PRIVATE_HEADERS });
  } catch (error) { return authErrorResponse(error); }
}
