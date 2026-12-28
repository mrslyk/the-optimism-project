#!/usr/bin/env node
/**
 * Idempotent AWS deploy for The Optimism Project.
 *
 * Builds the Next.js standalone app, packages for Lambda (nodejs22.x + Web Adapter),
 * merges Secrets Manager without printing or wiping values, creates/updates the SAM stack
 * (reusing existing store/registry/role), ensures additive gsi1 on the registry table,
 * scopes fsg-optimism-project-runtime for secret read + CloudWatch logs, uploads public
 * assets, invalidates CloudFront, and registers an additive Stripe webhook.
 *
 * Dry-run by default unless DEPLOY_AWS=1. Never prints secret values.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPTIMISM_HOSTING } from '../lib/fsg-hosting.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PACKAGE_DIR = join(ROOT, '.aws-next');
const REGION = process.env.FSG_AWS_REGION || OPTIMISM_HOSTING.region;
const ACCOUNT = process.env.FSG_AWS_ACCOUNT_ID || OPTIMISM_HOSTING.accountId;
const STACK = process.env.FSG_AWS_STACK || 'optimism-project-app';
const DATA_BUCKET = process.env.FSG_S3_BUCKET || OPTIMISM_HOSTING.dataBucket;
const TABLE = process.env.FSG_DDB_TABLE || OPTIMISM_HOSTING.table;
const SITE_BUCKET = process.env.FSG_SITE_BUCKET || OPTIMISM_HOSTING.siteBucket;
const ROLE_NAME = process.env.FSG_RUNTIME_ROLE || OPTIMISM_HOSTING.runtimeRole;
const SECRET_NAME = process.env.FSG_SECRETS_NAME || OPTIMISM_HOSTING.secretsName;
const SLYK_PROVISIONER_SECRET = process.env.FSG_SLYK_PROVISIONER_SECRET || 'slyk/provisioner/optimism';
const LIVE = process.env.DEPLOY_AWS === '1';

function log(msg) {
  process.stdout.write(`${msg}\n`);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: opts.stdio || 'pipe', env: { ...process.env, ...opts.env } });
  if (res.status !== 0) {
    const err = new Error(`${cmd} ${args.join(' ')} failed (${res.status})`);
    err.stdout = res.stdout;
    err.stderr = res.stderr;
    throw err;
  }
  return res;
}

function suppliedSecrets() {
  const keys = [
    'STRIPE_SECRET_KEY',
    'STRIPE_WEBHOOK_SECRET',
    'STRIPE_CONNECT_WEBHOOK_SECRET',
    'FSG_ADMIN_TOKEN',
    'FSG_MAILER_URL',
    'FSG_MAILER_TOKEN',
    'FSG_MAILER_FROM_EMAIL',
    'FSG_MAILER_FROM_NAME',
    'SLYK_API_KEY',
    'OPTIMISM_SESSION_SECRET',
    'FSG_SAAS_MANAGER_URL',
    'FSG_SETTING_MANAGER_URL',
    'FSG_SLYK_OWNER_PASSWORD',
    'FSG_PLATFORM_FEE_BPS',
    'FSG_STRIPE_PROJECT_ACCOUNT',
  ];
  const out = {};
  for (const k of keys) {
    if (process.env[k] != null && process.env[k] !== '') out[k] = process.env[k];
  }
  return out;
}

/**
 * Runtime secret fsg/optimism-project/runtime is owned ONLY by this script.
 * CloudFormation receives ExistingSecretsArn and must never CreateSecret the same name.
 */
