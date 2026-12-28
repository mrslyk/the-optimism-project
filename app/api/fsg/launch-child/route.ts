import { field, readJson } from '@/lib/fsg/optimism-http';
import {
  OPTIMISM_DDB_TABLE,
  OPTIMISM_S3_BUCKET,
  fsgFailure,
  optimismFsg,
} from '@/lib/fsg-runtime';
import { publicProvisionResult } from '@/lib/fsg/public-provision.js';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { childLaunchDryRun, MAX_LIVE_LAUNCHES_PER_USER } from '@/lib/incentives/launch-policy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';

/**
 * Signed-in launcher: provision a child sub-project with incentives auto-wired.
 * Reward only after successful live (non-dry-run) provisioning.
 * Never returns child Slyk apiKey / ownerPassword.
 */
export async function POST(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const fsg = await optimismFsg();
    const body = await readJson(req);
    const project = field(body.project, 80);
    if (!project) {
      return Response.json({ error: 'project slug required' }, { status: 400 });
    }
    // Ignore body.dryRun — server env / production hosting decides.
    const dryRun = childLaunchDryRun(fsg.config);
    const businessName =
      typeof body.businessName === 'string' ? field(body.businessName, 200) : project;

    if (!dryRun) {
      const launches = await fsg.store.queryItems(MAIN_TENANT, 'child_project');
      const mine = (launches || []).filter(
        (c: { launcherUserId?: string }) => c.launcherUserId === session.userId,
      );
      if (mine.length >= MAX_LIVE_LAUNCHES_PER_USER) {
        return Response.json(
          {
            error: `Launch limit reached (${MAX_LIVE_LAUNCHES_PER_USER} live sub-projects per account).`,
            code: 'launch_limit',
          },
          { status: 429 },
        );
      }
      const existing = await fsg.store.getItem(MAIN_TENANT, 'child_project', project);
      if (existing && existing.launcherUserId !== session.userId) {
        return Response.json({ error: 'Project slug already taken' }, { status: 409 });
      }
    }

    const result = await fsg.provision.provisionChildProject({
      project,
      dryRun,
      businessName,
      launcherUserId: session.userId,
      existingBuckets: [OPTIMISM_S3_BUCKET],
      existingTables: [OPTIMISM_DDB_TABLE],
      existingStripeAccountId:
        typeof body.existingStripeAccountId === 'string' ? body.existingStripeAccountId : undefined,
      personKey: typeof body.personKey === 'string' ? body.personKey : session.email,
    });

    const safe = publicProvisionResult(result);

    let reward = null;
    let upside = null;
    // Award only after successful live provisioning (not dry-run).
    if (result.ok && !result.dryRun) {
      if (!session.primaryWalletId) {
        return Response.json(
          {
            ...safe,
            reward: null,
            warning: 'Sub-project provisioned but reward deferred — wallet required.',
          },
          { status: 200 },
        );
      }
      const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
      const grant = await incentives.granter.grant({
        userId: session.userId,
        walletId: session.primaryWalletId,
        kind: 'launch_subproject',
        claimId: `launch:${project}:user:${session.userId}`,
        amount: REWARD_AMOUNTS.launch_subproject,
        description: `Launched sub-project ${project}`,
        meta: { project, dryRun: false },
        skipTransfer: false,
      });
      reward = {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.launch_subproject,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
      };
      upside = grant.upside;
    }

    return Response.json(
      {
        ...safe,
        dryRun,
        reward,
        upside,
        incentivesNote: result.dryRun
          ? 'Dry-run plan only — no reward until live provision succeeds.'
          : 'Child receives its own reward asset, tasks, referral rewards, and upside tracking automatically.',
      },
      { status: result.ok ? 200 : 502 },
    );
  } catch (e) {
    return fsgFailure(e);
  }
}
