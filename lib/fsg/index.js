import { assertLiveStripeKey, assertProductionReady, loadConfig, requireProject } from './config.js';
import { createEmail } from './email.js';
import { FEATURES } from './features.js';
import { createHandlers, routeLambda } from './handlers.js';
import { createPayments, createStripeClient } from './payments.js';
import { createProvision } from './provision.js';
import { createSecrets } from './secrets.js';
import { createSlyk } from './slyk.js';
import { getStore } from './store.js';
import { createWithdrawals } from './withdrawals.js';
import { createLaunchQueue } from './launch-queue.js';
import { createAwsJobsStore } from './provision-jobs.js';
import { createIncentives } from './incentives.js';

export {
  FsgConfigError,
  loadConfig,
  assertProductionReady,
  SLYKPAY_PLATFORM_ACCOUNT,
  WATTS_ENTERPRISES_ACCOUNT,
  SLYK_OWNER_EMAIL,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  STIPEND_SETUP_FEE_CENTS,
  SLYK_RAISE_FEE_BPS,
  SHARED_SLYK_STRIPE_WEBHOOKS,
  slykSecretId,
  runtimeSecretId,
} from './config.js';
export { ConditionFailed, createMemoryStore } from './store.js';
export { KINDS, isConnectPendingError } from './payments.js';
export { MAIN_TENANT, assertTenant, objectKey } from './tenant.js';
export { FEATURES, FeatureDisabledError, assertFeatureEnabled, assertCashCurrency } from './features.js';
export { createHandlers, routeLambda } from './handlers.js';
export { createProvision } from './provision.js';
export { createSlyk } from './slyk.js';
export {
  createSecrets,
  RUNTIME_SECRET_KEYS,
  allowedRuntimeSecretId,
  slykCredentialStore,
  loadPlatformStripeSecret,
  loadPlatformMailerSecret,
  verifyLivePlatformStripeKey,
  applyPlatformSecretsToConfig,
  seedRuntimePlatformSecrets,
} from './secrets.js';
export {
  PLATFORM_STRIPE_SECRET_ID,
  PLATFORM_MAILER_SECRET_ID,
} from './constants.js';
export { provisionAwsResources, inlineAccessPolicy } from './aws-provision.js';
export { deployAwsHosting, distributionLayout, lambdaEnv } from './aws-hosting.js';
export { buildProjectConfig } from './project-config.js';
export {
  createLaunchQueue,
  ensureProvisionQueue,
  launcherPolicy,
  workerPolicy,
  validateChildRequest,
} from './launch-queue.js';
export { createOpsWorker } from './ops-worker.js';
export {
  createMemoryJobsStore,
  createAwsJobsStore,
  mergeLauncherRegistration,
} from './provision-jobs.js';
export {
  deployOpsHost,
  ensureProvisionJobsTable,
  ensureOpsHostWorkerPolicy,
  OPS_HOST_ROLE_NAME,
  OPS_HOST_WORKER_POLICY_NAME,
} from './ops-deploy.js';
export {
  withSlykPortForwards,
  slykServices,
  resolveKubectl,
  DEFAULT_KUBECONFIG,
  DEFAULT_KUBECTL,
} from './port-forward.js';
export {
  FSG_PROJECTS,
  KNOWN_AWS_RESOURCES,
  SHELL_PROVISION_PROJECTS,
  findProject,
  projectIdentity,
  resolveAwsResources,
  discoverExistingResources,
} from './resources.js';
export { MAILER_NOTIFY_TEMPLATES } from './email.js';
export {
  allowedCallback,
  defaultChildCompleteUrl,
  enqueueSlykProvisionJob,
  processSlykProvisionMessage,
  postCompletionCallback,
  isTransientCallbackFailure,
  CALLBACK_MAX_ATTEMPTS,
  CALLBACK_RETRY_DELAYS_MS,
  SLYK_PROVISION_QUEUE_ENV,
} from './provision-queue.js';
export { runWorkerCli, parseRegisterArgs } from './worker-cli.js';
export { PROVISION_QUEUE_NAME, PROVISION_QUEUE_URL, PROVISION_QUEUE_REGION, PROVISION_JOBS_TABLE } from './constants.js';
export {
  createIncentives,
  DEFAULT_INCENTIVE_ACTIONS,
} from './incentives.js';
export { createSlykPublicApi, rewardAssetFor } from './slyk.js';
export {
  hashRollupToken,
  normalizeRollupUrl,
  normalizePublicUrl,
  resolveLauncherPublicUrl,
  issueChildRollupCredential,
  verifyChildRollupCredential,
  seedChildRollupCredentials,
} from './rollup-auth.js';

