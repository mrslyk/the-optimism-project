/**
 * Complete AWS HTTPS hosting plan for The Optimism Project.
 * Idempotent create-or-reuse names — never applied from this module (plan only).
 *
 * Stack: reuse existing data S3 + DynamoDB; create site S3 (public assets) + CloudFront +
 * Lambda (Next.js SSR, nodejs22.x) + HTTP API + Secrets Manager.
 * Runtime uses IAM role fsg-optimism-project-runtime; no long-lived access keys.
 * Slyk tenant: optimism.slyk.io (slug optimism). AWS project slug: optimism-project.
 */
import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './fsg/config.js';
import { resolveAwsResources } from './fsg/resources.js';

export const OPTIMISM_HOSTING = Object.freeze({
  project: 'optimism-project',
  launcher: 'optimism-project',
  slykDomain: 'optimism',
  slykOrigin: 'https://optimism.slyk.io',
  accountId: AWS_ACCOUNT_ID,
  region: AWS_DEFAULT_REGION,
  runtimeRole: 'fsg-optimism-project-runtime',
  dataBucket: `dfx-${AWS_ACCOUNT_ID}-optimism-project-store`,
  siteBucket: `dfx-${AWS_ACCOUNT_ID}-optimism-project-site`,
  table: `dfx-${AWS_ACCOUNT_ID}-optimism-project-registry`,
  secretsName: 'fsg/optimism-project/runtime',
  lambdaName: 'optimism-project-app',
  httpApiName: 'optimism-project-http',
  cloudFrontComment: 'The Optimism Project HTTPS (SSR Lambda + public assets)',
  noNetlifyDeployPreviews: true,
  noLongLivedAccessKeys: true,
  reuseExistingDataPlane: true,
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
      runtimeRole: aws.runtimeRole || OPTIMISM_HOSTING.runtimeRole,
      reused: {
        ...aws.reused,
        dataBucket: true,
        table: true,
        runtimeRole: true,
      },
      note: 'Data bucket + registry + runtime role already exist from FSG provisioning — reference only; do not create.',
    },
    https: {
      cloudFront: {
        comment: OPTIMISM_HOSTING.cloudFrontComment,
        origins: [
          { id: 'app-lambda', type: 'http-api', note: 'API Gateway HTTP API → Next.js SSR Lambda (nodejs22.x)' },
          { id: 'site-s3', type: 's3-oac', bucket: siteBucket, note: 'Public assets only (_next/static, public/)' },
        ],
        behaviors: [
          { pathPattern: '/_next/static/*', origin: 'site-s3' },
          { pathPattern: '/favicon.ico', origin: 'site-s3' },
          { pathPattern: '/robots.txt', origin: 'app-lambda' },
          { pathPattern: 'default', origin: 'app-lambda', note: 'All pages + /api/* SSR on Lambda' },
        ],
        viewerProtocolPolicy: 'redirect-to-https',
        customErrorResponses: 'none',
        note: 'No global custom error responses that rewrite API errors to 200. DNS cutover is operator-owned.',
      },
      lambda: {
        functionName: OPTIMISM_HOSTING.lambdaName,
        runtime: 'nodejs22.x',
        handler: 'run.sh',
        role: OPTIMISM_HOSTING.runtimeRole,
        adapter: 'AWS Lambda Web Adapter',
        app: 'Next.js standalone SSR (full site + API routes)',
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
          'STRIPE_CONNECT_WEBHOOK_SECRET',
          'FSG_ADMIN_TOKEN',
          'FSG_MAILER_URL',
          'FSG_MAILER_TOKEN',
          'FSG_MAILER_FROM_EMAIL',
          'SLYK_API_KEY',
          'OPTIMISM_SESSION_SECRET',
          'FSG_SAAS_MANAGER_URL',
          'FSG_SETTING_MANAGER_URL',
          'FSG_SLYK_OWNER_PASSWORD',
          'FSG_PLATFORM_FEE_BPS',
          'FSG_STRIPE_PROJECT_ACCOUNT',
        ],
        note: 'Lambda loads secrets at cold start via GetSecretValue; no IAM user access keys.',
      },
      dynamodb: {
        table: aws.table,
        keySchema: 'pk/sk',
        gsi1: 'additive create-or-skip via deploy script',
      },
    },
    features: {
      slykRaise: 'Requires approval',
      revenueShare: 'Requires approval',
      rewardCoinsRedeemable: false,
      netlifyDeployPreviews: false,
      longLivedAccessKeys: false,
      tasks: true,
      rewards: true,
      referralRewards: true,
      upsideTracking: true,
    },
    fees: {
      slykPayPlatformFeeBps: 300,
      slykRaiseFeeBps: 500,
      note: 'SlykPay marketplace fee is 3%. SlykRaise remains 5% of a raise (Requires approval).',
    },
    template: 'infra/aws/template.yaml',
    deployScript: 'scripts/deploy-aws.mjs',
  };
}
