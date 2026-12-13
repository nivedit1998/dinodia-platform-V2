import crypto from 'node:crypto';
import type { RestObservation } from '@/lib/hubUpdateLifecycle';

// The Platform cannot trust a Hub's clock, or the age of a queued status event, to decide that an updater
// reading is newer than a lease. So it hands the Hub a signed stamp of its OWN time in each poll response.
// The Hub keeps it, reads its updater afterwards, and sends both on a later poll: the reading is then known
// to be newer than the stamp.

function key(env: NodeJS.ProcessEnv): Buffer | null {
  const secret = String(env.DINODIA_APP_SESSION_PRIVATE_KEY ?? '');
  return secret ? crypto.createHash('sha256').update(`dinodia-ota-observation:${secret}`).digest() : null;
}
const mac = (secret: Buffer, hubInstallationId: string, askedAt: string) => crypto.createHmac('sha256', secret).update(`${hubInstallationId}:${askedAt}`).digest('base64url');

export function issueObservationStamp(hubInstallationId: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = key(env);
  return secret ? `${now.getTime()}.${mac(secret, hubInstallationId, String(now.getTime()))}` : null;
}

const text = (value: unknown, max = 96) => (typeof value === 'string' && value.length <= max ? value : null);

/** The reading in a poll body, or null unless it is complete and carries this Hub's own stamp. */
export function parseObservation(value: unknown, hubInstallationId: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): RestObservation | null {
  const secret = key(env);
  if (!secret || !value || typeof value !== 'object' || Array.isArray(value)) return null;
  const reading = value as Record<string, unknown>;
  const [askedAt, signature] = String(reading.stamp ?? '').split('.');
  if (!/^\d{13}$/.test(askedAt) || !signature) return null;
  const expected = Buffer.from(mac(secret, hubInstallationId, askedAt));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied) || Number(askedAt) > now.getTime() + 60_000) return null;
  const phase = text(reading.phase), phaseDetail = text(reading.phaseDetail);
  if (phase === null || phaseDetail === null || typeof reading.busy !== 'boolean' || typeof reading.manualRecovery !== 'boolean' || typeof reading.deferred !== 'boolean') return null;
  return { askedAt: new Date(Number(askedAt)), busy: reading.busy, manualRecovery: reading.manualRecovery, deferred: reading.deferred, phase, phaseDetail, resultCode: text(reading.resultCode) };
}
