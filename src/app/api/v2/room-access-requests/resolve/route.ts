import { NextResponse } from 'next/server';
import { validateCustomerRoomQrScanRequest } from '@/lib/contracts/dinodiaV1';
import { nativeV1ErrorResponse } from '@/lib/contracts/nativeV1Error';
import { resolveSignedInCustomerRoomQr } from '@/lib/customerRoomAccess';
import { enforcePersistentRateLimit } from '@/lib/rateLimit';
import { requireCustomerAccountSession, Stage1AuthError } from '@/lib/stage1Auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const customer = await requireCustomerAccountSession(request);
    const body = await request.json().catch(() => null);
    if (!validateCustomerRoomQrScanRequest(body)) {
      throw new Stage1AuthError(400, 'VALIDATION_FAILED', 'Scan a current Dinodia Room QR');
    }
    await enforcePersistentRateLimit(`signed-in-room-qr:${customer.id}`, 30, 15 * 60 * 1000);
    const result = await resolveSignedInCustomerRoomQr(body.reference, customer);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
  } catch (error) { return nativeV1ErrorResponse(error); }
}