async function readSlykProvisionerApiKey(sm) {
  const { GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  try {
    const got = await sm.send(new GetSecretValueCommand({ SecretId: SLYK_PROVISIONER_SECRET }));
    const raw = got.SecretString || Buffer.from(got.SecretBinary || '', 'base64').toString('utf8');
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (!trimmed.startsWith('{')) {
      log(`Loaded Slyk API key from ${SLYK_PROVISIONER_SECRET}`);
      return trimmed;
    }
    const parsed = JSON.parse(trimmed);
    const key =
      parsed.apiKey
      || parsed.API_KEY
      || parsed.SLYK_API_KEY
      || parsed.key
      || '';
    if (key) {
      log(`Loaded Slyk API key from ${SLYK_PROVISIONER_SECRET}`);
      return String(key);
    }
    log(`Secret ${SLYK_PROVISIONER_SECRET} has no recognizable API key field`);
    return '';
  } catch (err) {
    const missing =
      err?.name === 'ResourceNotFoundException'
      || err?.__type === 'ResourceNotFoundException'
      || /ResourceNotFoundException|not found|can't find/i.test(String(err?.message || err));
    if (missing) {
      log(`Provisioner secret ${SLYK_PROVISIONER_SECRET} not found — leaving SLYK_API_KEY unchanged`);
      return '';
    }
    throw new Error(
      `Secrets Manager read failed for ${SLYK_PROVISIONER_SECRET}: ${err?.name || err?.message || err}`,
    );
  }
}

async function putRuntimeSecret(sm, body) {
  const { PutSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  if (!LIVE) {
    log(`[dry-run] would PutSecretValue ${SECRET_NAME} keys=${Object.keys(body).join(',')}`);
    return { dryRun: true };
  }
  await sm.send(new PutSecretValueCommand({ SecretId: SECRET_NAME, SecretString: JSON.stringify(body) }));
  return { ok: true };
}

async function mergeRuntimeSecret(sm, patch) {
  const { GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  let current = {};
  try {
    const got = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_NAME }));
    current = JSON.parse(got.SecretString || '{}');
  } catch (err) {
    const missing =
      err?.name === 'ResourceNotFoundException'
      || err?.__type === 'ResourceNotFoundException'
      || /ResourceNotFoundException|not found|can't find/i.test(String(err?.message || err));
    if (!missing) {
      throw new Error(`Secrets Manager read failed for ${SECRET_NAME}: ${err?.name || err?.message || err}`);
    }
  }
  const next = { ...current, ...patch };
  await putRuntimeSecret(sm, next);
  log(`Updated secret ${SECRET_NAME} (${Object.keys(patch).join(', ')})`);
  return { ok: true, keys: Object.keys(patch) };
}

