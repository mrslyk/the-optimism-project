import { clearSessionCookieValue, jsonWithSetCookie, readSession } from '@/lib/session';
import { slykRequest } from '@/lib/slyk-client.js';

export async function POST(req: Request) {
  const session = readSession(req);
  if (session?.refreshToken) {
    try {
      await slykRequest('POST', '/auth/token/revoke', {
        body: { refreshToken: session.refreshToken },
      });
    } catch {
      /* ignore */
    }
  }
  return jsonWithSetCookie({ ok: true }, clearSessionCookieValue());
}