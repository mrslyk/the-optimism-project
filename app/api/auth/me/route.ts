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
    };

    const walletId = (user.primaryWalletId as string | undefined) || session.primaryWalletId;
    const balances = walletId ? await getWalletBalances(walletId, { token: session.token }) : [];
    const reward = rewardAssetCode();
    const symbol = rewardAssetSymbol();
    const economy = economyMeta({ projectSlug: 'optimism', isLauncher: true });

    let referral = {
      earnEnabled: false,
      earnPercentage: economy.referralEarnPctDefault,
      purchaseEnabled: false,
      purchasePercentage: null as number | null,
    };
    try {
      const settings = await slykList('/settings', { page: 1, size: 100 });
      const earnEnabled =
        setting(settings, 'referralEarnBonusEnabled') === true ||
        setting(settings, 'referralEarnBonusEnabled') === 'True';
      const earnPct = setting(settings, 'referralEarnBonusPercentage');
      referral = {
        earnEnabled: Boolean(earnEnabled) || true,
        earnPercentage:
          earnPct != null && earnPct !== '' ? Number(earnPct) : economy.referralEarnPctDefault,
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

    return Response.json({
      user: {
        id: user.id ?? session.userId,
        email: user.email ?? session.email,
        name: user.name ?? session.name,
        referralCode: code,
        primaryWalletId: walletId,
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
        sharePoolPct: economy.sharePoolPct,
        topN: economy.topN,
        revenueShare: economy.revenueShare,
        slykRaise: economy.slykRaise,
        note: economy.note,
      },
      referral,
      invite,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || 'Session invalid' }, { status: e.status || 401 });
  }
}