async function ensureSecret(sm) {
  const { GetSecretValueCommand, CreateSecretCommand, DescribeSecretCommand } = await import(
    '@aws-sdk/client-secrets-manager'
  );
  const incoming = suppliedSecrets();
  const provisionerKey = await readSlykProvisionerApiKey(sm);
  if (provisionerKey) {
    incoming.SLYK_API_KEY = provisionerKey;
  }

  let existing = null;
  try {
    const got = await sm.send(new GetSecretValueCommand({ SecretId: SECRET_NAME }));
    const raw = got.SecretString || Buffer.from(got.SecretBinary || '', 'base64').toString('utf8');
    existing = JSON.parse(raw || '{}');
  } catch (err) {
    const missing =
      err?.name === 'ResourceNotFoundException'
      || err?.__type === 'ResourceNotFoundException'
      || /ResourceNotFoundException|not found|can't find/i.test(String(err?.message || err));
    if (!missing) {
      // Abort if reading an existing secret fails for any reason other than it not existing.
      throw new Error(`Secrets Manager read failed for ${SECRET_NAME}: ${err?.name || err?.message || err}`);
    }
  }

  if (!existing) {
    if (!incoming.OPTIMISM_SESSION_SECRET) {
      incoming.OPTIMISM_SESSION_SECRET = randomBytes(48).toString('base64url');
    }
    const body = {
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
      STRIPE_CONNECT_WEBHOOK_SECRET: '',
      FSG_ADMIN_TOKEN: '',
      FSG_MAILER_URL: '',
      FSG_MAILER_TOKEN: '',
      FSG_MAILER_FROM_EMAIL: '',
      FSG_MAILER_FROM_NAME: 'The Optimism Project',
      SLYK_API_KEY: '',
      SLYK_API_BASE: `https://${OPTIMISM_HOSTING.slykDomain}.slyk.io/api/v1`,
      SLYK_REWARD_ASSET_CODE: 'optimism',
      FSG_SLYK_REWARD_ASSET_CODE: 'optimism',
      SLYK_INVITE_CODE: 'OPTIMISM',
      OPTIMISM_SESSION_SECRET: '',
      // Manager URLs stay empty on Lambda — child provision uses the shared queue.
      FSG_SAAS_MANAGER_URL: '',
      FSG_SETTING_MANAGER_URL: '',
      FSG_PROVISION_QUEUE_URL: `https://sqs.us-west-2.amazonaws.com/${ACCOUNT}/fsg-slyk-provision`,
      FSG_SLYK_OWNER_PASSWORD: '',
      FSG_PLATFORM_FEE_BPS: '300',
      FSG_STRIPE_PROJECT_ACCOUNT: '',
      ...incoming,
    };
    if (!LIVE) {
      log(`[dry-run] would create secret ${SECRET_NAME} with keys: ${Object.keys(body).join(',')}`);
      return { arn: `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${SECRET_NAME}`, created: true, dryRun: true };
    }
    const created = await sm.send(
      new CreateSecretCommand({
        Name: SECRET_NAME,
        Description: 'Optimism Project FSG runtime secrets',
        SecretString: JSON.stringify(body),
        Tags: [
          { Key: 'fsg:project', Value: 'optimism-project' },
          { Key: 'fsg:managed-by', Value: 'deploy-aws' },
        ],
      }),
    );
    log(`Created secret ${SECRET_NAME}`);
    return { arn: created.ARN, created: true };
  }

  const merged = { ...existing };
  let changed = false;
  for (const [k, v] of Object.entries(incoming)) {
    if (merged[k] !== v) {
      merged[k] = v;
      changed = true;
    }
  }
  if (!merged.OPTIMISM_SESSION_SECRET) {
    merged.OPTIMISM_SESSION_SECRET = randomBytes(48).toString('base64url');
    changed = true;
  }
  if (!merged.SLYK_REWARD_ASSET_CODE) {
    merged.SLYK_REWARD_ASSET_CODE = 'optimism';
    changed = true;
  }
  if (!merged.FSG_SLYK_REWARD_ASSET_CODE) {
    merged.FSG_SLYK_REWARD_ASSET_CODE = merged.SLYK_REWARD_ASSET_CODE || 'optimism';
    changed = true;
  }
  if (!merged.FSG_PROVISION_QUEUE_URL) {
    merged.FSG_PROVISION_QUEUE_URL = `https://sqs.us-west-2.amazonaws.com/${ACCOUNT}/fsg-slyk-provision`;
    changed = true;
  }
  if (!changed) {
    log(`Secret ${SECRET_NAME} unchanged (merge no-op)`);
  } else if (!LIVE) {
    log(`[dry-run] would merge ${Object.keys(incoming).length} supplied key(s) into ${SECRET_NAME}`);
  } else {
    await putRuntimeSecret(sm, merged);
    log(`Merged supplied secrets into ${SECRET_NAME}`);
  }

  let arn = `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${SECRET_NAME}`;
  try {
    const desc = await sm.send(new DescribeSecretCommand({ SecretId: SECRET_NAME }));
    if (desc.ARN) arn = desc.ARN;
  } catch {
    // dry-run / missing describe permission — ARN prefix is enough for SAM param
  }
  return { arn, created: false, dryRun: !LIVE && changed ? true : undefined };
}

