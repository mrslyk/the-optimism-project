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

export const SLYKPAY_PLATFORM_ACCOUNT = 'acct_1FUya9IaVtodKh2s';
export const WATTS_ENTERPRISES_ACCOUNT = 'acct_1FuOlgBZsveZfWUU';
export const SLYK_OWNER_EMAIL = 'tim@slyk.io';
export const AWS_ACCOUNT_ID = '543135316866';
export const AWS_DEFAULT_REGION = 'us-west-2';

// Tim-approved SlykPay marketplace platform fee for Optimism + every child it creates.
// Unset env and provision packs both default to 3% (300 bps). SlykRaise's 5% of a raise
// is a separate product fee (see SLYK_RAISE_FEE_BPS) and is not this marketplace cut.
export const PLATFORM_FEE_BPS_WHEN_UNSET = 300;
export const PLATFORM_FEE_BPS_IN_PROVISION_PACKS = 300;
/** SlykRaise take of a raise — separate from SlykPay marketplace platform fee. Requires approval. */
export const SLYK_RAISE_FEE_BPS = 500;

// Shared Slyk Stripe webhook URLs — ensure only; never delete or recreate.
export const SHARED_SLYK_STRIPE_WEBHOOKS = Object.freeze([
  'https://api.slyk.io/callbacks/stripe/payment/confirm',
  'https://api.slyk.io/callbacks/stripe/payment/fail',
]);

