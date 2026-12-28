import { field, readJson } from '@/lib/fsg/optimism-http';
import {
  OPTIMISM_DDB_TABLE,
  OPTIMISM_S3_BUCKET,
  fsgFailure,
  optimismFsg,
} from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';

/**
 * Signed-in launcher: provision a child sub-project with incentives auto-wired,
 * then grant the launch_subproject reward + upside (idempotent per project+user).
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
    const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : fsg.config.dryRun;
    const businessName =
      typeof body.businessName === 'string' ? field(body.businessName, 200) : project;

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

    let reward = null;
    let upside = null;
    if (result.ok) {
      const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
      const grant = await incentives.granter.grant({
        userId: session.userId,
        walletId: session.primaryWalletId,
        kind: 'launch_subproject',
        claimId: `launch:${project}:user:${session.userId}`,
        amount: REWARD_AMOUNTS.launch_subproject,
        description: `Launched sub-project ${project}`,
        meta: { project, dryRun: Boolean(result.dryRun) },
        skipTransfer: !session.primaryWalletId || Boolean(result.dryRun),
      });
      reward = {
        amount: grant.claim?.amount ?? REWARD_AMOUNTS.launch_subproject,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
      };
      upside = grant.upside;
    }

    return Response.json(
      {
        ...result,
        reward,
        upside,
        incentivesNote:
          'Child receives its own reward asset, tasks, referral rewards, and upside tracking automatically.',
      },
      { status: result.ok ? 200 : 502 },
    );
  } catch (e) {
    return fsgFailure(e);
  }
}
