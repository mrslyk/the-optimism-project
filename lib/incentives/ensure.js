/**
 * Ensure a project (launcher or child) has incentives wired:
 * own reward asset plan, local how-to-earn catalog, referral settings, upside tracking.
 * Idempotent. Never creates self-claimable Slyk automatic tasks — rewards are paid only
 * from server-verified events via idempotent master-wallet transfers.
 * Dry-run returns a plan without mutating remote Slyk when dryRun=true.
 */

import { MAIN_TENANT } from '../fsg/tenant.js';
import {
  defaultTasks,
  economyMeta,
  projectRewardAsset,
} from './economy.js';

function now() {
  return new Date().toISOString();
}

function sanitizeId(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_.:@-]+/g, '_')
    .slice(0, 128);
}

/**
 * Titles of catalog entries that used to be type:automatic and self-completable.
 * Matching live Slyk tasks are disabled on ensure (migration).
 */
function selfClaimTitles(tasks) {
  return new Set((tasks || []).map((t) => String(t.title || t.name || '').toLowerCase()).filter(Boolean));
}

/**
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} opts.project - project / child slug
 * @param {boolean} [opts.isLauncher]
 * @param {string} [opts.launcherTenant]
 * @param {string} [opts.launcherUserId] - user who launched a child (for attract rewards)
 * @param {boolean} [opts.dryRun]
 * @param {object} [opts.slykApi] - optional { listTasks, disableTask/patchTask, ensureAsset }
 * @param {string} [opts.fundedAssetCode] - FSG_SLYK_REWARD_ASSET_CODE from shared worker
 */
export async function ensureProjectIncentives({
  store,
  project,
  isLauncher = false,
  launcherTenant = MAIN_TENANT,
  launcherUserId = null,
  dryRun = true,
  slykApi = null,
  fundedAssetCode = null,
} = {}) {
  if (!store) throw new Error('ensureProjectIncentives requires store');
  if (!project) throw new Error('project slug required');

  const tenant = isLauncher ? MAIN_TENANT : sanitizeId(project);
  const asset = projectRewardAsset(project, { isLauncher });
  if (fundedAssetCode) {
    const code = String(fundedAssetCode).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (code) {
      asset.code = code;
      asset.symbol = code.slice(0, 16).toUpperCase();
    }
  }
  const economy = economyMeta({ projectSlug: project, isLauncher });
  economy.rewardAsset = asset.code;
  economy.rewardSymbol = asset.symbol;
  const tasks = defaultTasks({ asset, isLauncher });

  const plan = {
    project,
    tenant,
    isLauncher,
    rewardAsset: asset,
    tasks,
    referral: {
      earnEnabled: true,
      // Percentage comes from live Slyk Growth Tools settings — do not invent one here.
      earnPercentage: null,
      purchaseEnabled: false,
      note: 'Flat referral coins credit after invitee email verification. Growth Tools % is whatever is configured on the Slyk tenant.',
    },
    upside: {
      enabled: true,
      hardCap: economy.hardCap,
      tracking: 'durable ledger in project registry',
      payouts: 'Requires approval',
    },
    features: {
      tasks: true,
      rewards: true,
      referralRewards: true,
      upsideTracking: true,
      rewardCoinsRedeemable: false,
      selfClaimableTasks: false,
      revenueShare: 'Requires approval',
      slykRaise: 'Requires approval',
    },
  };

  if (dryRun) {
    return { ok: true, dryRun: true, planned: plan, economy };
  }

  await store.putItem(tenant, 'incentives_config', 'default', {
    ...plan,
    economy,
    updatedAt: now(),
    createdAt: now(),
  });

  // Persist local how-to-earn catalog — not Slyk self-claim tasks.
  for (const task of tasks) {
    await store.putItem(tenant, 'incentive_task', sanitizeId(task.code), {
      ...task,
      selfClaimable: false,
      updatedAt: now(),
    });
  }

  if (!isLauncher && launcherUserId) {
    await store.putItem(launcherTenant, 'child_project', sanitizeId(project), {
      project,
      tenant,
      launcherUserId,
      rewardAsset: asset,
      createdAt: now(),
    });
  }

  let slykAsset = { ensured: false, created: false, code: asset.code };
  let slykTasks = {
    created: [],
    existing: [],
    disabled: [],
    skipped: true,
    reason: 'self_claim_tasks_disabled',
  };

  if (slykApi && typeof slykApi.ensureAsset === 'function') {
    const ensured = await slykApi.ensureAsset(asset);
    const liveCode = ensured?.asset?.code || asset.code;
    if (liveCode && String(liveCode).toLowerCase() !== String(asset.code).toLowerCase()) {
      // ensureAsset must not silently switch to usd / another coin.
      const err = new Error(`ensureAsset returned ${liveCode}, expected funded coin ${asset.code}`);
      err.code = 'reward_asset_mismatch';
      throw err;
    }
    slykAsset = {
      ensured: true,
      created: Boolean(ensured?.created),
      reusedExisting: Boolean(ensured?.reusedExisting),
      code: liveCode,
    };
    asset.code = liveCode;
    plan.rewardAsset = { ...asset };
    // Do not PATCH defaultBonusAssetCode from the public API — the shared worker
    // funds the coin and persists FSG_SLYK_REWARD_ASSET_CODE.
  } else if (!isLauncher) {
    const err = new Error('Child Slyk API must support ensureAsset to create the reward asset');
    err.code = 'child_slyk_asset_required';
    throw err;
  }

  // Migrate: disable any previously created automatic catalog tasks users could self-complete.
  if (slykApi?.listTasks) {
    const titles = selfClaimTitles(tasks);
    const existing = await slykApi.listTasks();
    slykTasks = { created: [], existing: [], disabled: [], skipped: false, reason: null };
    for (const hit of existing || []) {
      const title = String(hit.title || hit.name || '').toLowerCase();
      if (!titles.has(title)) continue;
      slykTasks.existing.push({ id: hit.id, title: hit.title || hit.name });
      if (hit.enabled === false) continue;
      if (typeof slykApi.disableTask === 'function') {
        try {
          await slykApi.disableTask(hit.id);
          slykTasks.disabled.push({ id: hit.id, title: hit.title || hit.name });
        } catch {
          /* best-effort migration */
        }
      } else if (typeof slykApi.patchTask === 'function') {
        try {
          await slykApi.patchTask(hit.id, { enabled: false });
          slykTasks.disabled.push({ id: hit.id, title: hit.title || hit.name });
        } catch {
          /* best-effort migration */
        }
      }
    }
  }

  // Only enable Growth Tools referral earn when a live percentage is already known on the tenant
  // or explicitly provided — never invent a percentage (e.g. 10%).
  const referralPctRaw = process.env.FSG_REFERRAL_EARN_PCT || process.env.OPTIMISM_REFERRAL_EARN_PCT;
  const referralPct =
    referralPctRaw != null && String(referralPctRaw).trim() !== ''
      ? Number(referralPctRaw)
      : null;
  if (slykApi?.patchSettings && Number.isFinite(referralPct) && referralPct > 0) {
    await slykApi.patchSettings({
      referralEarnBonusEnabled: true,
      referralEarnBonusPercentage: referralPct,
    });
    plan.referral.earnPercentage = referralPct;
  } else if (slykApi?.patchSettings) {
    await slykApi.patchSettings({
      referralEarnBonusEnabled: true,
    });
  }

  return {
    ok: true,
    dryRun: false,
    tenant,
    rewardAsset: asset,
    tasks,
    referral: plan.referral,
    upside: plan.upside,
    features: plan.features,
    slykAsset,
    slykTasks,
    economy,
  };
}
