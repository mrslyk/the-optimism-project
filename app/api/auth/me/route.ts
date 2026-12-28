import { resolveUserVerified } from '@/lib/auth/verified.js';
import {
  balanceOf,
  getWalletBalances,
  rewardAssetCode,
  rewardAssetSymbol,
  slykList,
  slykRequest,
} from '@/lib/slyk-client.js';
import { optimismFsg, siteOrigin } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { economyMeta } from '@/lib/incentives/economy.js';
import { settlePendingRewardsForUser } from '@/lib/incentives/pending-rewards.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';

function setting(settings: { code?: string; value?: unknown }[], code: string) {
  return settings.find((s) => s.code === code)?.value;
}

export async function GET(req: Request) {
  const session = readSession(req);
  if (!session?.userId) {
    return Response.json({ user: null }, { status: 401 });
  }

  try {
    const validated = (await slykRequest('POST', '/auth/token/validate', {
      body: { token: session.token },
      token: session.token,
    })) as { user?: Record<string, unknown>; id?: string };

    const user = validated.user || {
      id: session.userId,
      email: session.email,
      name: session.name,
      referralCode: session.referralCode,
      primaryWalletId: session.primaryWalletId,
      verified: false,
    };

    const userId = String(user.id ?? session.userId);
    const walletId = (user.primaryWalletId as string | undefined) || session.primaryWalletId;
    const balances = walletId ? await getWalletBalances(walletId, { token: session.token }) : [];
    const reward = rewardAssetCode();
    const symbol = rewardAssetSymbol();
    const economy = economyMeta({ projectSlug: 'optimism', isLauncher: true });
    const verified = await resolveUserVerified(user, userId);

    let referral = {
      earnEnabled: false,
      earnPercentage: null as number | null,
      purchaseEnabled: false,
      purchasePercentage: null as number | null,
    };
    try {
      const settings = await slykList('/settings', { page: 1, size: 100, authMode: 'apikey' });
      const earnEnabled =
        setting(settings, 'referralEarnBonusEnabled') === true ||
        setting(settings, 'referralEarnBonusEnabled') === 'True';
      const earnPct = setting(settings, 'referralEarnBonusPercentage');
      referral = {
        earnEnabled: Boolean(earnEnabled),
        // Only surface a percentage that exists on the live Slyk tenant — never invent 10%.
        earnPercentage:
          earnPct != null && earnPct !== '' && Number.isFinite(Number(earnPct))
            ? Number(earnPct)
            : null,
        purchaseEnabled:
          setting(settings, 'referralPurchaseBonusEnabled') === true ||
          setting(settings, 'referralPurchaseBonusEnabled') === 'True',
        purchasePercentage: (() => {
          const p = setting(settings, 'referralPurchaseBonusPercentage');
          return p != null && p !== '' ? Number(p) : null;
        })(),
      };
    } catch {
      /* optional */
    }

    const fsg = await optimismFsg();
    let pendingSettled = null;
    try {
      pendingSettled = await settlePendingRewardsForUser(fsg, {
        referredUserId: userId,
        referredVerified: Boolean(verified),
      });
    } catch {
      pendingSettled = null;
    }

    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    const upside = await incentives.upside.summary(session.userId);

    const origin = siteOrigin().replace(/\/$/, '');
    const code = (user.referralCode as string | undefined) || session.referralCode;
    const invite = code
      ? {
          referralCode: code,
          url: `${origin}/sign-in?referral=${encodeURIComponent(code)}`,
        }
      : null;

    const childProjects: {
      project: string;
      role: 'launcher' | 'member';
      rewardAssetCode?: string | null;
    }[] = [];
    const seen = new Set<string>();
    try {
      const launched = (await fsg.store.queryItems(MAIN_TENANT, 'child_project')) || [];
      for (const row of launched) {
        const project = String(row.project || row.id || '');
        if (!project || row.launcherUserId !== userId || seen.has(project)) continue;
        seen.add(project);
        childProjects.push({
          project,
          role: 'launcher',
          rewardAssetCode: row.rewardAsset?.code || row.rewardAssetCode || null,
        });
      }
      const slyks = (await fsg.store.queryItems(MAIN_TENANT, 'child_slyk')) || [];
      for (const row of slyks) {
        const project = String(row.project || row.id || '');
        if (!project || seen.has(project)) continue;
        const mapId = `${project}:${userId}`.replace(/[^A-Za-z0-9_.:@-]+/g, '_').slice(0, 128);
        const part = await fsg.store.getItem(project, 'child_participant', mapId);
        if (part?.userId) {
          seen.add(project);
          childProjects.push({
            project,
            role: 'member',
            rewardAssetCode: row.rewardAssetCode || null,
          });
        }
      }
    } catch {
      /* optional */
    }

    return Response.json({
      user: {
        id: userId,
        email: user.email ?? session.email,
        name: user.name ?? session.name,
        referralCode: code,
        primaryWalletId: walletId,
        verified: Boolean(verified),
      },
      balances: balances.map((b) => ({
        assetCode: b.assetCode,
        amount: b.amount,
        label:
          b.assetCode === reward
            ? `${Number(b.amount)} ${symbol}`
            : `${b.amount} ${String(b.assetCode).toUpperCase()}`,
      })),
      reward: {
        assetCode: reward,
        symbol,
        amount: balanceOf(balances, reward),
        label: `${Number(balanceOf(balances, reward))} ${symbol}`,
        notRedeemableForCash: true,
      },
      howToEarn: economy.howToEarn,
      upside,
      economy: {
        hardCap: economy.hardCap,
        topN: economy.topN,
        revenueShare: economy.revenueShare,
        slykRaise: economy.slykRaise,
        note: economy.note,
      },
      referral,
      invite,
      childProjects,
      pendingRewardsSettled: pendingSettled?.settled || [],
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || 'Session invalid' }, { status: e.status || 401 });
  }
}
