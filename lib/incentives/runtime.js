/**
 * Resolve incentives helpers against the Optimism FSG runtime (memory or AWS store).
 * Child tenants load their own stored Slyk apikey and pay in their own reward asset.
 */
import { createSlykApiClient } from '../slyk-client.js';
import { MAIN_TENANT } from '../fsg/tenant.js';
import { projectRewardAsset } from './economy.js';
import { createIncentives } from './index.js';

export async function loadChildSlykCreds(fsg, project) {
  if (!fsg?.store || !project) return null;
  return fsg.store.getItem(MAIN_TENANT, 'child_slyk', String(project));
}

export async function optimismIncentives(fsg, {
  tenant = MAIN_TENANT,
  projectSlug,
  isLauncher = tenant === MAIN_TENANT,
} = {}) {
  const slug = projectSlug || (isLauncher
    ? (fsg.config?.slyk?.domainSlug || fsg.config?.project || 'optimism')
    : tenant);

  if (fsg?.incentives && tenant === MAIN_TENANT && isLauncher) return fsg.incentives;

  let apiKey = undefined;
  let slykTransfer;
  let getMasterWallet;
  let assetCodeFn;

  if (!isLauncher) {
    const creds = await loadChildSlykCreds(fsg, slug);
    apiKey = creds?.apiKey || null;
    if (!apiKey) {
      const err = new Error('Child Slyk credentials not found for reward transfers');
      err.status = 503;
      err.code = 'child_slyk_credentials_missing';
      throw err;
    }
    const api = createSlykApiClient({ apiKey });
    slykTransfer = (path, body) => api.transfer(path, body);
    getMasterWallet = () => api.getMasterWalletId();
    const asset = projectRewardAsset(slug, { isLauncher: false });
    assetCodeFn = () => creds.rewardAssetCode || asset.code;
  } else if (fsg.config?.slyk?.apiKey) {
    apiKey = fsg.config.slyk.apiKey;
    const api = createSlykApiClient({ apiKey });
    slykTransfer = (path, body) => api.transfer(path, body);
    getMasterWallet = () => api.getMasterWalletId();
  }

  return createIncentives({
    store: fsg.store,
    tenant,
    launcherTenant: MAIN_TENANT,
    isLauncher,
    projectSlug: slug,
    apiKey,
    slykTransfer,
    getMasterWallet,
    assetCodeFn,
  });
}
