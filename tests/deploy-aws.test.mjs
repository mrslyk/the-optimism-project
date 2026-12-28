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
  assert.match(src, /NEXT_PUBLIC_FSG_CHECKOUT/);
  assert.match(src, /optimism-project/);
  assert.match(src, /build:aws|FSG_AWS_BUILD|standalone/);
  assert.doesNotMatch(src, /console\.log\([^)]*SecretString/);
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

test('next config enables standalone + checkout for AWS builds', () => {
  const src = readFileSync(join(ROOT, 'next.config.ts'), 'utf8');
  assert.match(src, /FSG_AWS_BUILD/);
  assert.match(src, /standalone/);
  assert.match(src, /NEXT_PUBLIC_FSG_CHECKOUT/);
  assert.equal(existsSync(join(ROOT, 'infra/aws/template.yaml')), true);
});
