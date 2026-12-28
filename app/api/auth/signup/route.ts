import { readJson } from '@/lib/fsg/optimism-http';
import { jsonWithSetCookie, writeSessionCookieValue } from '@/lib/session';
import { slykPost, slykRequest } from '@/lib/slyk-client.js';

export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    const password = String(body.password ?? '');
    const name =
      String(body.name ?? '')
        .trim()
        .slice(0, 120) || email.split('@')[0];
    if (!email || !password) {
      return Response.json({ error: 'Email and password required' }, { status: 400 });
    }

    const user = (await slykPost('/users', {
      name,
      email,
      password,
      verified: true,
    })) as Record<string, unknown>;

    const auth = (await slykRequest('POST', '/auth/token', {
      body: { email, password },
    })) as { token?: string; refreshToken?: string };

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
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}