// Netlify and Vercel reserve AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY for their own runtime,
// so credentials are read from FSG_* names, then legacy per-project names (FAM_AWS_*, VIVAL_AWS_*).
// FSG_ENV_PREFIX overrides the legacy prefix when it doesn't match the project slug (agent-upside uses AI_*).
export function loadConfig(env = process.env) {
  const project = first(env, ['FSG_PROJECT']);
  const legacy = (first(env, ['FSG_ENV_PREFIX']) || (project ? project.split('-')[0] : '')).toUpperCase();
  const pick = (suffix, extra = []) =>
    first(env, [`FSG_${suffix}`, ...(legacy ? [`${legacy}_${suffix}`] : []), ...extra]);

  const stripeProvider = (first(env, ['FSG_STRIPE_PROVIDER']) || 'slykpay').toLowerCase();
  const standalone = stripeProvider === 'watts' || stripeProvider === 'standalone';
  const secretKey = first(env, ['STRIPE_SECRET_KEY']);
  const production = env.NODE_ENV === 'production' || env.CONTEXT === 'production' ||
    env.VERCEL_ENV === 'production' || Boolean(env.AWS_LAMBDA_FUNCTION_NAME) ||
    env.FSG_HOSTING === 'aws-production';

  const feeRaw = first(env, ['FSG_PLATFORM_FEE_BPS', 'STRIPE_SLYKPAY_PLATFORM_FEE_BPS']);
  const platformFeeBps = feeRaw === '' ? PLATFORM_FEE_BPS_WHEN_UNSET : Number(feeRaw);

  const useInstanceRole =
    first(env, ['FSG_AWS_USE_INSTANCE_ROLE']) === '1'
    || Boolean(env.AWS_LAMBDA_FUNCTION_NAME)
    || Boolean(env.AWS_EXECUTION_ENV);

  return {
    project,
    launcher: first(env, ['FSG_LAUNCHER']) || project,
    production,
    storeMode: first(env, ['FSG_STORE']) || 'aws',
    hosting: first(env, ['FSG_HOSTING']) || 'aws',
    // Provisioning defaults to dry-run so launchers never create live resources by accident.
    // Set FSG_PROVISION_DRY_RUN=0 (or FSG_STRIPE_DRY_RUN=0) for real create/reuse.
    dryRun: first(env, ['FSG_PROVISION_DRY_RUN', 'FSG_STRIPE_DRY_RUN']) !== '0',
    aws: {
      accountId: first(env, ['FSG_AWS_ACCOUNT_ID']) || AWS_ACCOUNT_ID,
      region: pick('AWS_REGION') || first(env, ['AWS_SES_REGION']) || AWS_DEFAULT_REGION,
      accessKeyId: pick('AWS_ACCESS_KEY_ID'),
      secretAccessKey: pick('AWS_SECRET_ACCESS_KEY'),
      bucket: pick('S3_BUCKET', ['AWS_S3_BUCKET']),
      table: pick('DDB_TABLE', ['AWS_DYNAMODB_TABLE']),
      // Optimism / Lambda: use the execution role + Secrets Manager (no long-lived IAM user keys).
      useInstanceRole,
      secretsArn: first(env, ['FSG_SECRETS_ARN', 'FSG_SECRETS_MANAGER_ARN']),
      siteBucket: first(env, ['FSG_SITE_BUCKET']),
      cloudFrontDistributionId: first(env, ['FSG_CLOUDFRONT_DISTRIBUTION_ID']),
    },
    stripe: {
      secretKey,
      webhookSecret: first(env, ['STRIPE_WEBHOOK_SECRET']),
      // Connect endpoint signing secret (account.updated and other connected-account events).
      connectWebhookSecret: first(env, ['STRIPE_CONNECT_WEBHOOK_SECRET']),
      platformFeeBps: Number.isFinite(platformFeeBps) ? platformFeeBps : PLATFORM_FEE_BPS_WHEN_UNSET,
      maxCheckoutCents: Number(first(env, ['FSG_MAX_CHECKOUT_CENTS']) || 1_000_000),
      // SlykPay (Fintech Server Global Inc.) is the Connect marketplace platform for FSG projects.
      platformAccountId: first(env, ['FSG_STRIPE_PLATFORM_ACCOUNT']) || SLYKPAY_PLATFORM_ACCOUNT,
      // Pre-bound project Express account (or Watts for vival-marin). Empty = provision via ensureProjectAccount.
      projectAccountId: first(env, [
        'FSG_STRIPE_PROJECT_ACCOUNT',
        ...(stripeProvider === 'watts' ? ['FSG_STRIPE_ACCOUNT_ID'] : []),
      ]) || (stripeProvider === 'watts' ? WATTS_ENTERPRISES_ACCOUNT : ''),
      provider: stripeProvider,
      // marketplace: charge on FSG, then transfer remainder to project Express (Tim-approved).
      // standalone: charge on the project's own Stripe account (Vival Marin / Watts).
      chargeMode: standalone ? 'standalone' : 'marketplace',
      // Accounts v2 is not enabled on live SlykPay; kit uses Accounts v1 Express until Tim enables platform setup.
      accountsApi: first(env, ['FSG_STRIPE_ACCOUNTS_API']) || 'v1',
      liveModeRequired: production,
      sharedWebhookUrls: SHARED_SLYK_STRIPE_WEBHOOKS,
    },
    mailer: {
      // Prefer the Slyk email path: fsg-mailer HTTP service (/api/notify), then direct Amazon SES.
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
      // Cluster-internal fs-saas-manager + fs-setting-manager (ops-host / kubectl port-forward).
      // Not public api.slyk.io — domain CRUD lives only on saas-manager.
      saasManagerUrl: first(env, ['FSG_SAAS_MANAGER_URL', 'SLYK_SAAS_MANAGER_URL']),
      settingManagerUrl: first(env, ['FSG_SETTING_MANAGER_URL', 'SLYK_SETTING_MANAGER_URL']),
      ownerEmail: first(env, ['FSG_SLYK_OWNER_EMAIL']) || SLYK_OWNER_EMAIL,
      ownerName: first(env, ['FSG_SLYK_OWNER_NAME']) || 'Tim Parsa',
      ownerPassword: first(env, ['FSG_SLYK_OWNER_PASSWORD']),
      domainSlug: first(env, ['FSG_SLYK_DOMAIN_SLUG']) || project,
      templateSlug: first(env, ['FSG_SLYK_TEMPLATE_SLUG']),
    },
    adminToken: first(env, ['FSG_ADMIN_TOKEN']),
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
 * Pass `{ store }` when createFsg receives an injected store so memory mode is detected even if
 * FSG_STORE was not set on the env object.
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
    if (!config.aws.useInstanceRole) {
      if (!config.aws.accessKeyId) missing.push('FSG_AWS_ACCESS_KEY_ID');
      if (!config.aws.secretAccessKey) missing.push('FSG_AWS_SECRET_ACCESS_KEY');
    }
    if (!config.aws.bucket) missing.push('FSG_S3_BUCKET');
    if (!config.aws.table) missing.push('FSG_DDB_TABLE');
  }
  if (missing.length) {
    throw new FsgConfigError(`Production live configuration missing: ${missing.join(', ')}`);
  }
  assertLiveStripeKey(config);
}
