import { readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';
import { slykList, slykPost } from '@/lib/slyk-client.js';

export async function GET() {
  try {
    const tasks = await slykList('/tasks', { page: 1, size: 50 });
    return Response.json({ tasks });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}

async function recordTaskReward(session: {
  userId: string;
  primaryWalletId?: string;
}, taskId: string, meta: Record<string, unknown> = {}) {
  const fsg = await optimismFsg();
  const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
  const amount = REWARD_AMOUNTS.complete_task;
  // Durable claim is the idempotency key — Slyk does not dedupe by externalReference.
  // Pay from master when a wallet exists; otherwise record upside-only claim.
  return incentives.granter.grant({
    userId: session.userId,
    walletId: session.primaryWalletId,
    kind: 'complete_task',
    claimId: `task:${taskId}:user:${session.userId}`,
    amount,
    description: `Task complete ${taskId}`,
    meta: { taskId, ...meta },
    skipTransfer: !session.primaryWalletId,
  });
}

export async function POST(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const body = await readJson(req);
    const taskId = String(body.taskId ?? '').trim();
    if (!taskId) {
      return Response.json({ error: 'taskId required' }, { status: 400 });
    }

    let slykResult: unknown = null;
    let slykAlready = false;
    try {
      slykResult = await slykPost(
        `/tasks/${encodeURIComponent(taskId)}/complete`,
        { userId: session.userId },
        { token: session.token },
      );
    } catch (err) {
      const e = err as { message?: string };
      if (/already|completed/i.test(e.message || '')) {
        slykAlready = true;
      } else {
        throw err;
      }
    }

    const grant = await recordTaskReward(session, taskId, { slykAlready });

    return Response.json({
      ok: true,
      result: slykResult,
      alreadyCompleted: slykAlready,
      reward: {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.complete_task,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
        claimId: `task:${taskId}:user:${session.userId}`,
      },
      upside: grant.upside,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
