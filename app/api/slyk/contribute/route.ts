import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';
import { createHash } from 'node:crypto';

/** Signed-in contribution → idempotent reward + upside (server-verified). */
export async function POST(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const body = await readJson(req);
    const topic = field(body.topic, 120) || 'contribution';
    const message = field(body.message, 5000);
    if (!message || message.length < 20) {
      return Response.json({ error: 'Contribution message required (at least 20 characters)' }, { status: 400 });
    }

    const digest = createHash('sha256')
      .update(`${session.userId}|${topic}|${message}`)
      .digest('hex')
      .slice(0, 32);
    const claimId = `contribute:${digest}`;

    const fsg = await optimismFsg();
    // Persist contribution blob under the launcher tenant (narrow store scope).
    await fsg.store.putItem(MAIN_TENANT, 'contribution', claimId, {
      userId: session.userId,
      topic,
      message,
      createdAt: new Date().toISOString(),
    }, { ifAbsent: true }).catch((err: { code?: string }) => {
      if (err?.code !== 'CONDITION_FAILED') throw err;
    });

    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    const grant = await incentives.granter.grant({
      userId: session.userId,
      walletId: session.primaryWalletId,
      kind: 'contribute',
      claimId,
      amount: REWARD_AMOUNTS.contribute,
      description: `Contribution: ${topic}`,
      meta: { topic },
      skipTransfer: !session.primaryWalletId,
    });

    return Response.json({
      ok: true,
      contributionId: claimId,
      reward: {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.contribute,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
      },
      upside: grant.upside,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string; code?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
