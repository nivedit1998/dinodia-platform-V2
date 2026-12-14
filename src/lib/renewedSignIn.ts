import type { Prisma } from '@prisma/client';

/**
 * The app renews its sign-in when it comes back into view, which includes right after a phone confirmation. A confirmed
 * action already on its way was then judged against the retired sign-in and failed. These helpers let it finish against
 * the replacement, and only when the retirement was an ordinary renewal a moment ago.
 */
export const RENEWAL_GRACE_MS = 60_000;

type Db = Pick<Prisma.TransactionClient, 'customerSession' | 'stepUpAuthorization'>;
type SignIn = { sessionId: string; accountId: string; trustedDeviceId: string };

async function justRenewed(db: Db, input: SignIn, now: Date) {
  return db.customerSession.findFirst({
    where: { id: input.sessionId, customerAccountId: input.accountId, trustedDeviceId: input.trustedDeviceId,
      revokeReason: 'refresh_token_rotated', revokedAt: { gte: new Date(now.getTime() - RENEWAL_GRACE_MS) } },
    select: { sessionFamilyId: true, securityVersion: true, trustedDeviceSessionVersion: true },
  });
}

/**
 * The live sign-in that replaced this one moments ago, or null. A password or email change bumps the security version, a
 * removed phone bumps the device version and signing out revokes the family, so none of them yields a replacement.
 */
export async function renewedSignIn(db: Db, input: SignIn, now = new Date()) {
  const retired = await justRenewed(db, input, now);
  if (!retired) return null;
  return db.customerSession.findFirst({
    where: { sessionFamilyId: retired.sessionFamilyId, customerAccountId: input.accountId, trustedDeviceId: input.trustedDeviceId,
      securityVersion: retired.securityVersion, trustedDeviceSessionVersion: retired.trustedDeviceSessionVersion,
      revokedAt: null, expiresAt: { gt: now }, absoluteExpiresAt: { gt: now } },
    orderBy: { issuedAt: 'desc' },
    select: { id: true, customerAccountId: true, trustedDeviceId: true, refreshTokenHash: true, accessTokenHash: true,
      accessTokenExpiresAt: true, securityVersion: true, trustedDeviceSessionVersion: true, revokedAt: true, expiresAt: true,
      absoluteExpiresAt: true,
      trustedDevice: { select: { customerAccountId: true, sessionVersion: true, revokedAt: true } } },
  });
}

/**
 * The sign-in a phone confirmation belongs to: normally the current one. If the app renewed between confirming and
 * sending, it is the one just replaced; anything else returns the current one, so the confirmation is refused.
 */
export async function confirmationSessionId(db: Db, input: SignIn & { proofHash: string }, now = new Date()): Promise<string> {
  const proof = await db.stepUpAuthorization.findFirst({
    where: { nonceHash: input.proofHash, customerAccountId: input.accountId, trustedDeviceId: input.trustedDeviceId },
    select: { customerSessionId: true },
  });
  const confirmedOn = proof?.customerSessionId;
  if (!confirmedOn || confirmedOn === input.sessionId) return input.sessionId;
  const replacement = await renewedSignIn(db, { ...input, sessionId: confirmedOn }, now);
  return replacement?.id === input.sessionId ? confirmedOn : input.sessionId;
}
