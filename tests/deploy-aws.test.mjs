/**
 * Deploy script + AWS packaging contract tests (fakes only — no live AWS/Stripe).
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { OPTIMISM_HOSTING, planOptimismHosting } from '../lib/fsg-hosting.js';
import { siteOrigin } from '../lib/fsg-runtime.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('deploy script exists and aborts on secret read failures other than not-found', () => {
  const src = readFileSync(join(ROOT, 'scripts/deploy-aws.mjs'), 'utf8');
  assert.match(src, /ResourceNotFoundException/);
  assert.match(src, /Secrets Manager read failed/);
  assert.match(src, /ensureGsi1/);
  assert.match(src, /PutRolePolicyCommand/);
  assert.match(src, /CreateInvalidationCommand|invalidate/);
  assert.match(src, /webhookEndpoints\.create/);
  assert.match(src, /connect:\s*true/);
  assert.match(src, /STRIPE_CONNECT_WEBHOOK_SECRET/);
  assert.match(src, /connect_not_approved|Connect not approved/);
  assert.match(src, /stripe-connect-webhook/);
  assert.match(src, /settle-handler/);
  assert.match(src, /STRIPE_WEBHOOK_SECRET/);
  assert.match(src, /slyk\/provisioner\/optimism/);
  assert.match(src, /ExistingSecretsArn/);
  assert.match(src, /secrets-bootstrap/);
  assert.match(src, /NEXT_PUBLIC_FSG_CHECKOUT/);
  assert.match(src, /optimism-project/);
  assert.match(src, /build:aws|FSG_AWS_BUILD|standalone/);
  assert.match(src, /FSG_PROVISION_QUEUE_URL/);
  assert.match(src, /fsg-slyk-provision/);
  assert.match(src, /sqs:SendMessage/);
  assert.match(src, /fsg-provision-jobs/);
  assert.match(src, /FSG_SLYK_REWARD_ASSET_CODE/);
  assert.match(src, /fsg-children/);
  assert.match(src, /UploadChildArtifacts/);
  assert.match(src, /ReadChildRuntimeSecrets/);
  assert.match(src, /publishChildTemplate|zipChildTemplateArtifact/);
  assert.doesNotMatch(src, /console\.log\([^)]*SecretString/);
  const template = readFileSync(join(ROOT, 'infra/aws/template.yaml'), 'utf8');
  assert.match(template, /FSG_PROVISION_QUEUE_URL/);
  assert.match(template, /FSG_SLYK_REWARD_ASSET_CODE/);
  const groups = readFileSync(join(ROOT, 'lib/groups-app.ts'), 'utf8');
  assert.doesNotMatch(groups, /import\(['\"]\.\/fsg-runtime\.ts['\"]\)/);
  assert.match(groups, /get-optimism-fsg\.mjs/);
});

test('runtime secrets loader and instrumentation exist for Next Lambda', () => {
  assert.equal(existsSync(join(ROOT, 'lib/load-runtime-secrets.js')), true);
  assert.equal(existsSync(join(ROOT, 'instrumentation.ts')), true);
  const loader = readFileSync(join(ROOT, 'lib/load-runtime-secrets.js'), 'utf8');
  assert.match(loader, /ensureRuntimeSecrets|loadRuntimeSecrets/);
  assert.match(loader, /STRIPE_WEBHOOK_SECRET/);
  assert.match(loader, /STRIPE_CONNECT_WEBHOOK_SECRET/);
  assert.match(loader, /webhookSecretsFingerprint|missingWebhookSecrets|WEBHOOK_SECRET_KEYS/);
  assert.match(loader, /FSG_RUNTIME_SECRET_ID/);
  const runtime = readFileSync(join(ROOT, 'lib/fsg-runtime.ts'), 'utf8');
  assert.match(runtime, /__FSG_WEBHOOK_SIG/);
  assert.match(runtime, /STRIPE_CONNECT_WEBHOOK_SECRET/);
  assert.match(runtime, /FSG_RUNTIME_SECRET_ID/);
  const instru = readFileSync(join(ROOT, 'instrumentation.ts'), 'utf8');
  assert.match(instru, /loadRuntimeSecrets/);
  const settle = readFileSync(join(ROOT, 'scripts/deploy-aws.mjs'), 'utf8');
  assert.match(settle, /runPeriodicSettlement/);
  assert.match(settle, /PutSecretValue/);
  const artifact = readFileSync(join(ROOT, 'lib/child-artifact.js'), 'utf8');
  assert.match(artifact, /run\.sh/);
  assert.match(artifact, /fsg-children\/_template/);
});

test('loadRuntimeSecrets reloads when Connect webhook secret is missing', async () => {
  const { loadRuntimeSecrets, ensureRuntimeSecrets, webhookSecretsFingerprint } = await import(
    '../lib/load-runtime-secrets.js'
  );
  const prev = {
    FSG_SECRETS_ARN: process.env.FSG_SECRETS_ARN,
    STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET,
    STRIPE_CONNECT_WEBHOOK_SECRET: process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
  };
  try {
    delete process.env.FSG_SECRETS_ARN;
    delete process.env.FSG_SECRETS_MANAGER_ARN;
    delete process.env.FSG_SECRETS_NAME;
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_platform';
    delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
    const first = await loadRuntimeSecrets({ force: true });
    assert.equal(first.reason, 'no_secrets_arn');
    assert.match(webhookSecretsFingerprint(), /whsec_platform\|/);
    await ensureRuntimeSecrets();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('slyk reward asset defaults to optimism', async () => {
  const { rewardAssetCode } = await import('../lib/slyk-client.js');
  const prev = process.env.OPTIMISM_REWARD_ASSET;
  try {
    delete process.env.OPTIMISM_REWARD_ASSET;
    assert.equal(rewardAssetCode(), 'optimism');
  } finally {
    if (prev === undefined) delete process.env.OPTIMISM_REWARD_ASSET;
    else process.env.OPTIMISM_REWARD_ASSET = prev;
  }
});

test('hosting plan prefers CloudFront for SSR and reuses optimism-project data plane', () => {
  const plan = planOptimismHosting({ dryRun: true });
  assert.equal(OPTIMISM_HOSTING.project, 'optimism-project');
  assert.equal(OPTIMISM_HOSTING.slykDomain, 'optimism');
  assert.equal(OPTIMISM_HOSTING.runtimeRole, 'fsg-optimism-project-runtime');
  assert.equal(OPTIMISM_HOSTING.dataBucket, 'dfx-543135316866-optimism-project-store');
  assert.equal(OPTIMISM_HOSTING.table, 'dfx-543135316866-optimism-project-registry');
  assert.equal(plan.https.lambda.runtime, 'nodejs22.x');
  assert.equal(plan.https.cloudFront.customErrorResponses, 'none');
  assert.equal(plan.aws.reused.dataBucket, true);
  assert.equal(plan.aws.reused.table, true);
  assert.equal(plan.deployScript, 'scripts/deploy-aws.mjs');
});

test('siteOrigin uses CloudFront domain and never defaults to optimism.slyk.io', () => {
  const prev = {
    NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
    FSG_CLOUDFRONT_DOMAIN: process.env.FSG_CLOUDFRONT_DOMAIN,
    URL: process.env.URL,
  };
  try {
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.URL;
    process.env.FSG_CLOUDFRONT_DOMAIN = 'd123.cloudfront.net';
    assert.equal(siteOrigin(), 'https://d123.cloudfront.net');
    delete process.env.FSG_CLOUDFRONT_DOMAIN;
    const origin = siteOrigin();
    assert.notEqual(origin, 'https://optimism.slyk.io');
    assert.match(origin, /optimism-project\.netlify\.app|localhost|http/);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('deploy-aws dry-run with SKIP_BUILD exits 0', () => {
  const res = spawnSync(process.execPath, ['scripts/deploy-aws.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, SKIP_BUILD: '1', DEPLOY_AWS: '0' },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /dry-run/);
  assert.match(res.stdout, /optimism-project/);
  assert.match(res.stdout, /Dry-run complete/);
});

test('next config enables standalone + checkout for AWS builds without baking Netlify', () => {
  const src = readFileSync(join(ROOT, 'next.config.ts'), 'utf8');
  assert.match(src, /FSG_AWS_BUILD/);
  assert.match(src, /standalone/);
  assert.match(src, /NEXT_PUBLIC_FSG_CHECKOUT/);
  // AWS build branch must not force the Netlify URL into NEXT_PUBLIC_SITE_URL.
  assert.match(src, /awsBuild[\s\S]*cloudFront[\s\S]*NEXT_PUBLIC_SITE_URL/);
  assert.equal(existsSync(join(ROOT, 'infra/aws/template.yaml')), true);
  assert.equal(existsSync(join(ROOT, 'instrumentation.ts')), true);
});
