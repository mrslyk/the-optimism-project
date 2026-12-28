import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketTaggingCommand,
  GetBucketTaggingCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import {
  DynamoDBClient,
  DescribeTableCommand,
  CreateTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTimeToLiveCommand,
  UpdateTableCommand,
  TagResourceCommand,
  waitUntilTableExists,
} from '@aws-sdk/client-dynamodb';
import {
  IAMClient,
  GetRoleCommand,
  CreateRoleCommand,
  PutRolePolicyCommand,
  TagRoleCommand,
  GetUserCommand,
  CreateUserCommand,
  PutUserPolicyCommand,
  TagUserCommand,
} from '@aws-sdk/client-iam';
import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './constants.js';
import { resolveAwsResources, projectIdentity } from './resources.js';

const GSI1 = Object.freeze({
  IndexName: 'gsi1',
  KeySchema: [
    { AttributeName: 'gsi1pk', KeyType: 'HASH' },
    { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
  ],
  Projection: { ProjectionType: 'ALL' },
});
const GSI1_ATTRS = [
  { AttributeName: 'gsi1pk', AttributeType: 'S' },
  { AttributeName: 'gsi1sk', AttributeType: 'S' },
];

const PROJECT_TAGS = (config, project) => [
  { Key: 'fsg:managed-by', Value: 'fsg-kit' },
  { Key: 'fsg:project', Value: project },
  { Key: 'fsg:launcher', Value: config.launcher || project },
];

async function headBucket(s3, Bucket) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
    return true;
  } catch (err) {
    if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound' || err?.Code === '404') {
      return false;
    }
    // Forbidden often means the bucket exists but we lack ListBucket — treat as present for reuse.
    if (err?.$metadata?.httpStatusCode === 403 || err?.name === 'Forbidden') return true;
    throw err;
  }
}

async function readBucketProjectTag(s3, bucket) {
  try {
    const tags = await s3.send(new GetBucketTaggingCommand({ Bucket: bucket }));
    const hit = (tags.TagSet || []).find((t) => t.Key === 'fsg:project');
    return hit?.Value || null;
  } catch {
    return null;
  }
}

async function ensureS3({ s3, bucket, region, config, project, dryRun, claimProject = true }) {
  if (dryRun) {
    const exists = await headBucket(s3, bucket).catch(() => false);
    return { ok: true, dryRun: true, name: bucket, reused: exists, action: exists ? 'reuse' : 'create' };
  }
  const exists = await headBucket(s3, bucket);
  if (exists) {
    if (claimProject) {
      const owner = await readBucketProjectTag(s3, bucket);
      if (owner && projectIdentity(owner).key !== projectIdentity(project).key) {
        return {
          ok: false,
          dryRun: false,
          name: bucket,
          error: `bucket ${bucket} is tagged fsg:project=${owner}, refusing takeover by ${project}`,
          code: 'aws_resource_taken',
        };
      }
    }
    try {
      await s3.send(new PutBucketTaggingCommand({
        Bucket: bucket,
        Tagging: { TagSet: PROJECT_TAGS(config, project) },
      }));
    } catch {
      /* best-effort retag when we own/unclaimed */
    }
    return { ok: true, dryRun: false, name: bucket, reused: true, action: 'reuse' };
  }

  const input = { Bucket: bucket };
  if (region !== 'us-east-1') {
    input.CreateBucketConfiguration = { LocationConstraint: region };
  }
  await s3.send(new CreateBucketCommand(input));
  await s3.send(
    new PutPublicAccessBlockCommand({
      Bucket: bucket,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  await s3.send(
    new PutBucketTaggingCommand({
      Bucket: bucket,
      Tagging: { TagSet: PROJECT_TAGS(config, project) },
    }),
  );
  return { ok: true, dryRun: false, name: bucket, reused: false, action: 'create' };
}

async function describeTable(ddb, TableName) {
  try {
    const out = await ddb.send(new DescribeTableCommand({ TableName }));
    return out?.Table || {};
  } catch (err) {
    if (err?.name === 'ResourceNotFoundException') return null;
    throw err;
  }
}

async function tableExists(ddb, TableName) {
  return Boolean(await describeTable(ddb, TableName));
}

/** Additive only: add gsi1 to a pk/sk table that lacks it. Never removes or alters other indexes. */
async function ensureGsi1(ddb, table, desc) {
  const indexes = desc?.GlobalSecondaryIndexes || [];
  if (indexes.some((i) => i.IndexName === 'gsi1')) return 'present';
  await ddb.send(new UpdateTableCommand({
    TableName: table,
    AttributeDefinitions: GSI1_ATTRS,
    GlobalSecondaryIndexUpdates: [{ Create: { ...GSI1 } }],
  }));
  return 'added';
}

async function ensureDdb({ ddb, table, config, project, dryRun }) {
  if (dryRun) {
    const exists = await tableExists(ddb, table).catch(() => false);
    return { ok: true, dryRun: true, name: table, reused: exists, action: exists ? 'reuse' : 'create' };
  }
  const desc = await describeTable(ddb, table);
  if (desc) {
    const gsi1 = await ensureGsi1(ddb, table, desc);
    try {
      const ttl = await ddb.send(new DescribeTimeToLiveCommand({ TableName: table }));
      if (ttl?.TimeToLiveDescription?.TimeToLiveStatus === 'DISABLED') {
        await ddb.send(
          new UpdateTimeToLiveCommand({
            TableName: table,
            TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
          }),
        );
      }
    } catch {
      /* ignore TTL races on existing tables */
    }
    return { ok: true, dryRun: false, name: table, reused: true, action: 'reuse', gsi1 };
  }

  await ddb.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
        ...GSI1_ATTRS,
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [{ ...GSI1 }],
      Tags: PROJECT_TAGS(config, project),
    }),
  );
  await waitUntilTableExists({ client: ddb, maxWaitTime: 120 }, { TableName: table });
  await ddb.send(
    new UpdateTimeToLiveCommand({
      TableName: table,
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    }),
  );
  try {
    const desc = await ddb.send(new DescribeTableCommand({ TableName: table }));
    const arn = desc?.Table?.TableArn;
    if (arn) {
      await ddb.send(new TagResourceCommand({ ResourceArn: arn, Tags: PROJECT_TAGS(config, project) }));
    }
  } catch {
    /* non-fatal */
  }
  return { ok: true, dryRun: false, name: table, reused: false, action: 'create', gsi1: 'created' };
}

