import { resolveUserVerified } from '@/lib/auth/verified.js';
import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { isChildMember } from '@/lib/incentives/child-user.js';
import { defaultTasks, economyMeta, projectRewardAsset } from '@/lib/incentives/economy.js';
import { readSession } from '@/lib/session';
import { createSlykApiClient } from '@/lib/slyk-client.js';

/**
 * GET lists how-to-earn catalog (and optional Slyk share tasks for display).
 * POST never completes Slyk tasks or pays rewards — those require server-verified events.
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const project = String(url.searchParams.get('project') || '').trim();
    if (project && project !== 'optimism' && project !== MAIN_TENANT) {
      const session = readSession(req);
      if (!session) {
        return Response.json({ error: 'Sign in to continue' }, { status: 401 });
      }
      const fsg = await optimismFsg();
      const creds = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', project);
      if (!creds?.apiKey) {
        return Response.json({ error: 'Child project Slyk not configured' }, { status: 404 });
      }
      const api = createSlykApiClient({ apiKey: creds.apiKey });
      const member = await isChildMember({
        store: fsg.store,
        childProject: project,
        launcherUserId: session.userId,
        email: session.email,
        slykApi: api,
      });
      if (!member) {
        return Response.json(
          { error: 'Join this child project before viewing its tasks', code: 'child_membership_required' },
          { status: 403 },
        );
      }
      const asset = projectRewardAsset(project, { isLauncher: false });
      const catalog = defaultTasks({
        asset: {
          code: creds.rewardAssetCode || asset.code,
          symbol: creds.rewardAssetSymbol || asset.symbol,
        },
        isLauncher: false,
      });
      return Response.json({
        tasks: catalog.map((t) => ({
          id: t.code,
          title: t.title,
          name: t.title,
          description: t.description,
          amount: t.amount,
          selfClaimable: false,
        })),
        project,
        rewardAssetCode: creds.rewardAssetCode || asset.code,
        selfClaimable: false,
        note: 'Rewards are paid only after server-verified contribute / invite / attract events.',
        economy: economyMeta({ projectSlug: project, isLauncher: false }),
      });
    }

    const asset = projectRewardAsset('optimism', { isLauncher: true });
    const catalog = defaultTasks({ asset, isLauncher: true });
    return Response.json({
      tasks: catalog.map((t) => ({
        id: t.code,
        title: t.title,
        name: t.title,
        description: t.description,
        amount: t.amount,
        selfClaimable: false,
      })),
      project: 'optimism',
      rewardAssetCode: asset.code,
      selfClaimable: false,
      note: 'Rewards are paid only after server-verified contribute / invite / launch / attract events.',
      economy: economyMeta({ projectSlug: 'optimism', isLauncher: true }),
    });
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

    // Membership gate for child actions even when rejecting self-claim.
    if (child) {
      const verified = await resolveUserVerified(
        { id: session.userId, email: session.email, verified: false },
        session.userId,
      );
      if (!verified) {
        return Response.json(
          { error: 'Verify your email before earning child project rewards', code: 'email_unverified' },
          { status: 403 },
        );
      }
      const fsg = await optimismFsg();
      const creds = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', child);
      if (!creds?.apiKey) {
        return Response.json({ error: 'Child project Slyk not configured' }, { status: 404 });
      }
      const api = createSlykApiClient({ apiKey: creds.apiKey });
      const member = await isChildMember({
        store: fsg.store,
        childProject: child,
        launcherUserId: session.userId,
        email: session.email,
        slykApi: api,
      });
      if (!member) {
        return Response.json(
          { error: 'Only members of this child project can act on it', code: 'child_membership_required' },
          { status: 403 },
        );
      }
    }

    return Response.json(
      {
        error:
          'Tasks are not self-claimable. Rewards are paid only from server-verified contribute, invite, launch, and attract events via idempotent master-wallet transfers.',
        code: 'self_claim_disabled',
        taskId,
        project: child || 'optimism',
      },
      { status: 403 },
    );
  } catch (err) {
    const e = err as { status?: number; message?: string; code?: string };
    return Response.json(
      { error: e.message || String(err), code: e.code },
      { status: e.status || 500 },
    );
  }
}
