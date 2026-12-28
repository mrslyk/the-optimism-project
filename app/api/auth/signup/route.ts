import { readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { queuePendingReward } from '@/lib/incentives/pending-rewards.js';
import { jsonWithSetCookie, writeSessionCookieValue } from '@/lib/session';
import { slykList, slykPost, slykRequest } from '@/lib/slyk-client.js';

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
    const referral = String(body.referral || body.code || '')
      .trim()
      .slice(0, 64);
    const childProject = String(body.childProject || body.child || '')
      .trim()
      .slice(0, 80);
    if (!email || !password) {
      return Response.json({ error: 'Email and password required' }, { status: 400 });
    }

    // Do not force verified — referral/attract coins credit after email verification.
    const payload: Record<string, unknown> = {
      name,
      email,
      password,
    };
    if (referral) payload.code = referral;

    const user = (await slykPost('/users', payload)) as Record<string, unknown>;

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

    let referralQueued = null;
    if (referral) {
      try {
        const fsg = await optimismFsg();
        let referrerId: string | null = null;
        let referrerWallet: string | null = null;
        try {
          const users = await slykList('/users', {
            page: 1,
            size: 5,
            filters: [{ name: 'referralCode', value: referral }],
            authMode: 'apikey',
          });
          referrerId = users[0]?.id ? String(users[0].id) : null;
          referrerWallet = users[0]?.primaryWalletId ? String(users[0].primaryWalletId) : null;
        } catch {
          referrerId = null;
        }
        if (referrerId && referrerId !== String(user.id)) {
          await queuePendingReward(fsg.store, {
            kind: 'referral_signup',
            claimId: `referral:${user.id}:by:${referrerId}`,
            beneficiaryUserId: referrerId,
            beneficiaryWalletId: referrerWallet,
            referredUserId: String(user.id),
            amount: REWARD_AMOUNTS.referral_signup,
            meta: { referralCode: referral },
          });
          referralQueued = {
            referrerId,
            status: 'pending_verification',
            note: 'Referral reward credits after the new account verifies email.',
          };
        }
      } catch {
        /* queue is best-effort; signup must succeed */
      }
    }

    if (childProject) {
      try {
        const fsg = await optimismFsg();
        const child = await fsg.store.getItem(MAIN_TENANT, 'child_project', childProject);
        if (child?.launcherUserId && child.launcherUserId !== String(user.id)) {
          let launcherWallet: string | null = null;
          try {
            const users = await slykList('/users', {
              page: 1,
              size: 1,
              filters: [{ name: 'id', value: child.launcherUserId }],
              authMode: 'apikey',
            });
            launcherWallet = users[0]?.primaryWalletId ? String(users[0].primaryWalletId) : null;
          } catch {
            launcherWallet = null;
          }
          await queuePendingReward(fsg.store, {
            kind: 'attract_user',
            claimId: `attract:${child.project}:user:${user.id}`,
            beneficiaryUserId: child.launcherUserId,
            beneficiaryWalletId: launcherWallet,
            referredUserId: String(user.id),
            childProject: child.project,
            amount: REWARD_AMOUNTS.attract_user,
            meta: {},
          });
        }
      } catch {
        /* attract queue is best-effort */
      }
    }

    return jsonWithSetCookie(
      {
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          referralCode: user.referralCode,
          primaryWalletId: user.primaryWalletId,
          verified: user.verified ?? false,
        },
        referralQueued,
      },
      cookie,
    );
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
