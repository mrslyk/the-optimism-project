/**
 * Complete AWS HTTPS hosting plan for The Optimism Project.
 * Idempotent create-or-reuse names — never applied from this module (plan only).
 *
 * Stack: private data S3 + site S3 (OAC) + CloudFront + Lambda + HTTP API + Secrets Manager.
 * Runtime uses IAM role fsg-optimism-runtime; no long-lived access keys.
 */
import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './fsg/config.js';
import { resolveAwsResources } from './fsg/resources.js';

export const OPTIMISM_HOSTING = Object.freeze({
  project: 'optimism',
  launcher: 'optimism',
  slykDomain: 'optimism',
  slykOrigin: 'https://optimism.slyk.io',
  accountId: AWS_ACCOUNT_ID,
  region: AWS_DEFAULT_REGION,
  runtimeRole: 'fsg-optimism-runtime',
  dataBucket: `dfx-${AWS_ACCOUNT_ID}-optimism-store`,
  siteBucket: `dfx-${AWS_ACCOUNT_ID}-optimism-site`,
  table: `dfx-${AWS_ACCOUNT_ID}-optimism-registry`,
  secretsName: 'fsg/optimism/runtime',
  lambdaName: 'optimism-fsg-api',
  httpApiName: 'optimism-fsg-http',
  cloudFrontComment: 'The Optimism Project HTTPS (private S3 + API)',
  noNetlifyDeployPreviews: true,
  noLongLivedAccessKeys: true,
});

/**
 * Plan HTTPS hosting resources. Does not create anything.
 * Pass discovered inventory to bind to existing names.
 */
export function planOptimismHosting({
  discovered = {},
  configAws = {},
  dryRun = true,
} = {}) {
  const aws = resolveAwsResources({
    project: OPTIMISM_HOSTING.project,
    configAws,
    discovered,
    accountId: OPTIMISM_HOSTING.accountId,
    region: OPTIMISM_HOSTING.region,
  });

  const siteBucket =
    configAws.siteBucket
    || discovered.siteBucket
    || OPTIMISM_HOSTING.siteBucket;

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    project: OPTIMISM_HOSTING.project,
    launcher: OPTIMISM_HOSTING.launcher,
    slyk: {
      domain: OPTIMISM_HOSTING.slykDomain,
      origin: OPTIMISM_HOSTING.slykOrigin,
      ownerEmail: 'tim@slyk.io',
      features: ['users', 'groups', 'tasks', 'rewards', 'admin'],
      sendInvite: false,
      sendConfirmation: false,
      sendNotification: false,
    },
    aws: {
      accountId: OPTIMISM_HOSTING.accountId,
      region: OPTIMISM_HOSTING.region,
      dataBucket: aws.bucket,
      siteBucket,
      table: aws.table,
      runtimeRole: OPTIMISM_HOSTING.runtimeRole,
      reused: aws.reused,
    },
    https: {
      cloudFront: {
        comment: OPTIMISM_HOSTING.cloudFrontComment,
        origins: [
          { id: 'site-s3', type: 's3-oac', bucket: siteBucket },
          { id: 'fsg-api', type: 'http-api', note: 'API Gateway HTTP API → Lambda' },
        ],
        behaviors: [
          { pathPattern: '/api/*', origin: 'fsg-api' },
          { pathPattern: '/fsg-*', origin: 'fsg-api' },
          { pathPattern: 'default', origin: 'site-s3' },
        ],
        viewerProtocolPolicy: 'redirect-to-https',
        note: 'DNS / custom domain cutover is operator-owned — not applied here.',
      },
      lambda: {
        functionName: OPTIMISM_HOSTING.lambdaName,
        runtime: 'nodejs20.x',
        handler: 'infra/lambda/handler.handler',
        role: OPTIMISM_HOSTING.runtimeRole,
      },
      apiGateway: {
        name: OPTIMISM_HOSTING.httpApiName,
        protocol: 'HTTP',
        routes: ['ANY /{proxy+}', 'ANY /'],
      },
      secretsManager: {
        name: OPTIMISM_HOSTING.secretsName,
        keys: [
          'STRIPE_SECRET_KEY',
          'STRIPE_WEBHOOK_SECRET',
          'FSG_ADMIN_TOKEN',
          'FSG_MAILER_URL',
          'FSG_MAILER_TOKEN',
          'FSG_MAILER_FROM_EMAIL',
          'SLYK_API_KEY',
          'FSG_SAAS_MANAGER_URL',
          'FSG_SETTING_MANAGER_URL',
          'FSG_SLYK_OWNER_PASSWORD',
        ],
        note: 'Lambda loads secrets at cold start via GetSecretValue; no IAM user access keys.',
      },
    },
    features: {
      slykRaise: 'Requires approval',
      revenueShare: 'Requires approval',
      rewardCoinsRedeemable: false,
      netlifyDeployPreviews: false,
      longLivedAccessKeys: false,
    },
    template: 'infra/aws/template.yaml',
  };
}
