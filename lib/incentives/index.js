export {
  HARD_CAP,
  TOP_N,
  SHARE_POOL_PCT,
  SHARE_POOL_PCT_DRAFT,
  FOUNDING_POOL_FRAC,
  DEFAULT_REFERRAL_EARN_PCT,
  REWARD_AMOUNTS,
  projectRewardAsset,
  earnCatalog,
  economyMeta,
  defaultTasks,
} from './economy.js';
export { createUpsideLedger } from './upside.js';
export { createRewardGranter, transferAndSettle } from './rewards.js';
export { ensureProjectIncentives } from './ensure.js';
export { ensureChildParticipant, isChildMember } from './child-user.js';
export { queuePendingReward, settlePendingRewardsForUser } from './pending-rewards.js';

import { MAIN_TENANT } from '../fsg/tenant.js';
import { createRewardGranter } from './rewards.js';
import { economyMeta, earnCatalog, projectRewardAsset } from './economy.js';
import { ensureProjectIncentives } from './ensure.js';

/**
 * Build the incentives surface for the Optimism launcher (or a child tenant).
 */
export function createIncentives({
  store,
  tenant = MAIN_TENANT,
  launcherTenant = MAIN_TENANT,
  isLauncher = tenant === MAIN_TENANT,
  projectSlug = 'optimism',
  slykTransfer,
  getMasterWallet,
  assetCodeFn,
  apiKey,
  findTransferByExternalReference,
  getTransaction,
} = {}) {
  const granter = createRewardGranter({
    store,
    tenant,
    launcherTenant: isLauncher ? null : launcherTenant,
    slykTransfer,
    getMasterWallet,
    assetCodeFn: assetCodeFn || (() => projectRewardAsset(projectSlug, { isLauncher }).code),
    apiKey,
    findTransferByExternalReference,
    getTransaction,
  });

  return {
    tenant,
    isLauncher,
    economy: () => economyMeta({ projectSlug, isLauncher }),
    howToEarn: () => earnCatalog({
      isLauncher,
      asset: projectRewardAsset(projectSlug, { isLauncher }),
    }),
    granter,
    upside: granter.upside,
    ensure: (opts = {}) =>
      ensureProjectIncentives({
        store,
        project: projectSlug,
        isLauncher,
        launcherTenant,
        dryRun: opts.dryRun,
        launcherUserId: opts.launcherUserId,
        slykApi: opts.slykApi,
      }),
  };
}
