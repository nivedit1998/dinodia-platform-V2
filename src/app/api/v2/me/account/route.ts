import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { nativeV1ErrorResponse } from '@/lib/contracts/nativeV1Error';
import { recordFailedAuthentication, requireCustomerAccountSession, Stage1AuthError } from '@/lib/stage1Auth';
import { verifyPassword } from '@/lib/passwords';
import { enforcePersistentRateLimit } from '@/lib/rateLimit';
import { accountDeletionPreview, deleteCustomerAccount } from '@/lib/accountDeletion';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NO_STORE = { headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } };
// Leaving must not depend on first agreeing to new terms or finishing a profile.
const SESSION = { allowPolicyGate: true, allowUsernameSetup: true };

/** What deleting this account would involve, so the person can be walked through it. */
export async function GET(request: Request) {
  try {
    const customer = await requireCustomerAccountSession(request, SESSION);
    return NextResponse.json(await accountDeletionPreview(customer.id), NO_STORE);
  } catch (error) { return nativeV1ErrorResponse(error); }
}

export async function DELETE(request: Request) {
  try {
    const customer = await requireCustomerAccountSession(request, SESSION);
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || Array.isArray(body) || Object.keys(body).sort().join(',') !== 'password,sharedMembershipIds'
      || typeof body.password !== 'string' || !body.password || body.password.length > 1024
      || !Array.isArray(body.sharedMembershipIds) || body.sharedMembershipIds.length > 200
      || !body.sharedMembershipIds.every((id) => typeof id === 'string' && UUID.test(id))) {
      throw new Stage1AuthError(400, 'VALIDATION_FAILED', 'Enter your password to delete your account');
    }
    await enforcePersistentRateLimit(`customer-account-delete:${customer.id}`, 5, 15 * 60 * 1000);
    const account = await prisma.customerAccount.findUnique({ where: { id: customer.id }, select: { passwordHash: true } });
    if (!account || !(await verifyPassword(body.password, account.passwordHash))) {
      await recordFailedAuthentication('customer_account_delete', customer.id).catch(() => undefined);
      throw new Stage1AuthError(403, 'STEP_UP_FAILED', 'That password isn’t right');
    }
    return NextResponse.json(await deleteCustomerAccount({ accountId: customer.id,
      sharedMembershipIds: body.sharedMembershipIds as string[] }), NO_STORE);
  } catch (error) { return nativeV1ErrorResponse(error); }
}
