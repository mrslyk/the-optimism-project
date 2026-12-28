import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutBucketTaggingCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import {
  DynamoDBClient,
  DescribeTableCommand,
  CreateTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTimeToLiveCommand,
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
import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './config.js';
import { resolveAwsResources } from './resources.js';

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

async function ensureS3({ s3, bucket, region, config, project, dryRun }) {
  if (dryRun) {
    const exists = await headBucket(s3, bucket).catch(() => false);
    return { ok: true, dryRun: true, name: bucket, reused: exists, action: exists ? 'reuse' : 'create' };
  }
  const exists = await headBucket(s3, bucket);
  if (exists) return { ok: true, dryRun: false, name: bucket, reused: true, action: 'reuse' };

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

async function tableExists(ddb, TableName) {
  try {
    await ddb.send(new DescribeTableCommand({ TableName }));
    return true;
  } catch (err) {
    if (err?.name === 'ResourceNotFoundException') return false;
    throw err;
  }
}

async function ensureDdb({ ddb, table, config, project, dryRun }) {
  if (dryRun) {
    const exists = await tableExists(ddb, table).catch(() => false);
    return { ok: true, dryRun: true, name: table, reused: exists, action: exists ? 'reuse' : 'create' };
  }
  const exists = await tableExists(ddb, table);
  if (exists) {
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
    return { ok: true, dryRun: false, name: table, reused: true, action: 'reuse' };
  }

  await ddb.send(
    new CreateTableCommand({
      TableName: table,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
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
  return { ok: true, dryRun: false, name: table, reused: false, action: 'create' };
}

function inlineAccessPolicy({ bucket, table, region, accountId }) {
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
      PolicyDocument: JSON.stringify(inlineAccessPolicy({ bucket, table, region, accountId })),
    }),
  );

  return { ok: true, dryRun: false, name: userName, reused, action: reused ? 'reuse' : 'create' };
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

  await iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: `${roleName}-inline`,
      PolicyDocument: JSON.stringify({
        ...inlineAccessPolicy({ bucket, table, region, accountId }),
        Statement: [
          ...inlineAccessPolicy({ bucket, table, region, accountId }).Statement,
          {
            Sid: 'Logs',
            Effect: 'Allow',
            Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: `arn:aws:logs:${region}:${accountId}:log-group:/aws/lambda/*`,
          },
        ],
      }),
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
  dryRun = config.dryRun,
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
  const accountId = resolved.accountId || AWS_ACCOUNT_ID;
  const roleName =
    resolved.runtimeRole
    || resolved.known?.runtimeRole
    || `fsg-${String(resolved.project || project).replace(/[^a-z0-9-]+/gi, '-').slice(0, 40)}-runtime`;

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
    results.hosting = {
      ok: true,
      note:
        'AWS hosting for FSG projects is private S3 + on-demand DynamoDB + least-privilege IAM. ' +
        'Project Lambda/API packaging remains launcher-specific and is not rewritten by fsg-kit.',
    };
    return results;
  }

  const s3 = s3Client || new S3Client({ region });
  const ddb = ddbClient || new DynamoDBClient({ region });
  const iam = iamClient || new IAMClient({ region: 'us-east-1' });

  try {
    results.steps.s3 = await ensureS3({
      s3,
      bucket: resolved.bucket,
      region,
      config,
      project,
      dryRun,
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

  results.hosting = {
    ok: results.ok,
    note:
      'AWS hosting for FSG projects is private S3 + on-demand DynamoDB + least-privilege IAM. ' +
      'Project Lambda/API packaging remains launcher-specific and is not rewritten by fsg-kit.',
  };

  if (!results.ok) {
    results.error = 'One or more AWS provisioning steps failed; retry is safe (create-or-reuse).';
  }
  return results;
}