export function inlineAccessPolicy({ bucket, table, region, accountId, project }) {
  const slug = projectIdentity(project).awsSlug;
  const secretArns = [
    `arn:aws:secretsmanager:${region}:${accountId}:secret:fsg/${slug}/slyk-*`,
    `arn:aws:secretsmanager:${region}:${accountId}:secret:fsg/${slug}/runtime-*`,
  ];
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'S3ProjectBucket',
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:ListBucket', 's3:GetBucketLocation'],
        Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
      },
      {
        Sid: 'DdbProjectTable',
        Effect: 'Allow',
        Action: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:Query',
          'dynamodb:Scan',
          'dynamodb:BatchGetItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:DescribeTable',
        ],
        Resource: [
          `arn:aws:dynamodb:${region}:${accountId}:table/${table}`,
          `arn:aws:dynamodb:${region}:${accountId}:table/${table}/index/*`,
        ],
      },
      {
        Sid: 'ProjectSecrets',
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        Resource: secretArns,
      },
      {
        Sid: 'CloudWatchLogs',
        Effect: 'Allow',
        Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/fsg-${slug}*`,
      },
      {
        Sid: 'SesSend',
        Effect: 'Allow',
        Action: ['ses:SendEmail', 'ses:SendRawEmail'],
        Resource: '*',
      },
    ],
  };
}

async function ensureIamUser({ iam, userName, bucket, table, region, accountId, config, project, dryRun }) {
  if (dryRun) {
    let exists = false;
    try {
      await iam.send(new GetUserCommand({ UserName: userName }));
      exists = true;
    } catch {
      exists = false;
    }
    return { ok: true, dryRun: true, name: userName, reused: exists, action: exists ? 'reuse' : 'create' };
  }

  let reused = false;
  try {
    await iam.send(new GetUserCommand({ UserName: userName }));
    reused = true;
  } catch (err) {
    if (err?.name !== 'NoSuchEntityException' && err?.Code !== 'NoSuchEntity') throw err;
  }

  if (!reused) {
    await iam.send(
      new CreateUserCommand({
        UserName: userName,
        Tags: PROJECT_TAGS(config, project),
      }),
    );
  } else {
    try {
      await iam.send(new TagUserCommand({ UserName: userName, Tags: PROJECT_TAGS(config, project) }));
    } catch {
      /* ignore */
    }
  }

  await iam.send(
    new PutUserPolicyCommand({
      UserName: userName,
      PolicyName: `${userName}-fsg-inline`,
      PolicyDocument: JSON.stringify(inlineAccessPolicy({
        bucket, table, region, accountId, project,
      })),
    }),
  );

  // Never create long-lived access keys here — runtime uses the IAM role.
  return { ok: true, dryRun: false, name: userName, reused, action: reused ? 'reuse' : 'create', accessKeys: false };
}

async function ensureIamRole({ iam, roleName, bucket, table, region, accountId, config, project, dryRun }) {
  if (dryRun) {
    let exists = false;
    try {
      await iam.send(new GetRoleCommand({ RoleName: roleName }));
      exists = true;
    } catch {
      exists = false;
    }
    return { ok: true, dryRun: true, name: roleName, reused: exists, action: exists ? 'reuse' : 'create' };
  }

  let roleArn = null;
  let reused = false;
  try {
    const got = await iam.send(new GetRoleCommand({ RoleName: roleName }));
    roleArn = got.Role?.Arn || null;
    reused = true;
  } catch (err) {
    if (err?.name !== 'NoSuchEntityException' && err?.Code !== 'NoSuchEntity') throw err;
  }

  const assume = JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { Service: ['lambda.amazonaws.com', 'ecs-tasks.amazonaws.com'] },
        Action: 'sts:AssumeRole',
      },
    ],
  });

  if (!reused) {
    const created = await iam.send(
      new CreateRoleCommand({
        RoleName: roleName,
        AssumeRolePolicyDocument: assume,
        Description: `Least-privilege runtime for FSG project ${project}`,
        Tags: PROJECT_TAGS(config, project),
      }),
    );
    roleArn = created.Role?.Arn || null;
  } else {
    try {
      await iam.send(new TagRoleCommand({ RoleName: roleName, Tags: PROJECT_TAGS(config, project) }));
    } catch {
      /* ignore */
    }
  }

  const policy = inlineAccessPolicy({ bucket, table, region, accountId, project });
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: `${roleName}-inline`,
      PolicyDocument: JSON.stringify(policy),
    }),
  );

  return { ok: true, dryRun: false, name: roleName, roleArn, reused, action: reused ? 'reuse' : 'create' };
}

/**
 * Create or reuse private S3 bucket, on-demand DynamoDB table, and least-privilege IAM
 * user + runtime role. Safe to retry after partial failure. Never deletes.
 *
 * Inject s3Client / ddbClient / iamClient for tests. Live AWS is only touched when dryRun=false.
 */
export async function provisionAwsResources(config, {
  project = config.project,
  dryRun = config.provisionDryRun ?? config.dryRun,
  claimProject = true,
  discovered = {},
  s3Client,
  ddbClient,
  iamClient,
} = {}) {
  const resolved = resolveAwsResources({
    project,
    configAws: project === config.project ? config.aws : {},
    discovered,
    accountId: config.aws.accountId || AWS_ACCOUNT_ID,
    region: config.aws.region || AWS_DEFAULT_REGION,
  });
  const region = resolved.region || AWS_DEFAULT_REGION;
  const bucketRegion = resolved.bucketRegion || region;
  const accountId = resolved.accountId || AWS_ACCOUNT_ID;
  const roleName = resolved.roleName;

  const results = {
    ...resolved,
    ok: true,
    dryRun: Boolean(dryRun),
    steps: {},
    roleName,
  };

  // Dry-run without injected clients: plan only — never open real AWS connections from tests/CI.
  if (dryRun && !s3Client && !ddbClient && !iamClient) {
    results.steps = {
      s3: { ok: true, dryRun: true, name: resolved.bucket, reused: resolved.reused.bucket, action: resolved.reused.bucket ? 'reuse' : 'create' },
      dynamodb: { ok: true, dryRun: true, name: resolved.table, reused: resolved.reused.table, action: resolved.reused.table ? 'reuse' : 'create' },
      iamUser: { ok: true, dryRun: true, name: resolved.iamUser, reused: false, action: 'create' },
      iamRole: { ok: true, dryRun: true, name: roleName, reused: false, action: 'create' },
    };
    return results;
  }

  const s3 = s3Client || new S3Client({ region: bucketRegion });
  const ddb = ddbClient || new DynamoDBClient({ region });
  const iam = iamClient || new IAMClient({ region: 'us-east-1' });

  try {
    results.steps.s3 = await ensureS3({
      s3,
      bucket: resolved.bucket,
      region: bucketRegion,
      config,
      project,
      dryRun,
      claimProject,
    });
    if (!results.steps.s3.ok) results.ok = false;
  } catch (err) {
    results.steps.s3 = { ok: false, error: err.message, name: resolved.bucket };
    results.ok = false;
  }

  try {
    results.steps.dynamodb = await ensureDdb({
      ddb,
      table: resolved.table,
      config,
      project,
      dryRun,
    });
    if (!results.steps.dynamodb.ok) results.ok = false;
  } catch (err) {
    results.steps.dynamodb = { ok: false, error: err.message, name: resolved.table };
    results.ok = false;
  }

  try {
    results.steps.iamUser = await ensureIamUser({
      iam,
      userName: resolved.iamUser,
      bucket: resolved.bucket,
      table: resolved.table,
      region,
      accountId,
      config,
      project,
      dryRun,
    });
    if (!results.steps.iamUser.ok) results.ok = false;
  } catch (err) {
    results.steps.iamUser = { ok: false, error: err.message, name: resolved.iamUser };
    results.ok = false;
  }

  try {
    results.steps.iamRole = await ensureIamRole({
      iam,
      roleName,
      bucket: resolved.bucket,
      table: resolved.table,
      region,
      accountId,
      config,
      project,
      dryRun,
    });
    if (!results.steps.iamRole.ok) results.ok = false;
  } catch (err) {
    results.steps.iamRole = { ok: false, error: err.message, name: roleName };
    results.ok = false;
  }

  // Reflect create-vs-reuse after live steps.
  results.reused = {
    bucket: Boolean(results.steps.s3?.reused || resolved.reused.bucket),
    table: Boolean(results.steps.dynamodb?.reused || resolved.reused.table),
    fromCatalog: resolved.reused.fromCatalog,
  };

  if (!results.ok) {
    results.error = 'One or more AWS provisioning steps failed; retry is safe (create-or-reuse).';
  }
  return results;
}
