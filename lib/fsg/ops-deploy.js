/**
 * Single deployable path for the shared Slyk provisioning queue on the ops host.
 *
 * Creates (or reuses) the standard SQS queue fsg-slyk-provision, its DLQ, the
 * fsg-provision-jobs DynamoDB table, and attaches a scoped inline IAM policy to the
 * ops-host instance role ec2-cmvsite-ssm. PutRolePolicy is additive: existing policies
 * (including Secrets Manager access to slyk/provisioner/*) are left untouched.
 *
 * Default is dry-run. Call with dryRun:false (CLI: `deploy --apply`) to apply.
 */
import {
  AWS_ACCOUNT_ID,
  PROVISION_JOBS_TABLE,
  PROVISION_QUEUE_REGION,
} from './constants.js';
import { ensureProvisionQueue, workerPolicy } from './launch-queue.js';

export const OPS_HOST_ROLE_NAME = 'ec2-cmvsite-ssm';
export const OPS_HOST_WORKER_POLICY_NAME = 'fsg-slyk-provision-worker';

function roleArn(accountId, roleName) {
  return `arn:aws:iam::${accountId}:role/${roleName}`;
}

/**
 * Create-or-reuse the shared jobs table (pk/sk + gsi1). Additive gsi1 on existing tables.
 * Never deletes the table.
 */
