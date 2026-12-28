/**
 * Server-verified task rewards (no self-claim). Completing a profile pays
 * complete_task once the account is email-verified, named, and has a wallet.
 */
import { MAIN_TENANT } from '../fsg/tenant.js';
import { REWARD_AMOUNTS } from './economy.js';
import { optimismIncentives } from './runtime.js';

function profileComplete(user) {
  const name = String(user?.name || '').trim();
  return Boolean(name && name.length >= 2);
}

/**
 * Grant the catalog "Complete your profile" reward when eligibility is met.
 * Idempotent via claimId task:complete_profile:user:<id>[:child:<project>].
 */
export async function grantCompleteProfileReward(fsg, {
  user,
  userId,
  walletId,
  verified,
  projectSlug = null,
  isLauncher = true,
} = {}) {
  if (!fsg || !userId || !walletId || !verified) {
    return { ok: false, skipped: 'not_eligible' };
  }
  if (!profileComplete(user)) {
    return { ok: false, skipped: 'profile_incomplete' };
  }

  const slug = projectSlug
    || (isLauncher
      ? (fsg.config?.slyk?.domainSlug || 'optimism')
      : String(process.env.FSG_SLYK_DOMAIN_SLUG || process.env.FSG_PROJECT || '').trim());
  const tenant = isLauncher ? MAIN_TENANT : (slug || MAIN_TENANT);
  const claimId = isLauncher
    ? `task:complete_profile:user:${userId}`
    : `task:complete_profile:user:${userId}:child:${slug}`;

  const incentives = await optimismIncentives(fsg, {
    tenant,
    projectSlug: slug,
    isLauncher,
  });

  const grant = await incentives.granter.grant({
    userId,
    walletId,
    kind: 'complete_task',
    claimId,
    amount: REWARD_AMOUNTS.complete_task,
    description: 'Complete your profile',
    childProject: isLauncher ? null : slug,
    meta: { task: 'complete_profile', via: 'verified_profile' },
    skipTransfer: false,
  });

  return {
    ok: Boolean(grant.ok || grant.alreadyClaimed || grant.claim?.status === 'settled'),
    alreadyClaimed: Boolean(grant.alreadyClaimed),
    claimId,
    amount: grant.claim?.amount ?? REWARD_AMOUNTS.complete_task,
    upside: grant.upside || null,
    grant,
  };
}