/** Map fsg/<project>/runtime values onto config (env wins when already set). */
function applyRuntimeSecrets(config, values = {}) {
  config.stripe.secretKey ||= values.STRIPE_SECRET_KEY || '';
  config.stripe.webhookSecret ||= values.STRIPE_WEBHOOK_SECRET || '';
  config.stripe.connectWebhookSecret ||= values.STRIPE_CONNECT_WEBHOOK_SECRET || '';
  config.adminToken ||= values.FSG_ADMIN_TOKEN || '';
  config.mailer.url ||= values.FSG_MAILER_URL || '';
  config.mailer.token ||= values.FSG_MAILER_TOKEN || '';
  config.slyk.apiKey ||= values.SLYK_API_KEY || '';
  config.slyk.rewardOriginWalletId ||= values.FSG_SLYK_REWARD_ORIGIN_WALLET_ID || '';
  // Prefer the funded coin over a name-derived default (cmv≠cmvcoin, learn→l2e, …).
  if (values.FSG_SLYK_REWARD_ASSET_CODE) {
    config.slyk.rewardAssetCode = values.FSG_SLYK_REWARD_ASSET_CODE;
  }
  config.slyk.walletServiceUrl ||= values.FSG_WALLET_SERVICE_URL || '';
  config.slyk.dashboardApiUrl ||= values.FSG_DASHBOARD_API_URL || '';
  config.upsideRollupToken ||= values.FSG_UPSIDE_ROLLUP_TOKEN || '';
  // Bare launcher base URLs from Secrets Manager must get /fsg-upside-rollup appended.
  if (!config.launcherRollupUrl) {
    const raw = String(values.FSG_LAUNCHER_ROLLUP_URL || values.FSG_LAUNCHER_URL || '').trim().replace(/\/$/, '');
    if (raw) {
      config.launcherRollupUrl = /fsg-upside-rollup$/i.test(raw) ? raw : `${raw}/fsg-upside-rollup`;
    }
  }
  config.publicUrl ||= String(values.FSG_PUBLIC_URL || '').replace(/\/$/, '');
}

export async function createFsg({
  env = process.env,
  store,
  stripe,
  fetchImpl,
  sesClient,
  hooks,
  slykClient,
  awsClients,
  secretsClient,
  hostingClients,
  jobsStore,
  sqsClient,
  storeFactory,
  loadSecrets = true,
} = {}) {
  const config = loadConfig(env);
  requireProject(config);
  const secrets = createSecrets({ config, secretsClient });
  const useSecrets = loadSecrets && Boolean(secretsClient || config.onLambda || env.FSG_LOAD_RUNTIME_SECRETS === '1');

  // Volatile storage is rejected before any Secrets Manager round trip.
  if (config.production && (config.storeMode === 'memory' || store?.mode === 'memory')) {
    assertLiveStripeKey(config);
    assertProductionReady(config, { store });
  }
  // Secrets Manager values must be in place before production validation so a Lambda
  // configured only with secret ids still passes assertProductionReady.
  if (useSecrets) {
    const runtime = await secrets.loadRuntimeSecrets({ project: config.project }).catch(() => ({ values: {} }));
    applyRuntimeSecrets(config, runtime.values);
    if (!config.slyk.apiKey) {
      const loaded = await secrets.loadSlykCredentials({ project: config.project }).catch(() => null);
      if (loaded?.ok && loaded.apiKey) config.slyk.apiKey = loaded.apiKey;
    }
  }
  assertLiveStripeKey(config);
  assertProductionReady(config, { store });

  const s = store || (await getStore(config));
  const st = stripe === undefined ? (config.stripe.secretKey ? await createStripeClient(config) : null) : stripe;
  const payments = createPayments({ config, store: s, stripe: st });
  const withdrawals = createWithdrawals({ config, store: s, stripe: st, hooks });
  const email = createEmail({ config, fetchImpl, sesClient });
  const slyk = slykClient || createSlyk({ config, fetchImpl });
  const provision = createProvision({
    config,
    payments,
    fetchImpl,
    slykClient,
    stripe: st,
    awsClients,
    secretsClient,
    hostingClients,
    storeFactory,
  });
  const wantsQueue = config.queue.explicit || config.onLambda;
  const jobs = jobsStore || (wantsQueue ? await createAwsJobsStore({ table: config.queue.jobsTable, region: config.queue.region }) : null);
  const launchQueue = jobs ? createLaunchQueue({ config, jobs, sqsClient }) : null;
  const incentives = createIncentives({ config, store: s, slyk, fetchImpl });

  const fsg = {
    config,
    store: s,
    payments,
    withdrawals,
    email,
    slyk,
    secrets,
    provision,
    launchQueue,
    incentives,
    features: FEATURES,
    /** Re-read webhook secrets registered after this instance started. */
    async refreshRuntimeSecrets() {
      if (!useSecrets) return false;
      const runtime = await secrets.loadRuntimeSecrets({ project: config.project }).catch(() => ({ values: {} }));
      const before = `${config.stripe.webhookSecret}|${config.stripe.connectWebhookSecret}`;
      config.stripe.webhookSecret = runtime.values?.STRIPE_WEBHOOK_SECRET || config.stripe.webhookSecret;
      config.stripe.connectWebhookSecret = runtime.values?.STRIPE_CONNECT_WEBHOOK_SECRET || config.stripe.connectWebhookSecret;
      return before !== `${config.stripe.webhookSecret}|${config.stripe.connectWebhookSecret}`;
    },
  };
  fsg.handlers = createHandlers(fsg);
  fsg.routeLambda = (event) => routeLambda(fsg.handlers, event);
  return fsg;
}
