import { randomBytes } from 'node:crypto';
import { field, readJson } from '@/lib/fsg/optimism-http';
import {
  fsgFailure,
  optimismFsg,
  siteOrigin,
} from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { copyChildArtifactFromTemplate, defaultChildHosting } from '@/lib/child-artifact.js';
import { childLaunchDryRun, MAX_LIVE_LAUNCHES_PER_USER } from '@/lib/incentives/launch-policy.js';
import { readSession } from '@/lib/session';

/**
 * Signed-in launcher: enqueue a child sub-project on the shared fsg-slyk-provision queue.
 * Copies the published child Lambda artifact (including frontend) to
 * fsg-children/<child>/lambda.zip and passes handler run.sh for hybrid hosting.
 * Launch reward settles on POST /api/fsg/child-complete after the worker reports succeeded.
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
    const project = field(body.project, 80) || field(body.child, 80);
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
      if (existing && existing.launcherUserId && existing.launcherUserId !== session.userId) {
        return Response.json({ error: 'Project slug already taken' }, { status: 409 });
      }
    }

    if (dryRun) {
      return Response.json({
        ok: true,
        dryRun: true,
        project,
        pending: false,
        reward: null,
        hosting: defaultChildHosting(),
        incentivesNote:
          'Dry-run plan only — live launches copy the child artifact then enqueue to fsg-slyk-provision; reward after worker succeeded.',
      });
    }

    if (!fsg.launchQueue) {
      return Response.json(
        {
          error: 'Child launches go through the shared provision queue; set FSG_PROVISION_QUEUE_URL',
          code: 'queue_unconfigured',
        },
        { status: 503 },
      );
    }

    const bucket = fsg.config?.aws?.bucket || process.env.FSG_S3_BUCKET;
    if (!bucket) {
      return Response.json(
        { error: 'Launcher artifact bucket not configured', code: 'artifact_bucket_missing' },
        { status: 503 },
      );
    }

    const { S3Client } = await import('@aws-sdk/client-s3');
    const s3 = new S3Client({
      region: fsg.config?.aws?.region || process.env.FSG_AWS_REGION || 'us-west-2',
    });
    const artifact = await copyChildArtifactFromTemplate({
      s3Client: s3,
      bucket,
      child: project,
    });

    const completeToken = randomBytes(24).toString('base64url');
    // Prefer CloudFront origin so the worker callback hits the live distribution.
    const origin = siteOrigin(req);
    const completeUrl = `${origin}/api/fsg/child-complete`;

    const result = await fsg.launchQueue.requestChildProvision({
      child: project,
      name: businessName,
      businessName,
      hosting: defaultChildHosting(),
      requestedBy: session.userId,
      completeUrl,
      completeToken,
    });

    if (!result.ok && !result.job) {
      return Response.json(
        { error: result.error || 'Failed to enqueue child launch', code: result.code },
        { status: result.status || 400 },
      );
    }

    // Record launcher ownership early so membership checks work while provision is pending.
    await fsg.store.putItem(MAIN_TENANT, 'child_project', project, {
      project,
      launcherUserId: session.userId,
      status: result.job?.status || 'queued',
      requestId: result.job?.requestId || null,
      artifactKey: artifact.destKey,
      updatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    });

    return Response.json(
      {
        ok: true,
        dryRun: false,
        pending: Boolean(result.job?.pending ?? true),
        project,
        job: result.job,
        duplicate: Boolean(result.duplicate),
        hosting: defaultChildHosting(),
        reward: null,
        incentivesNote:
          'Child launch queued on fsg-slyk-provision. Launch reward and upside settle after the ops-host worker calls child-complete with status succeeded.',
      },
      { status: result.status || 202 },
    );
  } catch (e) {
    return fsgFailure(e);
  }
}