async function ensureGsi1(ddb) {
  const { DescribeTableCommand, UpdateTableCommand } = await import('@aws-sdk/client-dynamodb');
  const desc = await ddb.send(new DescribeTableCommand({ TableName: TABLE }));
  const gsis = desc.Table?.GlobalSecondaryIndexes || [];
  if (gsis.some((g) => g.IndexName === 'gsi1')) {
    log(`gsi1 already present on ${TABLE}`);
    return { existed: true };
  }
  // Support existing pk/sk schema; additively create gsi1.
  if (!LIVE) {
    log(`[dry-run] would create gsi1 on ${TABLE}`);
    return { existed: false, dryRun: true };
  }
  await ddb.send(
    new UpdateTableCommand({
      TableName: TABLE,
      AttributeDefinitions: [
        { AttributeName: 'gsi1pk', AttributeType: 'S' },
        { AttributeName: 'gsi1sk', AttributeType: 'S' },
      ],
      GlobalSecondaryIndexUpdates: [
        {
          Create: {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        },
      ],
    }),
  );
  log(`Created gsi1 on ${TABLE}`);
  return { existed: false };
}

async function ensureRuntimePermissions(iam, secretArn) {
  const { PutRolePolicyCommand } = await import('@aws-sdk/client-iam');
  const policy = {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'SecretsReadWrite',
        Effect: 'Allow',
        Action: [
          'secretsmanager:GetSecretValue',
          'secretsmanager:DescribeSecret',
          // Settle Lambda may persist a deferred Connect webhook signing secret.
          'secretsmanager:PutSecretValue',
        ],
        Resource: [
          secretArn,
          `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${SECRET_NAME}-*`,
        ],
      },
      // Completion callback reads worker-written child runtime secrets (SLYK_API_KEY).
      {
        Sid: 'ReadChildRuntimeSecrets',
        Effect: 'Allow',
        Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'],
        Resource: [
          `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:fsg/*/runtime`,
          `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:fsg/*/runtime-*`,
        ],
      },
      {
        Sid: 'CloudWatchLogs',
        Effect: 'Allow',
        Action: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: [
          `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/optimism-project-app`,
          `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/optimism-project-app:*`,
          `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/optimism-project-settle`,
          `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:/aws/lambda/optimism-project-settle:*`,
        ],
      },
      {
        Sid: 'DataPlane',
        Effect: 'Allow',
        Action: [
          's3:GetObject',
          's3:PutObject',
          's3:DeleteObject',
          's3:ListBucket',
          's3:GetBucketLocation',
        ],
        Resource: [`arn:aws:s3:::${DATA_BUCKET}`, `arn:aws:s3:::${DATA_BUCKET}/*`],
      },
      {
        Sid: 'SiteAssetsWrite',
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:ListBucket'],
        Resource: [`arn:aws:s3:::${SITE_BUCKET}`, `arn:aws:s3:::${SITE_BUCKET}/*`],
      },
      {
        Sid: 'Registry',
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
          `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE}`,
          `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${TABLE}/index/*`,
        ],
      },
      // Least-privilege enqueue onto the shared fsg-slyk-provision queue + own job rows.
      {
        Sid: 'EnqueueChildLaunch',
        Effect: 'Allow',
        Action: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
        Resource: `arn:aws:sqs:us-west-2:${ACCOUNT}:fsg-slyk-provision`,
      },
      {
        Sid: 'OwnLaunchJobs',
        Effect: 'Allow',
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        Resource: `arn:aws:dynamodb:us-west-2:${ACCOUNT}:table/fsg-provision-jobs`,
        Condition: {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': ['T#optimism-project'],
          },
        },
      },
      // Publish/copy complete child Lambda zips (standalone + frontend) for hybrid hosting.
      {
        Sid: 'UploadChildArtifacts',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:GetObject'],
        Resource: [`arn:aws:s3:::${DATA_BUCKET}/fsg-children/*`],
      },
    ],
  };
  if (!LIVE) {
    log(`[dry-run] would PutRolePolicy on ${ROLE_NAME} (secret+logs+data)`);
    return { dryRun: true };
  }
  await iam.send(
    new PutRolePolicyCommand({
      RoleName: ROLE_NAME,
      PolicyName: `${ROLE_NAME}-app-inline`,
      PolicyDocument: JSON.stringify(policy),
    }),
  );
  log(`Updated scoped inline policy on ${ROLE_NAME}`);
  return { ok: true };
}

