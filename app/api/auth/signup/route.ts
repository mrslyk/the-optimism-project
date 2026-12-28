import { readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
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

    const payload: Record<string, unknown> = {
      name,
      email,
      password,
      verified: true,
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

    // Referral + attract rewards (server-side, idempotent). Slyk Growth may also pay %.
    let referralReward = null;
    if (referral) {
      try {
        const fsg = await optimismFsg();
        const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
        // Resolve referrer by referralCode when possible.
        let referrerId: string | null = null;
        try {
          const users = await slykList('/users', {
            page: 1,
            size: 5,
            filters: [{ name: 'referralCode', value: referral }],
          });
          referrerId = users[0]?.id ? String(users[0].id) : null;
        } catch {
          referrerId = null;
        }
        if (referrerId && referrerId !== String(user.id)) {
          const grant = await incentives.granter.grant({
            userId: referrerId,
            walletId: undefined,
            kind: 'referral_signup',
            claimId: `referral:${user.id}:by:${referrerId}`,
            amount: REWARD_AMOUNTS.referral_signup,
            description: `Referral signup ${email}`,
            meta: { referredUserId: user.id, referralCode: referral },
            skipTransfer: true, // upside + claim; Slyk Growth % may pay coins separately
          });
          referralReward = {
            referrerId,
            amount: grant.claim?.amount,
            alreadyClaimed: Boolean(grant.alreadyClaimed),
          };

        }
      } catch {
        /* referral bonus is best-effort; signup must succeed */
      }
    }

    if (childProject) {
      try {
        const fsg = await optimismFsg();
        const child = await fsg.store.getItem(MAIN_TENANT, 'child_project', childProject);
        if (child?.launcherUserId && child.launcherUserId !== String(user.id)) {
          const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
          await incentives.granter.grant({
            userId: child.launcherUserId,
            kind: 'attract_user',
            claimId: `attract:${child.project}:user:${user.id}`,
            amount: REWARD_AMOUNTS.attract_user,
            description: `Attracted user to ${child.project}`,
            childProject: child.project,
            meta: { referredUserId: user.id },
            skipTransfer: true,
          });
        }
      } catch {
        /* attract is best-effort */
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
        },
        referralReward,
      },
      cookie,
    );
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
