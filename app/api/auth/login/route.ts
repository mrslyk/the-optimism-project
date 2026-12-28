import { readJson } from '@/lib/fsg/optimism-http';
import {
  jsonWithSetCookie,
  writeSessionCookieValue,
} from '@/lib/session';
import { slykGet, slykRequest } from '@/lib/slyk-client.js';

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    const password = String(body.password ?? '');
    if (!email || !password) {
      return Response.json({ error: 'Email and password required' }, { status: 400 });
    }

    const auth = (await slykRequest('POST', '/auth/token', {
      body: { email, password },
    })) as { token?: string; refreshToken?: string; twoFactorId?: string };

    if (auth.twoFactorId) {
      return Response.json({ error: 'Two-factor auth is enabled; use the Slyk app for now.' }, { status: 403 });
    }

    const validated = (await slykRequest('POST', '/auth/token/validate', {
      body: { token: auth.token },
    })) as { id?: string; user?: Record<string, unknown> };

    const user =
      validated.user ||
      (await slykGet(`/users/${validated.id || (auth as { userId?: string }).userId}`, {}, { token: auth.token }));

    const cookie = writeSessionCookieValue({
      userId: String(user.id),
      token: String(auth.token),
      refreshToken: auth.refreshToken,
      email: user.email != null ? String(user.email) : undefined,
      name: user.name != null ? String(user.name) : undefined,
      primaryWalletId: user.primaryWalletId != null ? String(user.primaryWalletId) : undefined,
      referralCode: user.referralCode != null ? String(user.referralCode) : undefined,
    });

    return jsonWithSetCookie(
      {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          referralCode: user.referralCode,
          primaryWalletId: user.primaryWalletId,
        },
      },
      cookie,
    );
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || 'Invalid credentials' }, { status: e.status || 401 });
  }
}