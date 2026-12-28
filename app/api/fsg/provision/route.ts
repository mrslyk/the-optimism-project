import { field, readJson } from '@/lib/fsg/optimism-http';
import {
  OPTIMISM_DDB_TABLE,
  OPTIMISM_RUNTIME_ROLE,
  OPTIMISM_S3_BUCKET,
  fsgFailure,
  optimismFsg,
  requireAdmin,
} from '@/lib/fsg-runtime';
import { planOptimismHosting } from '@/lib/fsg-hosting.js';

/**
 * Admin: idempotent create-or-reuse provision (AWS + Slyk optimism.slyk.io + Stripe Express + mailer).
 * Dry-run by default. Never sends Slyk setup/invite emails. Never deletes shared Slyk webhooks.
 */
export async function POST(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : fsg.config.dryRun;
    const businessName =
      typeof body.businessName === 'string' ? field(body.businessName, 200) : 'The Optimism Project';
    const existingBuckets = Array.isArray(body.existingBuckets)
      ? body.existingBuckets.map(String)
      : [OPTIMISM_S3_BUCKET];
    const existingTables = Array.isArray(body.existingTables)
      ? body.existingTables.map(String)
      : [OPTIMISM_DDB_TABLE];

    if (Boolean(body.child) && typeof body.project === 'string') {
      const result = await fsg.provision.provisionChildProject({
        project: field(body.project, 80),
        dryRun,
        businessName,
        existingBuckets,
        existingTables,
        existingStripeAccountId:
          typeof body.existingStripeAccountId === 'string' ? body.existingStripeAccountId : undefined,
        personKey: typeof body.personKey === 'string' ? body.personKey : undefined,
        launcherUserId: typeof body.launcherUserId === 'string' ? body.launcherUserId : undefined,
      });
      return Response.json(
        { ...result, hosting: planOptimismHosting({ dryRun }), feeReport: fsg.provision.feeReport() },
        { status: result.ok ? 200 : 502 },
      );
    }

    const result = await fsg.provision.provisionProject({
      dryRun,
      businessName,
      existingBuckets,
      existingTables,
      existingStripeAccountId:
        typeof body.existingStripeAccountId === 'string' ? body.existingStripeAccountId : undefined,
    });
    return Response.json(
      {
        ...result,
        hosting: planOptimismHosting({ dryRun }),
        runtimeRole: OPTIMISM_RUNTIME_ROLE,
        feeReport: fsg.provision.feeReport(),
      },
      { status: result.ok ? 200 : 502 },
    );
  } catch (e) {
    return fsgFailure(e);
  }
}

export async function GET(req: Request) {
  try {
    await requireAdmin(req);
    const fsg = await optimismFsg();
    return Response.json({
      aws: fsg.provision.awsPlan('optimism'),
      hosting: planOptimismHosting({ dryRun: true }),
      mailer: fsg.provision.mailerPlan(),
      fees: fsg.provision.feeReport(),
      slykOwner: fsg.config.slyk.ownerEmail,
      slykDomain: fsg.config.slyk.domainSlug,
      chargeMode: fsg.config.stripe.chargeMode,
      platformAccount: fsg.config.stripe.platformAccountId,
      dryRunDefault: fsg.config.dryRun,
      runtimeRole: OPTIMISM_RUNTIME_ROLE,
      region: 'us-west-2',
      noLongLivedAccessKeys: true,
    });
  } catch (e) {
    return fsgFailure(e);
  }
}
