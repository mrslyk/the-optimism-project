import { createHash, randomUUID } from 'node:crypto';
import {
  AWS_ACCOUNT_ID,
  PROVISION_DLQ_NAME,
  PROVISION_JOBS_TABLE,
  PROVISION_QUEUE_NAME,
  PROVISION_QUEUE_REGION,
  PROVISION_QUEUE_URL,
} from './constants.js';
import { findProject, projectIdentity } from './resources.js';
import { JobConflict } from './provision-jobs.js';

function hashToken(token) {
  if (!token) return null;
  return createHash('sha256').update(String(token)).digest('hex');
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const ARTIFACT_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const CHILD_ARTIFACT_PREFIX = 'fsg-children';
export const HOSTING_MODES = ['hybrid', 'ssr', 'static'];

function rejection(code, error, status = 400) {
  return { ok: false, code, error, status };
}

/**
 * Validate a child launch request before anything is queued or provisioned. Children may
 * not reuse the launcher's identity or any catalogued existing FSG project/tenant.
 */
export function validateChildRequest({ launcher, child, hosting = {}, existingStripeAccountId } = {}) {
  const slug = String(child || '').trim().toLowerCase();
  if (!SLUG.test(slug)) return rejection('bad_request', 'child slug must be 1-40 chars of a-z, 0-9 and -');
  if (projectIdentity(slug).key === projectIdentity(launcher).key) {
    return rejection('bad_request', 'child slug must differ from the launcher project');
  }
  const known = findProject(slug);
  if (known) {
    return rejection('child_is_known_project', `${slug} is the existing FSG project ${known.name}; children cannot claim it`, 409);
  }
  if (existingStripeAccountId) {
    return rejection('not_allowed', 'existingStripeAccountId cannot be set on queued child launches', 400);
  }
  const mode = hosting.mode || 'hybrid';
  if (!HOSTING_MODES.includes(mode)) return rejection('bad_request', `hosting.mode must be one of ${HOSTING_MODES.join(', ')}`);
  const artifactKey = hosting.artifactKey || 'lambda.zip';
  if (!ARTIFACT_KEY.test(artifactKey)) return rejection('bad_request', 'hosting.artifactKey must be a plain file name');
  // Preserve Lambda handler (e.g. run.sh for Next Web Adapter). Kit defaults to index.handler.
  const handlerRaw = hosting.handler != null ? String(hosting.handler).trim() : '';
  const handler = handlerRaw || undefined;
  if (handler && !/^[A-Za-z0-9_./-]{1,128}$/.test(handler)) {
    return rejection('bad_request', 'hosting.handler must be a plain Lambda handler string');
  }
  return { ok: true, child: slug, hosting: { mode, artifactKey, ...(handler ? { handler } : {}) } };
}

export function childArtifactKey(child, artifactKey) {
  return `${CHILD_ARTIFACT_PREFIX}/${child}/${artifactKey}`;
}

/**
 * Launcher side of the child-launch route. Writes an idempotent job row scoped to this
 * launcher and enqueues one message on the shared fsg-slyk-provision queue; the ops-host
 * worker does the provisioning. Duplicate deliveries are absorbed by the job row.
 * Launcher Lambdas need only sqs:SendMessage and their own T#<launcher> job rows.
 */
export function createLaunchQueue({ config, jobs, sqsClient }) {
  const launcher = projectIdentity(config.launcher || config.project).key;
  let cachedSqs = sqsClient || null;

  async function sqs() {
    if (cachedSqs) return cachedSqs;
    const { SQSClient } = await import('@aws-sdk/client-sqs');
    cachedSqs = new SQSClient({ region: config.queue.region });
    return cachedSqs;
  }

  function publicJob(job) {
    if (!job) return null;
    return {
      launcher: job.launcher,
      child: job.child,
      status: job.status,
      pending: ['queued', 'running', 'failed'].includes(job.status),
      requestId: job.requestId,
      attempts: job.attempts || 0,
      httpsUrl: job.httpsUrl || null,
      tenant: job.tenant || null,
      stripe: job.stripe || null,
      failures: job.failures || [],
      code: job.code || null,
      requestedBy: job.requestedBy || null,
      launchRewardGranted: Boolean(job.launchRewardGranted),
      completeUrl: job.completeUrl || null,
      updatedAt: job.updatedAt || job.createdAt,
    };
  }

  return {
    launcher,
    /** Raw job row for authenticated completion (includes completeTokenHash). */
    async getRawJob(child) {
      const slug = String(child || '').trim().toLowerCase();
      if (!SLUG.test(slug)) return null;
      return jobs.getJob(launcher, slug);
    },

    async requestChildProvision({
      child,
      name,
      businessName,
      hosting,
      existingStripeAccountId,
      requestedBy,
      completeUrl = null,
      completeToken = null,
    } = {}) {
      const valid = validateChildRequest({ launcher, child, hosting, existingStripeAccountId });
      if (!valid.ok) return valid;
      if (!config.queue.url) return rejection('queue_unconfigured', 'FSG_PROVISION_QUEUE_URL is not set', 503);
      if (!requestedBy || requestedBy === 'admin' || requestedBy === 'admin-token') {
        return rejection('launcher_participant_required', 'verified launcher participantId required', 400);
      }

      const existing = await jobs.getJob(launcher, valid.child);
      if (existing && ['queued', 'running', 'succeeded', 'rejected'].includes(existing.status)) {
        return { ok: existing.status !== 'rejected', duplicate: true, status: existing.status === 'rejected' ? 409 : 202, job: publicJob(existing) };
      }

      const requestId = randomUUID();
      const job = {
        launcher,
        child: valid.child,
        status: 'queued',
        requestId,
        attempts: existing?.attempts || 0,
        name: name || null,
        businessName: businessName || null,
        hosting: valid.hosting,
        requestedBy,
        completeUrl: completeUrl || null,
        completeTokenHash: hashToken(completeToken),
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      try {
        if (existing) await jobs.updateJob(launcher, valid.child, job, { expectStatus: existing.status });
        else await jobs.putJob(job, { ifAbsent: true });
      } catch (err) {
        if (!(err instanceof JobConflict)) throw err;
        const raced = await jobs.getJob(launcher, valid.child);
        return { ok: true, duplicate: true, status: 202, job: publicJob(raced) };
      }

      const { SendMessageCommand } = await import('@aws-sdk/client-sqs');
      await (await sqs()).send(new SendMessageCommand({
        QueueUrl: config.queue.url,
        // completeToken travels only on the encrypted queue, never in the public job row.
        MessageBody: JSON.stringify({
          v: 1,
          kind: 'child_launch',
          launcher,
          child: valid.child,
          requestId,
          name: name || null,
          businessName: businessName || null,
          hosting: valid.hosting,
          requestedBy,
          completeUrl: completeUrl || null,
          completeToken: completeToken || null,
        }),
      }));
      return { ok: true, status: 202, job: publicJob(job) };
    },

    async getChildStatus({ child } = {}) {
      const slug = String(child || '').trim().toLowerCase();
      if (!SLUG.test(slug)) return rejection('bad_request', 'child slug required');
      const job = await jobs.getJob(launcher, slug);
      if (!job) return rejection('not_found', 'no launch request for this child', 404);
      return { ok: true, status: 200, job: publicJob(job) };
    },

    verifyCompleteToken(job, token) {
      if (!job?.completeTokenHash || !token) return false;
      return hashToken(token) === job.completeTokenHash;
    },

    async markLaunchRewardGranted(child) {
      const slug = String(child || '').trim().toLowerCase();
      return jobs.updateJob(launcher, slug, {
        launchRewardGranted: true,
        launchRewardGrantedAt: new Date().toISOString(),
      });
    },
  };
}

/**
 * Create or reuse the shared fsg-slyk-provision queue, its DLQ, and the jobs table.
 * SendMessage is allowed only for registered launcher role ARNs; receive/delete only for
 * the ops-host worker role. Never deletes queues or messages.
 */
export async function ensureProvisionQueue({
  launcherRoleArns = [],
  workerRoleArn,
  region = PROVISION_QUEUE_REGION,
  accountId = AWS_ACCOUNT_ID,
  dryRun = true,
  sqsClient,
  ensureJobsTable,
} = {}) {
  const queueArn = `arn:aws:sqs:${region}:${accountId}:${PROVISION_QUEUE_NAME}`;
  const dlqArn = `arn:aws:sqs:${region}:${accountId}:${PROVISION_DLQ_NAME}`;
  const policy = {
    Version: '2012-10-17',
    Statement: [
      ...(launcherRoleArns.length ? [{
        Sid: 'LaunchersSendOnly',
        Effect: 'Allow',
        Principal: { AWS: launcherRoleArns },
        Action: 'sqs:SendMessage',
        Resource: queueArn,
      }] : []),
      ...(workerRoleArn ? [{
        Sid: 'WorkerConsume',
        Effect: 'Allow',
        Principal: { AWS: workerRoleArn },
        Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes'],
        Resource: queueArn,
      }] : []),
      {
        Sid: 'DenyInsecureTransport',
        Effect: 'Deny',
        Principal: '*',
        Action: 'sqs:*',
        Resource: queueArn,
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      },
    ],
  };
  const plan = {
    queue: { name: PROVISION_QUEUE_NAME, arn: queueArn, url: PROVISION_QUEUE_URL, sse: 'SQS-managed', visibilityTimeout: 900, maxReceiveCount: 5 },
    dlq: { name: PROVISION_DLQ_NAME, arn: dlqArn },
    jobsTable: PROVISION_JOBS_TABLE,
    policy,
  };
  if (dryRun) return { ok: true, dryRun: true, ...plan };

  const sqsMod = await import('@aws-sdk/client-sqs');
  const sqs = sqsClient || new sqsMod.SQSClient({ region });
  const ensureQueue = async (QueueName, Attributes) => {
    try {
      const out = await sqs.send(new sqsMod.CreateQueueCommand({ QueueName, Attributes, tags: { 'fsg:managed-by': 'fsg-kit' } }));
      return out.QueueUrl;
    } catch (err) {
      if (err?.name !== 'QueueNameExists' && err?.name !== 'QueueAlreadyExists') throw err;
      const { QueueUrl } = await sqs.send(new sqsMod.GetQueueUrlCommand({ QueueName }));
      await sqs.send(new sqsMod.SetQueueAttributesCommand({ QueueUrl, Attributes }));
      return QueueUrl;
    }
  };

  const dlqUrl = await ensureQueue(PROVISION_DLQ_NAME, {
    SqsManagedSseEnabled: 'true',
    MessageRetentionPeriod: '1209600',
  });
  const queueUrl = await ensureQueue(PROVISION_QUEUE_NAME, {
    SqsManagedSseEnabled: 'true',
    VisibilityTimeout: '900',
    ReceiveMessageWaitTimeSeconds: '20',
    MessageRetentionPeriod: '1209600',
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: 5 }),
    Policy: JSON.stringify(policy),
  });
  const table = ensureJobsTable ? await ensureJobsTable(PROVISION_JOBS_TABLE) : { ok: true, skipped: true };
  return { ok: Boolean(table?.ok), dryRun: false, queueUrl, dlqUrl, ...plan, table };
}