function buildPackage() {
  log('Building Next.js standalone (Node >=22.13, FSG checkout enabled)…');
  run(
    'npm',
    ['run', 'build:aws'],
    {
      env: {
        FSG_AWS_BUILD: '1',
        NEXT_PUBLIC_FSG_CHECKOUT: '1',
        NODE_ENV: 'production',
      },
      stdio: 'inherit',
    },
  );

  rmSync(PACKAGE_DIR, { recursive: true, force: true });
  mkdirSync(PACKAGE_DIR, { recursive: true });

  const standalone = join(ROOT, '.next', 'standalone');
  if (!existsSync(standalone)) {
    throw new Error('Missing .next/standalone — ensure next.config sets output standalone for FSG_AWS_BUILD=1');
  }
  cpSync(standalone, PACKAGE_DIR, { recursive: true });

  const staticSrc = join(ROOT, '.next', 'static');
  const staticDest = join(PACKAGE_DIR, '.next', 'static');
  if (existsSync(staticSrc)) {
    mkdirSync(dirname(staticDest), { recursive: true });
    cpSync(staticSrc, staticDest, { recursive: true });
  }
  const publicSrc = join(ROOT, 'public');
  if (existsSync(publicSrc)) {
    cpSync(publicSrc, join(PACKAGE_DIR, 'public'), { recursive: true });
  }

  // Secrets bootstrap + settle handler must be present beside server.js (not only under .next).
  mkdirSync(join(PACKAGE_DIR, 'lib'), { recursive: true });
  cpSync(
    join(ROOT, 'lib', 'load-runtime-secrets.js'),
    join(PACKAGE_DIR, 'lib', 'load-runtime-secrets.js'),
  );
  cpSync(join(ROOT, 'lib', 'fsg'), join(PACKAGE_DIR, 'lib', 'fsg'), { recursive: true });
  writeFileSync(
    join(PACKAGE_DIR, 'secrets-bootstrap.mjs'),
    `import { loadRuntimeSecrets } from './lib/load-runtime-secrets.js';\nawait loadRuntimeSecrets();\n`,
  );
  cpSync(
    join(ROOT, 'lib', 'runtime-secret-write.js'),
    join(PACKAGE_DIR, 'lib', 'runtime-secret-write.js'),
  );
  writeFileSync(
    join(PACKAGE_DIR, 'settle-handler.mjs'),
    `import { loadRuntimeSecrets } from './lib/load-runtime-secrets.js';
import { createFsg } from './lib/fsg/index.js';

export async function handler(event = {}) {
  await loadRuntimeSecrets({ force: true });
  const fsg = await createFsg();
  // Sync Express readiness from Stripe, create deferred Connect webhook if possible,
  // then settle — does not require a redeploy or a prior account.updated delivery.
  const result = await fsg.payments.runPeriodicSettlement();
  return {
    statusCode: 200,
    body: JSON.stringify({
      ok: true,
      source: event?.source || 'fsg.settle',
      ...result,
      settledCount: Array.isArray(result?.settled) ? result.settled.length : 0,
    }),
  };
}
`,
  );

  const runSh = `#!/bin/bash
set -euo pipefail
cd "\${LAMBDA_TASK_ROOT}"
# Load Secrets Manager into process.env before Next.js starts.
exec node --import ./secrets-bootstrap.mjs server.js
`;
  const runPath = join(PACKAGE_DIR, 'run.sh');
  writeFileSync(runPath, runSh);
  chmodSync(runPath, 0o755);

  // Keep a thin marker for tests / packaging checks.
  writeFileSync(
    join(PACKAGE_DIR, 'optimism-package.json'),
    JSON.stringify(
      {
        project: OPTIMISM_HOSTING.project,
        slyk: OPTIMISM_HOSTING.slykDomain,
        runtime: 'nodejs22.x',
        secretsBootstrap: true,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  log(`Packaged ${PACKAGE_DIR}`);
}

/**
 * Zip the standalone package (includes .next/static + public + run.sh) for child hybrid hosting.
 */
function zipChildTemplateArtifact() {
  if (!existsSync(PACKAGE_DIR)) {
    throw new Error(`Missing package dir ${PACKAGE_DIR}; build before zipping child template`);
  }
  if (!existsSync(join(PACKAGE_DIR, 'run.sh'))) {
    throw new Error('Child template requires run.sh at package root (Lambda handler)');
  }
  const zipPath = join(ROOT, '.aws-child-lambda.zip');
  rmSync(zipPath, { force: true });
  // Lambda zip root must be the package contents (run.sh at zip root).
  const res = spawnSync('zip', ['-qr', zipPath, '.'], {
    cwd: PACKAGE_DIR,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`zip child template failed: ${res.stderr || res.stdout || res.status}`);
  }
  log(`Zipped child template artifact ${zipPath}`);
  return zipPath;
}

async function publishChildTemplate(s3, zipPath) {
  const { publishChildTemplateArtifact } = await import('../lib/child-artifact.js');
  if (!LIVE) {
    log(`[dry-run] would publish child template to s3://${DATA_BUCKET}/fsg-children/_template/lambda.zip`);
    return publishChildTemplateArtifact({
      s3Client: s3,
      bucket: DATA_BUCKET,
      zipPath,
      dryRun: true,
    });
  }
  const out = await publishChildTemplateArtifact({
    s3Client: s3,
    bucket: DATA_BUCKET,
    zipPath,
    dryRun: false,
  });
  log(`Published child template s3://${out.bucket}/${out.key} (${out.bytes} bytes)`);
  return out;
}

async function uploadPublicAssets(s3) {
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { readdirSync, statSync } = await import('node:fs');
  const { join: j } = await import('node:path');

  function* walk(dir, prefix = '') {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = j(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      if (statSync(full).isDirectory()) yield* walk(full, rel);
      else yield { full, key: rel.replace(/\\/g, '/') };
    }
  }

  const uploads = [];
  for (const { full, key } of walk(join(ROOT, '.next', 'static'), '_next/static')) {
    uploads.push({ full, key });
  }
  for (const { full, key } of walk(join(ROOT, 'public'))) {
    uploads.push({ full, key });
  }

  if (!LIVE) {
    log(`[dry-run] would upload ${uploads.length} public asset(s) to s3://${SITE_BUCKET}`);
    return { count: uploads.length, dryRun: true };
  }

  for (const { full, key } of uploads) {
    const body = readFileSync(full);
    const contentType =
      key.endsWith('.js') ? 'application/javascript'
        : key.endsWith('.css') ? 'text/css'
          : key.endsWith('.html') ? 'text/html'
            : key.endsWith('.svg') ? 'image/svg+xml'
              : key.endsWith('.png') ? 'image/png'
                : key.endsWith('.ico') ? 'image/x-icon'
                  : key.endsWith('.woff2') ? 'font/woff2'
                    : 'application/octet-stream';
    await s3.send(
      new PutObjectCommand({
        Bucket: SITE_BUCKET,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: key.startsWith('_next/static/') ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      }),
    );
  }
  log(`Uploaded ${uploads.length} asset(s) to s3://${SITE_BUCKET}`);
  return { count: uploads.length };
}

async function deployStack(cloudFrontDomain, secretsArn) {
  const params = [
    `Stage=production`,
    `ExistingRuntimeRoleArn=arn:aws:iam::${ACCOUNT}:role/${ROLE_NAME}`,
    `ExistingDataBucket=${DATA_BUCKET}`,
    `ExistingRegistryTable=${TABLE}`,
    `ExistingSecretsArn=${secretsArn || ''}`,
    `CloudFrontDomainOverride=${cloudFrontDomain || ''}`,
  ];
  if (!LIVE) {
    log(`[dry-run] would sam deploy --stack-name ${STACK} with params ${params.join(' ')}`);
    return { dryRun: true, cloudFrontDomain: cloudFrontDomain || null };
  }
  run(
    'sam',
    [
      'deploy',
      '--template-file',
      'infra/aws/template.yaml',
      '--stack-name',
      STACK,
      '--capabilities',
      'CAPABILITY_IAM',
      '--region',
      REGION,
      '--no-confirm-changeset',
      '--no-fail-on-empty-changeset',
      '--resolve-s3',
      '--parameter-overrides',
      ...params,
    ],
    { stdio: 'inherit' },
  );
  const out = run('aws', [
    'cloudformation',
    'describe-stacks',
    '--stack-name',
    STACK,
    '--region',
    REGION,
    '--query',
    'Stacks[0].Outputs',
    '--output',
    'json',
  ]);
  const outputs = JSON.parse(out.stdout || '[]');
  const map = Object.fromEntries(outputs.map((o) => [o.OutputKey, o.OutputValue]));
  return {
    cloudFrontDomain: map.CloudFrontDomain || null,
    distributionId: map.DistributionId || null,
    secretsArn: map.SecretsArn || null,
    apiEndpoint: map.ApiEndpoint || null,
  };
}

async function invalidate(distributionId) {
  if (!distributionId) return { skipped: true };
  if (!LIVE) {
    log(`[dry-run] would invalidate CloudFront ${distributionId}`);
    return { dryRun: true };
  }
  const { CloudFrontClient, CreateInvalidationCommand } = await import('@aws-sdk/client-cloudfront');
  const cf = new CloudFrontClient({ region: 'us-east-1' });
  await cf.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: {
        CallerReference: createHash('sha256').update(String(Date.now())).digest('hex').slice(0, 32),
        Paths: { Quantity: 1, Items: ['/*'] },
      },
    }),
  );
  log(`Invalidated CloudFront ${distributionId}`);
  return { ok: true };
}

