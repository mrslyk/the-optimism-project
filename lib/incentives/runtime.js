/**
 * Resolve incentives helpers against the Optimism FSG runtime (memory or AWS store).
 */
import { MAIN_TENANT } from '../fsg/tenant.js';
import { createIncentives } from './index.js';

export async function optimismIncentives(fsg, {
  tenant = MAIN_TENANT,
  projectSlug,
  isLauncher = tenant === MAIN_TENANT,
} = {}) {
  if (fsg?.incentives && tenant === MAIN_TENANT && isLauncher) return fsg.incentives;
  return createIncentives({
    store: fsg.store,
    tenant,
    launcherTenant: MAIN_TENANT,
    isLauncher,
    projectSlug: projectSlug || fsg.config?.slyk?.domainSlug || fsg.config?.project || 'optimism',
  });
}
