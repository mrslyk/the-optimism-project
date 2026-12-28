/**
 * Ensure a project (launcher or child) has incentives wired:
 * own reward asset plan, default tasks, referral settings, upside tracking.
 * Idempotent. Dry-run returns a plan without mutating remote Slyk when dryRun=true.
 */

import { MAIN_TENANT } from '../fsg/tenant.js';
import {
  DEFAULT_REFERRAL_EARN_PCT,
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
      earnPercentage: DEFAULT_REFERRAL_EARN_PCT,
      purchaseEnabled: false,
      note: 'Referral earn bonus planned for Growth Tools; Slyk settings applied when API is available.',
    },
    upside: {
      enabled: true,
      hardCap: economy.hardCap,
      sharePoolPct: economy.sharePoolPct,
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

  let slykTasks = { created: [], existing: [], skipped: true };
  if (slykApi?.listTasks && slykApi?.createTask) {
    slykTasks = { created: [], existing: [], skipped: false };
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
        title: task.title,
        name: task.title,
        description: task.description,
        amount: String(task.amount),
        assetCode: task.assetCode,
      });
      slykTasks.created.push({ code: task.code, id: created?.id });
      await store.putItem(tenant, 'incentive_task', sanitizeId(task.code), {
        ...task,
        slykTaskId: created?.id || null,
        updatedAt: now(),
      });
    }
  }

  if (slykApi?.patchSettings) {
    await slykApi.patchSettings({
      referralEarnBonusEnabled: true,
      referralEarnBonusPercentage: DEFAULT_REFERRAL_EARN_PCT,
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
    slykTasks,
    economy,
  };
}