/** IAM policy for a launcher runtime role: enqueue + its own job rows + child artifacts. No SSM. */
export function launcherPolicy({ launcher, artifactBucket, region = PROVISION_QUEUE_REGION, accountId = AWS_ACCOUNT_ID }) {
  const key = projectIdentity(launcher).key;
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'EnqueueChildLaunch',
        Effect: 'Allow',
        Action: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
        Resource: `arn:aws:sqs:${region}:${accountId}:${PROVISION_QUEUE_NAME}`,
      },
      {
        Sid: 'OwnLaunchJobs',
        Effect: 'Allow',
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        Resource: `arn:aws:dynamodb:${region}:${accountId}:table/${PROVISION_JOBS_TABLE}`,
        Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [`T#${key}`] } },
      },
      {
        Sid: 'UploadChildArtifacts',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:GetObject'],
        Resource: `arn:aws:s3:::${artifactBucket}/${CHILD_ARTIFACT_PREFIX}/*`,
      },
    ],
  };
}

/**
 * IAM policy for the ops-host worker: consume the queue and create-or-reuse only
 * fsg-/dfx-scoped resources. PassRole is limited to fsg-*-runtime roles for Lambda.
 */
export function workerPolicy({ region = PROVISION_QUEUE_REGION, accountId = AWS_ACCOUNT_ID, extraBuckets = [], extraIamUsers = [] } = {}) {
  const buckets = ['dfx-*', ...extraBuckets];
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'ConsumeProvisionQueue',
        Effect: 'Allow',
        Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes'],
        Resource: `arn:aws:sqs:${region}:${accountId}:${PROVISION_QUEUE_NAME}`,
      },
      {
        Sid: 'JobsAndProjectTables',
        Effect: 'Allow',
        Action: [
          'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Query',
          'dynamodb:DescribeTable', 'dynamodb:CreateTable', 'dynamodb:UpdateTable',
          'dynamodb:DescribeTimeToLive', 'dynamodb:UpdateTimeToLive', 'dynamodb:TagResource',
        ],
        Resource: [
          `arn:aws:dynamodb:${region}:${accountId}:table/${PROVISION_JOBS_TABLE}`,
          `arn:aws:dynamodb:${region}:${accountId}:table/dfx-*`,
          `arn:aws:dynamodb:${region}:${accountId}:table/dfx-*/index/*`,
        ],
      },
      {
        Sid: 'ProjectBuckets',
        Effect: 'Allow',
        Action: [
          's3:CreateBucket', 's3:ListBucket', 's3:GetBucketTagging', 's3:PutBucketTagging',
          's3:PutBucketPublicAccessBlock', 's3:GetBucketPolicy', 's3:PutBucketPolicy', 's3:GetObject',
        ],
        Resource: buckets.flatMap((b) => [`arn:aws:s3:::${b}`, `arn:aws:s3:::${b}/*`]),
      },
      {
        Sid: 'ProjectRuntimeRoles',
        Effect: 'Allow',
        Action: ['iam:GetRole', 'iam:CreateRole', 'iam:PutRolePolicy', 'iam:TagRole'],
        Resource: `arn:aws:iam::${accountId}:role/fsg-*-runtime`,
      },
      {
        Sid: 'PassRuntimeRoleToLambda',
        Effect: 'Allow',
        Action: 'iam:PassRole',
        Resource: `arn:aws:iam::${accountId}:role/fsg-*-runtime`,
        Condition: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
      },
      {
        Sid: 'ProjectIamUsersNoKeys',
        Effect: 'Allow',
        Action: ['iam:GetUser', 'iam:CreateUser', 'iam:PutUserPolicy', 'iam:TagUser'],
        Resource: ['dfx-product-*', ...extraIamUsers].map((u) => `arn:aws:iam::${accountId}:user/${u}`),
      },
      {
        Sid: 'ProjectLambdas',
        Effect: 'Allow',
        Action: [
          'lambda:GetFunction', 'lambda:GetFunctionConfiguration', 'lambda:CreateFunction',
          'lambda:UpdateFunctionCode', 'lambda:UpdateFunctionConfiguration', 'lambda:AddPermission', 'lambda:TagResource',
        ],
        Resource: `arn:aws:lambda:${region}:${accountId}:function:fsg-*`,
      },
      {
        Sid: 'ProjectHttpApis',
        Effect: 'Allow',
        Action: ['apigateway:GET', 'apigateway:POST', 'apigateway:TagResource'],
        Resource: [`arn:aws:apigateway:${region}::/apis`, `arn:aws:apigateway:${region}::/apis/*`, `arn:aws:apigateway:${region}::/tags/*`],
      },
      {
        Sid: 'CloudFrontDistributions',
        Effect: 'Allow',
        Action: [
          'cloudfront:ListDistributions', 'cloudfront:CreateDistribution', 'cloudfront:GetDistributionConfig',
          'cloudfront:UpdateDistribution', 'cloudfront:ListOriginAccessControls', 'cloudfront:CreateOriginAccessControl',
          'cloudfront:TagResource',
        ],
        Resource: '*',
      },
      {
        Sid: 'ProjectSecrets',
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret', 'secretsmanager:CreateSecret', 'secretsmanager:PutSecretValue', 'secretsmanager:TagResource'],
        Resource: `arn:aws:secretsmanager:${region}:${accountId}:secret:fsg/*`,
      },
      {
        Sid: 'ReadLegacySlykSecrets',
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue'],
        Resource: `arn:aws:secretsmanager:${region}:${accountId}:secret:slyk/provisioner/*`,
      },
    ],
  };
}
