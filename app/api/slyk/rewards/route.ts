import {
  balanceOf,
  getWalletBalances,
  rewardAssetCode,
  rewardAssetSymbol,
} from '@/lib/slyk-client.js';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { economyMeta } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';

const NOT_CASH_NOTE =
  'Optimism reward coins recognize participation in project activities. They are not redeemable for cash or convertible to USD. Upside is recorded participation — not a guaranteed return.';

export async function GET(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const walletId = session.primaryWalletId;
    const balances = walletId ? await getWalletBalances(walletId, { token: session.token }) : [];
    const assetCode = rewardAssetCode();
    const symbol = rewardAssetSymbol();
    const amount = balanceOf(balances, assetCode);

    const fsg = await optimismFsg();
    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    const upside = await incentives.upside.summary(session.userId);
    const economy = economyMeta({ projectSlug: 'optimism', isLauncher: true });

    return Response.json({
      assetCode,
      symbol,
      amount,
      label: `${Number(amount)} ${symbol}`,
      note: NOT_CASH_NOTE,
      notRedeemableForCash: true,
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
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
