/**
 * AWS Lambda entry for The Optimism Project FSG endpoints (us-west-2).
 * Runtime role: fsg-optimism-runtime (no long-lived access keys).
 * Secrets: Secrets Manager secret fsg/optimism/runtime (or FSG_SECRETS_ARN).
 * Store: dfx-543135316866-optimism-store / dfx-543135316866-optimism-registry
 * Site: private S3 + CloudFront (see infra/aws/template.yaml).
 *
 * Do not wire Netlify Deploy Previews to this runtime.
 */
import { createFsg } from '../../lib/fsg/index.js';

let fsgPromise;
let secretsLoaded = false;

async function loadSecretsIntoEnv() {
  if (secretsLoaded) return;
  const arn = process.env.FSG_SECRETS_ARN || process.env.FSG_SECRETS_MANAGER_ARN;
  if (!arn) {
    secretsLoaded = true;
    return;
  }
  const { SecretsManagerClient, GetSecretValueCommand } = await import(
    '@aws-sdk/client-secrets-manager'
  );
  const client = new SecretsManagerClient({ region: process.env.FSG_AWS_REGION || 'us-west-2' });
  const out = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  const raw = out.SecretString || Buffer.from(out.SecretBinary || '', 'base64').toString('utf8');
  const parsed = JSON.parse(raw);
  for (const [k, v] of Object.entries(parsed)) {
    if (v != null && process.env[k] == null) process.env[k] = String(v);
  }
  secretsLoaded = true;
}

async function getFsg() {
  if (!fsgPromise) {
    fsgPromise = (async () => {
      await loadSecretsIntoEnv();
      return createFsg({
        env: {
          ...process.env,
          FSG_PROJECT: process.env.FSG_PROJECT || 'optimism',
          FSG_LAUNCHER: process.env.FSG_LAUNCHER || 'optimism',
          FSG_HOSTING: process.env.FSG_HOSTING || 'aws-production',
          FSG_STORE: process.env.FSG_STORE || 'aws',
          FSG_AWS_USE_INSTANCE_ROLE: process.env.FSG_AWS_USE_INSTANCE_ROLE || '1',
          FSG_SLYK_DOMAIN_SLUG: process.env.FSG_SLYK_DOMAIN_SLUG || 'optimism',
          FSG_S3_BUCKET: process.env.FSG_S3_BUCKET || 'dfx-543135316866-optimism-store',
          FSG_DDB_TABLE: process.env.FSG_DDB_TABLE || 'dfx-543135316866-optimism-registry',
          FSG_SITE_BUCKET: process.env.FSG_SITE_BUCKET || 'dfx-543135316866-optimism-site',
          FSG_AWS_REGION: process.env.FSG_AWS_REGION || 'us-west-2',
          FSG_STRIPE_PLATFORM_ACCOUNT: process.env.FSG_STRIPE_PLATFORM_ACCOUNT || 'acct_1FUya9IaVtodKh2s',
          FSG_STRIPE_PROVIDER: process.env.FSG_STRIPE_PROVIDER || 'slykpay',
          FSG_SLYK_OWNER_EMAIL: process.env.FSG_SLYK_OWNER_EMAIL || 'tim@slyk.io',
        },
      });
    })().catch((err) => {
      fsgPromise = null;
      throw err;
    });
  }
  return fsgPromise;
}

export const handler = async (event, context) => {
  void context;
  const fsg = await getFsg();
  return fsg.routeLambda(event);
};
