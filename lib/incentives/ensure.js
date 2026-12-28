/**
 * Ensure a project (launcher or child) has incentives wired:
 * own reward asset plan, default tasks, referral settings, upside tracking.
 * Idempotent. Dry-run returns a plan without mutating remote Slyk when dryRun=true.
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
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} opts.project - project / child slug
 * @param {boolean} [opts.isLauncher]
 * @param {string} [opts.launcherTenant]
 * @param {string} [opts.launcherUserId] - user who launched a child (for attract rewards)
 * @param {boolean} [opts.dryRun]
 * @param {object} [opts.slykApi] - optional { listTasks, createTask, patchSettings }
 */
export async function ensureProjectIncentives({
  store,
  project,
  isLauncher = false,
  launcherTenant = MAIN_TENANT,
  launcherUserId = null,
  dryRun = true,
  slykApi = null,
} = {}) {
  if (!store) throw new Error('ensureProjectIncentives requires store');
  if (!project) throw new Error('project slug required');

  const tenant = isLauncher ? MAIN_TENANT : sanitizeId(project);
  const asset = projectRewardAsset(project, { isLauncher });
  const economy = economyMeta({ projectSlug: project, isLauncher });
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

  // Persist task catalog locally so complete/grant can resolve amounts without Slyk admin.
  for (const task of tasks) {
    await store.putItem(tenant, 'incentive_task', sanitizeId(task.code), {
      ...task,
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
  let slykTasks = { created: [], existing: [], skipped: true, reason: null };
  if (!slykApi?.listTasks || !slykApi?.createTask) {
    slykTasks = {
      created: [],
      existing: [],
      skipped: true,
      reason: 'missing_child_slyk_api',
      error: 'Child/launcher Slyk apikey required to create tasks on that tenant',
    };
    if (!isLauncher) {
      // Child live provision must wire tasks on the child's own Slyk — fail closed.
      const err = new Error('Child Slyk API credentials required to create incentive tasks');
      err.code = 'child_slyk_api_required';
      throw err;
    }
  } else {
    // Create or reuse the real reward asset on this Slyk tenant (required for transfers).
    if (typeof slykApi.ensureAsset === 'function') {
      const ensured = await slykApi.ensureAsset(asset);
      const liveCode = ensured?.asset?.code || asset.code;
      slykAsset = {
        ensured: true,
        created: Boolean(ensured?.created),
        reusedExisting: Boolean(ensured?.reusedExisting),
        code: liveCode,
      };
      // Keep local plan aligned when an existing child reward asset was reused.
      if (liveCode && liveCode !== asset.code) {
        asset.code = liveCode;
        plan.rewardAsset = { ...asset };
      }
      if (slykApi.patchSettings) {
        try {
          await slykApi.patchSettings({ defaultBonusAssetCode: liveCode });
        } catch {
          /* optional setting */
        }
      }
    } else if (!isLauncher) {
      const err = new Error('Child Slyk API must support ensureAsset to create the reward asset');
      err.code = 'child_slyk_asset_required';
      throw err;
    }

    slykTasks = { created: [], existing: [], skipped: false, reason: null };
    const existing = await slykApi.listTasks();
    const byTitle = new Map((existing || []).map((t) => [String(t.title || t.name || '').toLowerCase(), t]));
    for (const task of tasks) {
      const hit = byTitle.get(task.title.toLowerCase());
      if (hit) {
        slykTasks.existing.push({ code: task.code, id: hit.id });
        await store.putItem(tenant, 'incentive_task', sanitizeId(task.code), {
          ...task,
          slykTaskId: hit.id,
          updatedAt: now(),
        });
        continue;
      }
      const created = await slykApi.createTask({
        name: task.title,
        description: task.description,
        amount: String(task.amount),
        type: 'automatic',
      });
      slykTasks.created.push({ code: task.code, id: created?.id });
      await store.putItem(tenant, 'incentive_task', sanitizeId(task.code), {
        ...task,
        slykTaskId: created?.id || null,
        updatedAt: now(),
      });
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