function isConnectNotApprovedError(err) {
  const msg = String(err?.message || err || '');
  const code = String(err?.code || err?.raw?.code || '');
  return (
    /connect/i.test(msg)
    && (/not (yet )?approved|not enabled|must be enabled|application.*not|signed up for connect|does not have access to connect/i.test(msg)
      || code === 'connect_not_enabled'
      || code === 'account_invalid')
  ) || /You can only create connect webhook/i.test(msg);
}

async function ensureOneWebhook(stripe, {
  url,
  enabledEvents,
  description,
  connect = false,
}) {
  // Platform and Connect use distinct paths, so URL match is enough.
  const listed = await stripe.webhookEndpoints.list({ limit: 100 });
  const existing = (listed.data || []).find((w) => w.url === url);
  if (existing) {
    return { existed: true, id: existing.id, url, connect };
  }

  const params = {
    url,
    enabled_events: enabledEvents,
    description,
  };
  if (connect) params.connect = true;

  const created = await stripe.webhookEndpoints.create(params);
  return {
    existed: false,
    id: created.id,
    url,
    connect,
    secret: created.secret || null,
  };
}

/**
 * Platform webhook (checkout/refunds/disputes) + separate Connect webhook (account.updated).
 * Connect creation is deferred safely when Connect is not yet approved on the platform.
 */
