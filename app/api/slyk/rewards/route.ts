import {
  balanceOf,
  getWalletBalances,
  rewardAssetCode,
  rewardAssetSymbol,
} from '@/lib/slyk-client.js';
import { readSession } from '@/lib/session';

const NOT_CASH_NOTE =
  'Optimism reward coins recognize participation in project activities. They are not redeemable for cash or convertible to USD.';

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

    return Response.json({
      assetCode,
      symbol,
      amount,
      label: `${Number(amount)} ${symbol}`,
      note: NOT_CASH_NOTE,
      notRedeemableForCash: true,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}