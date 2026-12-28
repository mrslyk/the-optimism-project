export class FsgConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FsgConfigError';
    this.status = 503;
  }
}

function first(env, names) {
  for (const n of names) {
    const v = env[n];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

import {
  SLYKPAY_PLATFORM_ACCOUNT,
  WATTS_ENTERPRISES_ACCOUNT,
  SLYK_OWNER_EMAIL,
  AWS_ACCOUNT_ID,
  AWS_DEFAULT_REGION,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  SHARED_SLYK_STRIPE_WEBHOOKS,
  PROVISION_JOBS_TABLE,
  PROVISION_QUEUE_REGION,
  PROVISION_QUEUE_URL,
  PLATFORM_STRIPE_SECRET_ID,
  PLATFORM_MAILER_SECRET_ID,
} from './constants.js';
import { projectIdentity } from './resources.js';

export * from './constants.js';
// Re-listed so importers that only pull named bindings see platform secret ids.
export {
  PLATFORM_STRIPE_SECRET_ID,
  PLATFORM_MAILER_SECRET_ID,
};

/** Secrets Manager name for a project's Slyk credentials. */
export function slykSecretId(project) {
  return `fsg/${projectIdentity(project).awsSlug}/slyk`;
}

/** Secrets Manager name for a project's Stripe / webhook / admin / mailer secrets. */
export function runtimeSecretId(project) {
  return `fsg/${projectIdentity(project).awsSlug}/runtime`;
}

// Netlify and Vercel reserve AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY for their own runtime,
// so credentials are read from FSG_* names, then legacy per-project names (FAM_AWS_*, VIVAL_AWS_*).
// FSG_ENV_PREFIX overrides the legacy prefix when it doesn't match the project slug (agent-upside uses AI_*).
export function loadConfig(env = process.env) {
  const project = first(env, ['FSG_PROJECT']);
  const identity = project ? projectIdentity(project) : null;
  const awsSlug = identity?.awsSlug || '';
  const legacy = (first(env, ['FSG_ENV_PREFIX']) || (project ? project.split('-')[0] : '')).toUpperCase();
  const pick = (suffix, extra = []) =>
    first(env, [`FSG_${suffix}`, ...(legacy ? [`${legacy}_${suffix}`] : []), ...extra]);

  const stripeProvider = (first(env, ['FSG_STRIPE_PROVIDER']) || 'slykpay').toLowerCase();
  const standalone = stripeProvider === 'watts' || stripeProvider === 'standalone';
  const secretKey = first(env, ['STRIPE_SECRET_KEY']);
  const onLambda = Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
  const production = env.NODE_ENV === 'production' || env.CONTEXT === 'production' ||
    env.VERCEL_ENV === 'production' || onLambda ||
    env.FSG_HOSTING === 'aws-production';

  const feeRaw = first(env, ['FSG_PLATFORM_FEE_BPS', 'STRIPE_SLYKPAY_PLATFORM_FEE_BPS']);
  const platformFeeBps = feeRaw === '' ? PLATFORM_FEE_BPS_WHEN_UNSET : Number(feeRaw);

  // Provisioning and payment dry-runs are independent.
  // FSG_PROVISION_DRY_RUN controls AWS/Slyk/Stripe-account/webhook create-or-reuse.
  // FSG_STRIPE_DRY_RUN controls Express account create only — never blocks live checkout.
  const provisionDryRun = first(env, ['FSG_PROVISION_DRY_RUN']) !== '0';
  const stripeDryRun = first(env, ['FSG_STRIPE_DRY_RUN']) !== '0';

  return {
    project,
    identity,
    launcher: first(env, ['FSG_LAUNCHER']) || project,
    runtimeSecretId: first(env, ['FSG_RUNTIME_SECRET_ID']) || (project ? runtimeSecretId(project) : ''),
    production,
    onLambda,
    storeMode: first(env, ['FSG_STORE']) || 'aws',
    hosting: first(env, ['FSG_HOSTING']) || 'aws',
    provisionDryRun,
    stripeDryRun,
    // Backward-compatible alias: prefer provisionDryRun for provision APIs.
    dryRun: provisionDryRun,
    aws: {
      accountId: first(env, ['FSG_AWS_ACCOUNT_ID']) || AWS_ACCOUNT_ID,
      region: pick('AWS_REGION') || first(env, ['AWS_SES_REGION']) || AWS_DEFAULT_REGION,
      // Optional: the AWS SDK default credential chain (Lambda role, ops-host instance role,
      // SSO profile) is used whenever these are unset.
      accessKeyId: pick('AWS_ACCESS_KEY_ID'),
      secretAccessKey: pick('AWS_SECRET_ACCESS_KEY'),
      bucket: pick('S3_BUCKET', ['AWS_S3_BUCKET']),
      table: pick('DDB_TABLE', ['AWS_DYNAMODB_TABLE']),
      lambdaName: first(env, ['FSG_LAMBDA_NAME']) || (awsSlug ? `fsg-${awsSlug}` : ''),
      apiName: first(env, ['FSG_API_NAME']) || (awsSlug ? `fsg-${awsSlug}-http` : ''),
      cloudFrontComment: first(env, ['FSG_CLOUDFRONT_COMMENT']) || (awsSlug ? `fsg-${awsSlug}` : ''),
    },
    stripe: {
      secretKey,
      webhookSecret: first(env, ['STRIPE_WEBHOOK_SECRET']),
      connectWebhookSecret: first(env, ['STRIPE_CONNECT_WEBHOOK_SECRET']),
      platformFeeBps: Number.isFinite(platformFeeBps) ? platformFeeBps : PLATFORM_FEE_BPS_WHEN_UNSET,
      maxCheckoutCents: Number(first(env, ['FSG_MAX_CHECKOUT_CENTS']) || 1_000_000),
      platformAccountId: first(env, ['FSG_STRIPE_PLATFORM_ACCOUNT']) || SLYKPAY_PLATFORM_ACCOUNT,
      projectAccountId: first(env, [
        'FSG_STRIPE_PROJECT_ACCOUNT',
        ...(stripeProvider === 'watts' ? ['FSG_STRIPE_ACCOUNT_ID'] : []),
      ]) || (stripeProvider === 'watts' ? WATTS_ENTERPRISES_ACCOUNT : ''),
      provider: stripeProvider,
      chargeMode: standalone ? 'standalone' : 'marketplace',
      accountsApi: first(env, ['FSG_STRIPE_ACCOUNTS_API']) || 'v1',
      liveModeRequired: production,
      sharedWebhookUrls: SHARED_SLYK_STRIPE_WEBHOOKS,
      dryRun: stripeDryRun,
    },
    mailer: {
      url: first(env, ['FSG_MAILER_URL', 'SLYK_MAILER_URL']),
      token: first(env, ['FSG_MAILER_TOKEN', 'MAILER_TOKEN']),
      fromEmail: first(env, ['FSG_MAILER_FROM_EMAIL', 'EMAIL_FROM_ADDRESS']),
      fromName: first(env, ['FSG_MAILER_FROM_NAME', 'EMAIL_FROM_NAME']) || project,
      ses: {
        region: first(env, ['FSG_SES_REGION', 'AWS_SES_REGION', 'FSG_AWS_REGION']) || pick('AWS_REGION') || AWS_DEFAULT_REGION,
        accessKeyId: first(env, ['FSG_SES_ACCESS_KEY_ID', 'AWS_SES_ACCESS_KEY_ID']) || pick('AWS_ACCESS_KEY_ID'),
        secretAccessKey: first(env, ['FSG_SES_SECRET_ACCESS_KEY', 'AWS_SES_SECRET_ACCESS_KEY']) || pick('AWS_SECRET_ACCESS_KEY'),
      },
    },
    slyk: {
      apiKey: first(env, ['SLYK_API_KEY', 'FSG_SLYK_API_KEY']),
      baseUrl: first(env, ['SLYK_API_URL', 'FSG_SLYK_API_URL']) || 'https://api.slyk.io',
      // Cluster-internal only (ops-host kubectl port-forward). Not reachable from project Lambdas.
      saasManagerUrl: first(env, ['FSG_SAAS_MANAGER_URL', 'SLYK_SAAS_MANAGER_URL']),
      settingManagerUrl: first(env, ['FSG_SETTING_MANAGER_URL', 'SLYK_SETTING_MANAGER_URL']),
      eventManagerUrl: first(env, ['FSG_EVENT_MANAGER_URL', 'SLYK_EVENT_MANAGER_URL']),
      assetManagerUrl: first(env, ['FSG_ASSET_MANAGER_URL', 'SLYK_ASSET_MANAGER_URL']),
      storeManagerUrl: first(env, ['FSG_STORE_MANAGER_URL', 'SLYK_STORE_MANAGER_URL']),
      ownerEmail: first(env, ['FSG_SLYK_OWNER_EMAIL']) || SLYK_OWNER_EMAIL,
      ownerName: first(env, ['FSG_SLYK_OWNER_NAME']) || 'Tim Parsa',
      ownerPassword: first(env, ['FSG_SLYK_OWNER_PASSWORD']),
      domainSlug: first(env, ['FSG_SLYK_DOMAIN_SLUG']) || identity?.tenant || '',
      templateSlug: first(env, ['FSG_SLYK_TEMPLATE_SLUG']),
      secretId: first(env, ['FSG_SLYK_SECRET_ID']) || (project ? slykSecretId(project) : ''),
      rewardAssetCode: first(env, ['FSG_SLYK_REWARD_ASSET_CODE']),
      rewardAssetName: first(env, ['FSG_SLYK_REWARD_ASSET_NAME']),
      rewardOriginWalletId: first(env, ['FSG_SLYK_REWARD_ORIGIN_WALLET_ID']),
      rewardFundAmount: first(env, ['FSG_SLYK_REWARD_FUND_AMOUNT']) || '1000000',
      walletServiceUrl: first(env, ['FSG_WALLET_SERVICE_URL', 'SLYK_WALLET_SERVICE_URL']),
      dashboardApiUrl: first(env, ['FSG_DASHBOARD_API_URL', 'SLYK_DASHBOARD_API_URL']),
      shareTaskAmount: first(env, ['FSG_SLYK_SHARE_TASK_AMOUNT']) || '10',
      openExistingSignup: first(env, ['FSG_SLYK_OPEN_EXISTING_SIGNUP']) === '1',
    },
    queue: {
      url: first(env, ['FSG_PROVISION_QUEUE_URL', 'FSG_SLYK_PROVISION_QUEUE_URL']) || PROVISION_QUEUE_URL,
      explicit: Boolean(first(env, ['FSG_PROVISION_QUEUE_URL', 'FSG_SLYK_PROVISION_QUEUE_URL'])),
      region: first(env, ['FSG_PROVISION_QUEUE_REGION']) || PROVISION_QUEUE_REGION,
      jobsTable: first(env, ['FSG_PROVISION_JOBS_TABLE']) || PROVISION_JOBS_TABLE,
    },
    adminToken: first(env, ['FSG_ADMIN_TOKEN']),
    publicUrl: first(env, ['FSG_PUBLIC_URL']).replace(/\/$/, ''),
    /** Child → launcher upside rollup (authenticated POST to /fsg-upside-rollup). */
    launcherRollupUrl: (() => {
      const raw = first(env, ['FSG_LAUNCHER_ROLLUP_URL', 'FSG_LAUNCHER_URL']).replace(/\/$/, '');
      if (!raw) return '';
      return /fsg-upside-rollup\/?$/.test(raw) ? raw : `${raw}/fsg-upside-rollup`;
    })(),
    upsideRollupToken: first(env, ['FSG_UPSIDE_ROLLUP_TOKEN']),
  };
}

export function requireProject(config) {
  if (!config.project) throw new FsgConfigError('FSG_PROJECT is not set');
  return config.project;
}

export function assertLiveStripeKey(config) {
  if (!config.stripe.liveModeRequired) return;
  const key = config.stripe.secretKey;
  if (!key) return;
  if (key.startsWith('sk_test') || key.startsWith('rk_test')) {
    throw new FsgConfigError('Production requires live Stripe keys (sk_live_...); sandbox/mock payments are not allowed');
  }
}

/**
 * Production must fail closed — never fall back to memory, test keys, or missing webhook secrets.
 * Long-lived AWS access keys are never required: the SDK default credential chain applies.
 */
export function assertProductionReady(config, { store } = {}) {
  if (!config.production) return;
  if (config.storeMode === 'memory' || store?.mode === 'memory') {
    throw new FsgConfigError('Memory storage is not allowed in a production runtime');
  }
  const missing = [];
  if (!config.stripe.secretKey) missing.push('STRIPE_SECRET_KEY');
  if (!config.stripe.webhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');
  if (!store) {
    if (!config.aws.bucket) missing.push('FSG_S3_BUCKET');
    if (!config.aws.table) missing.push('FSG_DDB_TABLE');
  }
  if (missing.length) {
    throw new FsgConfigError(`Production live configuration missing: ${missing.join(', ')}`);
  }
  assertLiveStripeKey(config);
}
