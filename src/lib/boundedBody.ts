import { Stage1AuthError } from './stage1Auth';

/** Reads a request body, stopping as soon as it is over the limit, whether or not its length was declared. */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const tooLarge = () => new Stage1AuthError(413, 'hub_body_too_large', 'The hub request is too large');
  if (Number(request.headers.get('content-length') || 0) > maxBytes) throw tooLarge();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw tooLarge(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw new Stage1AuthError(400, 'invalid_hub_body', 'The hub request body is invalid'); }
}
