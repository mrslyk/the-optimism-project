import { resolveUserVerified } from '@/lib/auth/verified.js';
import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { ensureChildParticipant } from '@/lib/incentives/child-user.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';
import { createSlykApiClient, slykGet, slykList, slykPost, slykRequest } from '@/lib/slyk-client.js';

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

    const child = project && project !== 'optimism' && project !== MAIN_TENANT ? project : null;

    // Validate session user (and email verification for child rewards).
    const validated = (await slykRequest('POST', '/auth/token/validate', {
      body: { token: session.token },
      token: session.token,
    })) as { user?: Record<string, unknown> };
    const user = validated.user || {
      id: session.userId,
      email: session.email,
      name: session.name,
      verified: false,
    };
    const email = String(user.email || session.email || '')
      .trim()
      .toLowerCase();
    const verified = await resolveUserVerified(user, String(user.id || session.userId));

    if (child) {
      if (!verified) {
        return Response.json(
          { error: 'Verify your email before earning child project rewards', code: 'email_unverified' },
          { status: 403 },
        );
      }
      if (!email) {
        return Response.json({ error: 'Verified email required' }, { status: 400 });
      }

      const fsg = await optimismFsg();
      const creds = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', child);
      if (!creds?.apiKey) {
        return Response.json({ error: 'Child project Slyk not configured' }, { status: 404 });
      }
      const api = createSlykApiClient({ apiKey: creds.apiKey });

      // Server-verify the task exists on the child tenant before any reward.
      let task: Record<string, unknown>;
      try {
        task = (await api.getTask(taskId)) as Record<string, unknown>;
      } catch (err) {
        const e = err as { status?: number; message?: string };
        return Response.json(
          { error: e.message || 'Task not found on child project', code: 'task_not_found' },
          { status: e.status || 404 },
        );
      }
      if (!task?.id) {
        return Response.json({ error: 'Task not found on child project', code: 'task_not_found' }, { status: 404 });
      }

      // Ensure the real reward asset exists (create-or-reuse) before transferring.
      const assetCode = creds.rewardAssetCode || String(task.assetCode || '');
      if (assetCode) {
        await api.ensureAsset({
          code: assetCode,
          symbol: creds.rewardAssetSymbol || assetCode.slice(0, 6).toUpperCase(),
        });
      }

      const participant = await ensureChildParticipant({
        store: fsg.store,
        childProject: child,
        slykApi: api,
        launcherUserId: session.userId,
        email,
        name: user.name != null ? String(user.name) : session.name,
      });

      let slykResult: unknown = null;
      let slykAlready = false;
      try {
        slykResult = await api.completeTask(taskId, { userId: participant.userId });
      } catch (err) {
        const e = err as { message?: string };
        if (/already|completed/i.test(e.message || '')) {
          slykAlready = true;
        } else {
          // Fail closed — no coins/upside without verified completion on the child Slyk.
          return Response.json(
            {
              error: e.message || 'Child task completion failed',
              code: 'child_task_incomplete',
            },
            { status: 502 },
          );
        }
      }

      const incentives = await optimismIncentives(fsg, {
        tenant: child,
        projectSlug: child,
        isLauncher: false,
      });
      const grant = await incentives.granter.grant({
        // Upside keyed to launcher identity so account rollup works; coins go to child wallet.
        userId: session.userId,
        walletId: participant.walletId,
        kind: 'complete_task',
        claimId: `task:${child}:${taskId}:user:${session.userId}`,
        amount: REWARD_AMOUNTS.complete_task,
        description: `Task complete ${taskId} on ${child}`,
        childProject: child,
        meta: {
          taskId,
          project: child,
          childUserId: participant.userId,
          slykAlready,
        },
        skipTransfer: false,
      });

      return Response.json({
        ok: true,
        project: child,
        result: slykResult,
        alreadyCompleted: slykAlready,
        reward: {
          amount: grant.claim?.amount ?? REWARD_AMOUNTS.complete_task,
          assetCode: grant.claim?.assetCode || assetCode || null,
          alreadyClaimed: Boolean(grant.alreadyClaimed),
          claimId: `task:${child}:${taskId}:user:${session.userId}`,
        },
        upside: grant.upside,
      });
    }

    // Launcher tenant path — complete with the signed-in user's token.
    let slykResult: unknown = null;
    let slykAlready = false;
    try {
      // Confirm task exists before rewarding.
      await slykGet(`/tasks/${encodeURIComponent(taskId)}`, {}, { token: session.token });
    } catch (err) {
      const e = err as { status?: number; message?: string };
      return Response.json(
        { error: e.message || 'Task not found', code: 'task_not_found' },
        { status: e.status || 404 },
      );
    }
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
        return Response.json(
          { error: e.message || 'Task completion failed', code: 'task_incomplete' },
          { status: 502 },
        );
      }
    }

    if (!session.primaryWalletId) {
      return Response.json(
        { error: 'Wallet required to receive reward coins', code: 'wallet_required' },
        { status: 400 },
      );
    }

    const fsg = await optimismFsg();
    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    const grant = await incentives.granter.grant({
      userId: session.userId,
      walletId: session.primaryWalletId,
      kind: 'complete_task',
      claimId: `task:${taskId}:user:${session.userId}`,
      amount: REWARD_AMOUNTS.complete_task,
      description: `Task complete ${taskId}`,
      meta: { taskId, project: 'optimism', slykAlready },
      skipTransfer: false,
    });

    return Response.json({
      ok: true,
      project: 'optimism',
      result: slykResult,
      alreadyCompleted: slykAlready,
      reward: {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.complete_task,
        assetCode: grant.claim?.assetCode || null,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
        claimId: `task:${taskId}:user:${session.userId}`,
      },
      upside: grant.upside,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string; code?: string };
    return Response.json(
      { error: e.message || String(err), code: e.code },
      { status: e.status || 500 },
    );
  }
}
