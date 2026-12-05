import { Stage1AuthError } from '@/lib/stage1Auth';

export const headers = { 'Cache-Control': 'no-store' };
export const WAVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;

/** Same-origin, bounded JSON body with exactly the allowed keys. */
export async function readWaveBody(request: Request, keys: string[], maxBytes: number): Promise<Record<string, unknown>> {
  const expectedOrigin = new URL(process.env.NEXT_PUBLIC_APP_URL || request.url).origin;
  if (request.headers.get('origin') !== expectedOrigin) throw new Stage1AuthError(403, 'hub_update_origin_required');
  const text = await request.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Stage1AuthError(413, 'hub_update_body_invalid');
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new Stage1AuthError(400, 'hub_update_body_invalid'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join('|') !== [...keys].sort().join('|')) throw new Stage1AuthError(400, 'hub_update_body_invalid');
  return body as Record<string, unknown>;
}
