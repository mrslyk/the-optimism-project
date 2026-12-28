import { assertLiveStripeKey, assertProductionReady, loadConfig, requireProject } from './config.js';
import { createEmail } from './email.js';
import { FEATURES } from './features.js';
import { createHandlers, routeLambda } from './handlers.js';
import { createPayments, createStripeClient } from './payments.js';
import { createProvision } from './provision.js';
import { createSlyk } from './slyk.js';
import { getStore } from './store.js';
import { createWithdrawals } from './withdrawals.js';

export {
  FsgConfigError,
  loadConfig,
  assertProductionReady,
  SLYKPAY_PLATFORM_ACCOUNT,
  WATTS_ENTERPRISES_ACCOUNT,
  SLYK_OWNER_EMAIL,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  SLYK_RAISE_FEE_BPS,
  SHARED_SLYK_STRIPE_WEBHOOKS,
} from './config.js';
export { ConditionFailed, createMemoryStore } from './store.js';
export { KINDS } from './payments.js';
export { MAIN_TENANT, assertTenant, objectKey } from './tenant.js';
export { FEATURES, FeatureDisabledError, assertFeatureEnabled, assertCashCurrency } from './features.js';
export { createHandlers, routeLambda } from './handlers.js';
export { createProvision } from './provision.js';
export { createSlyk } from './slyk.js';
export {
  KNOWN_AWS_RESOURCES,
  SHELL_PROVISION_PROJECTS,
  resolveAwsResources,
  discoverExistingResources,
} from './resources.js';
// Lazy re-export so vinext/Cloudflare SSR does not evaluate @aws-sdk at module load.
export async function provisionAwsResources(...args) {
  const mod = await import('./aws-provision.js');
  return mod.provisionAwsResources(...args);
}
export { MAILER_NOTIFY_TEMPLATES } from './email.js';

export async function createFsg({
  env = process.env,
  store,
  stripe,
  fetchImpl,
  sesClient,
  hooks,
  slykClient,
  awsClients,
} = {}) {
  const config = loadConfig(env);
  requireProject(config);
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
    slykClient: slyk,
    stripe: st,
    store: s,
    awsClients,
  });
  const { createIncentives } = await import('../incentives/index.js');
  const { createSlykApiClient } = await import('../slyk-client.js');
  const launcherApi = config.slyk.apiKey
    ? createSlykApiClient({ apiKey: config.slyk.apiKey })
    : null;
  const incentives = createIncentives({
    store: s,
    projectSlug: config.slyk.domainSlug || config.project,
    isLauncher: true,
    apiKey: config.slyk.apiKey || undefined,
    slykTransfer: launcherApi ? (path, body) => launcherApi.transfer(path, body) : undefined,
    getMasterWallet: launcherApi ? () => launcherApi.getMasterWalletId() : undefined,
  });
  const fsg = {
    config,
    store: s,
    payments,
    withdrawals,
    email,
    slyk,
    provision,
    incentives,
    features: FEATURES,
  };
  fsg.handlers = createHandlers(fsg);
  fsg.routeLambda = (event) => routeLambda(fsg.handlers, event);
  return fsg;
}
