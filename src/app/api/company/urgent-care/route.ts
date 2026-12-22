import { NextResponse } from 'next/server';
import { authErrorResponse, requireEmployee } from '@/lib/stage1Auth';
import { HUB_INVENTORY_ROLES } from '@/lib/companyHubInventoryCore';
import { getUrgentCare } from '@/lib/urgentCare';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    await requireEmployee(request, [...HUB_INVENTORY_ROLES]);
    return NextResponse.json({ ok: true, homes: await getUrgentCare() }, {
      headers: { 'Cache-Control': 'private, no-store, max-age=0', Vary: 'Cookie' },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