async function ensureStripeWebhook(sm, cloudFrontDomain) {
  const host = cloudFrontDomain
    ? cloudFrontDomain.replace(/^https?:\/\//, '').replace(/\/$/, '')
    : null;
  if (!host) {
    log('Skipping Stripe webhook registration (no CloudFront domain yet)');
    return { skipped: true };
  }
  const platformUrl = `https://${host}/api/stripe-webhook`;
  const connectUrl = `https://${host}/api/stripe-connect-webhook`;
  if (!process.env.STRIPE_SECRET_KEY) {
    log('Skipping Stripe webhook (STRIPE_SECRET_KEY not supplied)');
    return { skipped: true };
  }
  if (!LIVE) {
    log(`[dry-run] would ensure platform webhook ${platformUrl} and Connect webhook ${connectUrl}`);
    return { dryRun: true, platformUrl, connectUrl };
  }

  const { default: Stripe } = await import('stripe');
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

  const platformEvents = [
    'checkout.session.completed',
    'checkout.session.async_payment_succeeded',
    'checkout.session.async_payment_failed',
    'checkout.session.expired',
    'payment_intent.succeeded',
    'payment_intent.payment_failed',
    'charge.refunded',
    'charge.dispute.created',
    'transfer.created',
    'transfer.reversed',
  ];
  const connectEvents = ['account.updated'];

  const platform = await ensureOneWebhook(stripe, {
    url: platformUrl,
    enabledEvents: platformEvents,
    description: 'optimism-project platform webhook (additive)',
    connect: false,
  });
  if (platform.existed) {
    log(`Stripe platform webhook already present for ${platformUrl}`);
  } else {
    log(`Created additive Stripe platform webhook ${platform.id}`);
    if (platform.secret) {
      await mergeRuntimeSecret(sm, { STRIPE_WEBHOOK_SECRET: platform.secret });
      log('Saved Stripe platform webhook signing secret into runtime secret');
    } else {
      log('Platform webhook create returned no signing secret — STRIPE_WEBHOOK_SECRET unchanged');
    }
  }

  let connect = { deferred: false };
  try {
    connect = await ensureOneWebhook(stripe, {
      url: connectUrl,
      enabledEvents: connectEvents,
      description: 'optimism-project connect webhook (additive)',
      connect: true,
    });
    if (connect.existed) {
      log(`Stripe Connect webhook already present for ${connectUrl}`);
    } else {
      log(`Created additive Stripe Connect webhook ${connect.id}`);
      if (connect.secret) {
        await mergeRuntimeSecret(sm, { STRIPE_CONNECT_WEBHOOK_SECRET: connect.secret });
        log('Saved Stripe Connect webhook signing secret into runtime secret');
      } else {
        log('Connect webhook create returned no signing secret — STRIPE_CONNECT_WEBHOOK_SECRET unchanged');
      }
    }
  } catch (err) {
    if (isConnectNotApprovedError(err)) {
      log('Stripe Connect not approved yet — deferring Connect webhook until Connect is enabled');
      connect = { deferred: true, reason: 'connect_not_approved', url: connectUrl };
    } else {
      throw err;
    }
  }

  return { platform, connect };
}

async function migrateCloudflareAppData() {
  // D1 schema is empty; R2 unused. Preserve path for any future export files.
  const exportPath = process.env.CF_DATA_EXPORT || join(ROOT, '.cloudflare-export.json');
  if (!existsSync(exportPath)) {
    log('Cloudflare→AWS data migrate: no export present (D1 unused); nothing to copy');
    return { migrated: 0 };
  }
  const payload = JSON.parse(readFileSync(exportPath, 'utf8'));
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (!items.length) {
    log('Cloudflare→AWS data migrate: export empty');
    return { migrated: 0 };
  }
  if (!LIVE) {
    log(`[dry-run] would migrate ${items.length} item(s) into ${TABLE}`);
    return { migrated: items.length, dryRun: true };
  }
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, PutCommand } = await import('@aws-sdk/lib-dynamodb');
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  let n = 0;
  for (const item of items) {
    if (!item?.pk || !item?.sk) continue;
    await ddb.send(
      new PutCommand({
        TableName: TABLE,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    ).catch((err) => {
      if (err?.name !== 'ConditionalCheckFailedException') throw err;
    });
    n += 1;
  }
  log(`Migrated/preserved ${n} Cloudflare export item(s) into ${TABLE}`);
  return { migrated: n };
}

async function main() {
  log(`deploy-aws (${LIVE ? 'LIVE' : 'dry-run'}) project=${OPTIMISM_HOSTING.project} slyk=${OPTIMISM_HOSTING.slykDomain}`);
  let childZipPath = null;
  if (process.env.SKIP_BUILD === '1') {
    log('SKIP_BUILD=1 — packaging skipped (tests)');
  } else {
    buildPackage();
    childZipPath = zipChildTemplateArtifact();
  }

  if (!LIVE) {
    if (childZipPath) {
      await publishChildTemplate(null, childZipPath);
    } else {
      log('[dry-run] would publish child template to s3://…/fsg-children/_template/lambda.zip after build');
    }
    await migrateCloudflareAppData();
    log('Dry-run complete. Set DEPLOY_AWS=1 to apply (operator-owned).');
    return;
  }

  const { SecretsManagerClient } = await import('@aws-sdk/client-secrets-manager');
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { IAMClient } = await import('@aws-sdk/client-iam');
  const { S3Client } = await import('@aws-sdk/client-s3');

  const sm = new SecretsManagerClient({ region: REGION });
  const ddb = new DynamoDBClient({ region: REGION });
  const iam = new IAMClient({ region: 'us-east-1' });
  const s3 = new S3Client({ region: REGION });

  const secret = await ensureSecret(sm);
  await ensureGsi1(ddb);
  await ensureRuntimePermissions(iam, secret.arn);
  await migrateCloudflareAppData();

  let stack = await deployStack(process.env.FSG_CLOUDFRONT_DOMAIN || '', secret.arn);
  // Second pass so Lambda env gets the real CloudFront domain for checkout returns.
  if (stack.cloudFrontDomain && stack.cloudFrontDomain !== process.env.FSG_CLOUDFRONT_DOMAIN) {
    stack = await deployStack(stack.cloudFrontDomain, secret.arn);
  }
  await uploadPublicAssets(s3);
  if (!childZipPath) childZipPath = zipChildTemplateArtifact();
  await publishChildTemplate(s3, childZipPath);
  await invalidate(stack.distributionId);
  await ensureStripeWebhook(sm, stack.cloudFrontDomain);
  log(`Done. CloudFront=${stack.cloudFrontDomain || '(pending)'} API=${stack.apiEndpoint || ''}`);
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
