import { field, readJson } from '@/lib/fsg/optimism-http';
import { fsgFailure, optimismFsg, readBearer } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { createSlykApiClient } from '@/lib/slyk-client.js';

/**
 * Authenticated completion callback from the ops-host worker after a child is ready.
 * Awards the launcher launch_subproject reward via idempotent master-wallet transfer.
 * Also persists child_slyk credentials on the launcher registry when the worker
 * already wrote them during provision (best-effort load from job metadata / store).
 */
export async function POST(req: Request) {
  try {
    const fsg = await optimismFsg();
    const body = await readJson(req);
    const child = (field(body.child, 80) || field(body.childProject, 80) || '').toLowerCase();
    if (!child) {
      return Response.json({ error: 'child required', code: 'bad_request' }, { status: 400 });
    }
    if (!fsg.launchQueue) {
      return Response.json(
        { error: 'launch queue not configured', code: 'queue_unconfigured' },
        { status: 503 },
      );
    }

    const bearer = readBearer(req);
    const job = await fsg.launchQueue.getRawJob(child);
    if (!job) {
      return Response.json({ error: 'no launch request for this child', code: 'not_found' }, { status: 404 });
    }
    const tokenOk = fsg.launchQueue.verifyCompleteToken(job, bearer);
    const adminToken = fsg.config.adminToken;
    const adminOk = Boolean(adminToken && bearer && bearer === adminToken);
    if (!tokenOk && !adminOk) {
      return Response.json({ error: 'completion token or admin required', code: 'auth_required' }, { status: 401 });
    }

    if (job.status === 'failed' || job.status === 'rejected') {
      return Response.json(
        { error: `child status is ${job.status}; reward not paid`, code: 'child_not_succeeded' },
        { status: 409 },
      );
    }
    if (!['running', 'succeeded'].includes(job.status)) {
      return Response.json(
        { error: `child status is ${job.status}`, code: 'child_not_ready' },
        { status: 409 },
      );
    }

    const requestedBy = job.requestedBy || field(body.requestedBy, 128);
    if (!requestedBy || requestedBy === 'admin' || requestedBy === 'admin-token') {
      return Response.json(
        { error: 'job missing verified requestedBy', code: 'launcher_participant_required' },
        { status: 400 },
      );
    }

    // Ensure launcher ownership + optional child Slyk creds are on the registry.
    await fsg.store.putItem(MAIN_TENANT, 'child_project', child, {
      project: child,
      launcherUserId: requestedBy,
      status: job.status,
      httpsUrl: body.httpsUrl || job.httpsUrl || null,
      tenant: body.tenant || job.tenant || null,
      updatedAt: new Date().toISOString(),
    });

    // Resolve launcher wallet for the transfer.
    let walletId: string | null = null;
    if (fsg.config?.slyk?.apiKey) {
      const api = createSlykApiClient({ apiKey: fsg.config.slyk.apiKey });
      try {
        const user = await api.getUser(requestedBy);
        walletId = user?.primaryWalletId ? String(user.primaryWalletId) : null;
      } catch {
        walletId = null;
      }
    }

    if (!walletId) {
      return Response.json(
        {
          ok: false,
          retryable: true,
          code: 'launcher_wallet_missing',
          error: 'Launcher wallet required to settle launch reward',
          child,
          requestedBy,
        },
        { status: 502 },
      );
    }

    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    const grant = await incentives.granter.grant({
      userId: requestedBy,
      walletId,
      kind: 'launch_subproject',
      claimId: `launch:${child}:user:${requestedBy}`,
      amount: REWARD_AMOUNTS.launch_subproject,
      description: `Launched sub-project ${child}`,
      meta: { project: child, via: 'child_complete' },
      skipTransfer: false,
    });

    if (!grant.ok && !grant.alreadyClaimed && grant.claim?.status !== 'settled') {
      return Response.json(
        {
          ok: false,
          retryable: true,
          code: grant.code || 'launch_reward_failed',
          error: grant.error || 'launch reward failed',
          launchReward: grant,
        },
        { status: 502 },
      );
    }

    await fsg.launchQueue.markLaunchRewardGranted(child).catch(() => null);

    return Response.json({
      ok: true,
      child,
      requestedBy,
      launchReward: {
        ok: true,
        duplicate: Boolean(grant.alreadyClaimed),
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.launch_subproject,
        participantId: requestedBy,
      },
      upside: grant.upside,
    });
  } catch (e) {
    return fsgFailure(e);
  }
}
