import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';
import { createSlykApiClient, slykList, slykPost } from '@/lib/slyk-client.js';

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const project = String(url.searchParams.get('project') || '').trim();
    if (project && project !== 'optimism' && project !== MAIN_TENANT) {
      const fsg = await optimismFsg();
      const creds = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', project);
      if (!creds?.apiKey) {
        return Response.json({ error: 'Child project Slyk not configured' }, { status: 404 });
      }
      const api = createSlykApiClient({ apiKey: creds.apiKey });
      const tasks = await api.listTasks();
      return Response.json({ tasks, project, rewardAssetCode: creds.rewardAssetCode || null });
    }
    const tasks = await slykList('/tasks', { page: 1, size: 50 });
    return Response.json({ tasks, project: 'optimism' });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}

async function recordTaskReward(
  session: { userId: string; primaryWalletId?: string },
  taskId: string,
  {
    project,
    meta = {},
  }: { project?: string | null; meta?: Record<string, unknown> } = {},
) {
  const fsg = await optimismFsg();
  const child = project && project !== 'optimism' && project !== MAIN_TENANT ? project : null;
  const incentives = child
    ? await optimismIncentives(fsg, {
        tenant: child,
        projectSlug: child,
        isLauncher: false,
      })
    : await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });

  const amount = REWARD_AMOUNTS.complete_task;
  return incentives.granter.grant({
    userId: session.userId,
    walletId: session.primaryWalletId,
    kind: 'complete_task',
    claimId: child
      ? `task:${child}:${taskId}:user:${session.userId}`
      : `task:${taskId}:user:${session.userId}`,
    amount,
    description: child ? `Task complete ${taskId} on ${child}` : `Task complete ${taskId}`,
    childProject: child,
    meta: { taskId, project: child || 'optimism', ...meta },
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
    const project = field(body.project, 80) || '';
    if (!taskId) {
      return Response.json({ error: 'taskId required' }, { status: 400 });
    }

    let slykResult: unknown = null;
    let slykAlready = false;
    const child = project && project !== 'optimism' ? project : null;

    if (child) {
      const fsg = await optimismFsg();
      const creds = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', child);
      if (!creds?.apiKey) {
        return Response.json({ error: 'Child project Slyk not configured' }, { status: 404 });
      }
      try {
        // Complete on the child's Slyk tenant using that child's apikey.
        slykResult = await slykPost(
          `/tasks/${encodeURIComponent(taskId)}/complete`,
          { userId: session.userId },
          { apiKey: creds.apiKey, authMode: 'apikey' },
        );
      } catch (err) {
        const e = err as { message?: string };
        if (/already|completed/i.test(e.message || '')) {
          slykAlready = true;
        } else {
          // Still grant server-side reward; claim is durable on the child tenant.
          slykResult = { deferred: true, error: e.message };
        }
      }
    } else {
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
    }

    const grant = await recordTaskReward(session, taskId, {
      project: child,
      meta: { slykAlready },
    });

    return Response.json({
      ok: true,
      project: child || 'optimism',
      result: slykResult,
      alreadyCompleted: slykAlready,
      reward: {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.complete_task,
        assetCode: grant.claim?.assetCode || null,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
        claimId: child
          ? `task:${child}:${taskId}:user:${session.userId}`
          : `task:${taskId}:user:${session.userId}`,
      },
      upside: grant.upside,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