export async function ensureProvisionJobsTable({
  table = PROVISION_JOBS_TABLE,
  region = PROVISION_QUEUE_REGION,
  accountId = AWS_ACCOUNT_ID,
  dryRun = true,
  ddbClient,
  waitImpl,
} = {}) {
  const plan = {
    name: table,
    arn: `arn:aws:dynamodb:${region}:${accountId}:table/${table}`,
    keys: ['pk', 'sk'],
    gsi1: true,
    billingMode: 'PAY_PER_REQUEST',
  };
  if (dryRun) return { ok: true, dryRun: true, action: 'plan', ...plan };

  const {
    DynamoDBClient,
    DescribeTableCommand,
    CreateTableCommand,
    UpdateTableCommand,
    TagResourceCommand,
    waitUntilTableExists,
  } = await import('@aws-sdk/client-dynamodb');
  const ddb = ddbClient || new DynamoDBClient({ region });

  let desc;
  try {
    desc = (await ddb.send(new DescribeTableCommand({ TableName: table }))).Table;
  } catch (err) {
    if (err?.name !== 'ResourceNotFoundException') throw err;
  }

  if (desc) {
    const hasGsi = (desc.GlobalSecondaryIndexes || []).some((i) => i.IndexName === 'gsi1');
    if (!hasGsi) {
      await ddb.send(new UpdateTableCommand({
        TableName: table,
        AttributeDefinitions: [
          { AttributeName: 'gsi1pk', AttributeType: 'S' },
          { AttributeName: 'gsi1sk', AttributeType: 'S' },
        ],
        GlobalSecondaryIndexUpdates: [{
          Create: {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        }],
      }));
    }
    return { ...plan, ok: true, dryRun: false, action: 'reuse', gsi1: hasGsi ? 'present' : 'added' };
  }

  await ddb.send(new CreateTableCommand({
    TableName: table,
    BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [
      { AttributeName: 'pk', AttributeType: 'S' },
      { AttributeName: 'sk', AttributeType: 'S' },
      { AttributeName: 'gsi1pk', AttributeType: 'S' },
      { AttributeName: 'gsi1sk', AttributeType: 'S' },
    ],
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ],
    GlobalSecondaryIndexes: [{
      IndexName: 'gsi1',
      KeySchema: [
        { AttributeName: 'gsi1pk', KeyType: 'HASH' },
        { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
      ],
      Projection: { ProjectionType: 'ALL' },
    }],
    Tags: [
      { Key: 'fsg:managed-by', Value: 'fsg-kit' },
      { Key: 'fsg:role', Value: 'provision-jobs' },
    ],
  }));
  if (waitImpl) await waitImpl(ddb, table);
  else await waitUntilTableExists({ client: ddb, maxWaitTime: 120 }, { TableName: table });
  try {
    const created = (await ddb.send(new DescribeTableCommand({ TableName: table }))).Table;
    if (created?.TableArn) {
      await ddb.send(new TagResourceCommand({
        ResourceArn: created.TableArn,
        Tags: [
          { Key: 'fsg:managed-by', Value: 'fsg-kit' },
          { Key: 'fsg:role', Value: 'provision-jobs' },
        ],
      }));
    }
  } catch {
    /* non-fatal */
  }
  return { ...plan, ok: true, dryRun: false, action: 'create', gsi1: 'created' };
}

/**
 * Attach (or replace) the scoped worker inline policy on the ops-host role.
 * PutRolePolicy with a dedicated PolicyName is additive relative to every other policy
 * already on the role — it never deletes managed attachments or other inline policies.
 */
export async function ensureOpsHostWorkerPolicy({
  roleName = OPS_HOST_ROLE_NAME,
  policyName = OPS_HOST_WORKER_POLICY_NAME,
  region = PROVISION_QUEUE_REGION,
  accountId = AWS_ACCOUNT_ID,
  dryRun = true,
  iamClient,
  extraBuckets = [],
  extraIamUsers = [],
} = {}) {
  const policy = workerPolicy({ region, accountId, extraBuckets, extraIamUsers });
  const plan = {
    roleName,
    roleArn: roleArn(accountId, roleName),
    policyName,
    policy,
    note: 'PutRolePolicy is additive; existing Secrets Manager access to slyk/provisioner/* is preserved.',
  };
  if (dryRun) return { ok: true, dryRun: true, action: 'plan', ...plan };

  const { IAMClient, GetRoleCommand, PutRolePolicyCommand } = await import('@aws-sdk/client-iam');
  // IAM is global; us-east-1 is the conventional endpoint.
  const iam = iamClient || new IAMClient({ region: 'us-east-1' });
  const { Role } = await iam.send(new GetRoleCommand({ RoleName: roleName }));
  await iam.send(new PutRolePolicyCommand({
    RoleName: roleName,
    PolicyName: policyName,
    PolicyDocument: JSON.stringify(policy),
  }));
  return {
    ok: true,
    dryRun: false,
    action: 'put',
    roleName,
    roleArn: Role.Arn,
    roleId: Role.RoleId,
    policyName,
    policy,
    note: plan.note,
  };
}

/**
 * Plan or apply the shared queue, DLQ, jobs table, and scoped ops-host IAM.
 * dryRun defaults to true. Never starts the worker process — the CLI apply path does that.
 */
export async function deployOpsHost({
  dryRun = true,
  region = PROVISION_QUEUE_REGION,
  accountId = AWS_ACCOUNT_ID,
  roleName = OPS_HOST_ROLE_NAME,
  launcherRoleArns = [],
  sqsClient,
  ddbClient,
  iamClient,
  waitImpl,
  extraBuckets = [],
  extraIamUsers = [],
} = {}) {
  const workerArn = roleArn(accountId, roleName);
  const table = await ensureProvisionJobsTable({
    region, accountId, dryRun, ddbClient, waitImpl,
  });
  const queue = await ensureProvisionQueue({
    launcherRoleArns,
    workerRoleArn: workerArn,
    region,
    accountId,
    dryRun,
    sqsClient,
    ensureJobsTable: async () => table,
  });
  const iam = await ensureOpsHostWorkerPolicy({
    roleName, region, accountId, dryRun, iamClient, extraBuckets, extraIamUsers,
  });
  const ok = Boolean(table?.ok && queue?.ok && iam?.ok);
  return {
    ok,
    dryRun: Boolean(dryRun),
    region,
    accountId,
    queue,
    table,
    iam,
    next: dryRun
      ? 'Re-run with --apply to create the queue/DLQ/table, attach the scoped IAM policy, install the worker, and start it.'
      : 'AWS resources are ready. Install and start the worker with FSG_PROVISION_DRY_RUN=0.',
    ...(ok ? {} : { code: 'deploy_incomplete', error: 'One or more deploy steps failed' }),
  };
}
