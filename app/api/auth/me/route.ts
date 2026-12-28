import {
  balanceOf,
  getWalletBalances,
  rewardAssetCode,
  rewardAssetSymbol,
  slykRequest,
} from '@/lib/slyk-client.js';
import { readSession } from '@/lib/session';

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

    return Response.json({
      user: {
        id: user.id ?? session.userId,
        email: user.email ?? session.email,
        name: user.name ?? session.name,
        referralCode: user.referralCode ?? session.referralCode,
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
      },
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || 'Session invalid' }, { status: e.status || 401 });
  }
}