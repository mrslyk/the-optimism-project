/**
 * Optimism incentives — fakes only. Blocks unexpected external network access.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createFsg, createMemoryStore, MAIN_TENANT, PLATFORM_FEE_BPS_WHEN_UNSET, PLATFORM_FEE_BPS_IN_PROVISION_PACKS, SLYK_RAISE_FEE_BPS, FEATURES } from '../lib/fsg/index.js';
import {
  createIncentives,
  createRewardGranter,
  ensureProjectIncentives,
  REWARD_AMOUNTS,
  HARD_CAP,
  SHARE_POOL_PCT,
  economyMeta,
} from '../lib/incentives/index.js';

const ENV = {
  FSG_PROJECT: 'optimism-project',
  FSG_LAUNCHER: 'optimism-project',
  FSG_SLYK_DOMAIN_SLUG: 'optimism',
  FSG_STORE: 'memory',
  FSG_HOSTING: 'test',
  NODE_ENV: 'test',
  FSG_PROVISION_DRY_RUN: '1',
};

let originalFetch;

before(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    throw new Error(`Unexpected network access in incentives tests: ${url}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
});

function fakeSlykTransfer() {
  const transfers = [];
  const fn = async (path, body) => {
    transfers.push({ path, body });
    if (String(path).includes('/approve') || String(path).includes('/confirm')) {
      return { id: 'tx_settle', status: 'completed' };
    }
    return { id: `tx_${transfers.length}`, status: 'pending', ...body };
  };
  fn.transfers = transfers;
  return fn;
}

test('platform fee defaults to 300 bps; SlykRaise stays 5% separate', () => {
  assert.equal(PLATFORM_FEE_BPS_WHEN_UNSET, 300);
  assert.equal(PLATFORM_FEE_BPS_IN_PROVISION_PACKS, 300);
  assert.equal(SLYK_RAISE_FEE_BPS, 500);
  assert.equal(FEATURES.slykRaise.enabled, false);
  assert.equal(FEATURES.slykRaise.status, 'Requires approval');
  assert.equal(FEATURES.slykRaise.feeBpsOfRaise, 500);
  assert.equal(FEATURES.revenueShare.status, 'Requires approval');
});

test('economy meta reuses FAM hard cap and SharePoolPct', () => {
  const meta = economyMeta({ projectSlug: 'optimism', isLauncher: true });
  assert.equal(meta.hardCap, HARD_CAP);
  assert.equal(meta.sharePoolPct, SHARE_POOL_PCT);
  assert.equal(meta.rewardCoinsRedeemable, false);
  assert.equal(meta.revenueShare, 'Requires approval');
  assert.ok(meta.howToEarn.some((r) => r.kind === 'launch_subproject'));
  assert.ok(meta.howToEarn.some((r) => r.kind === 'complete_task'));
});

test('idempotent reward grant credits upside once and transfers once', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
  });

  const first = await granter.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:t1:user:u1',
    amount: REWARD_AMOUNTS.complete_task,
  });
  assert.equal(first.alreadyClaimed, false);
  assert.equal(first.upside.units, REWARD_AMOUNTS.complete_task);
  assert.equal(slykTransfer.transfers.filter((t) => String(t.path).includes('/transfer')).length, 1);

  const second = await granter.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:t1:user:u1',
    amount: REWARD_AMOUNTS.complete_task,
  });
  assert.equal(second.alreadyClaimed, true);
  assert.equal(second.upside.units, REWARD_AMOUNTS.complete_task);
  assert.equal(slykTransfer.transfers.filter((t) => String(t.path).includes('/transfer')).length, 1);
});

test('child ensure wires reward asset, tasks, referral, upside without network', async () => {
  const store = createMemoryStore();
  const plan = await ensureProjectIncentives({
    store,
    project: 'hope-quest',
    isLauncher: false,
    launcherTenant: MAIN_TENANT,
    launcherUserId: 'launcher-1',
    dryRun: false,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.rewardAsset.code, 'hopequest');
  assert.ok(plan.tasks.length >= 3);
  assert.equal(plan.referral.earnEnabled, true);
  assert.equal(plan.upside.enabled, true);
  assert.equal(plan.features.rewardCoinsRedeemable, false);

  const cfg = await store.getItem('hope-quest', 'incentives_config', 'default');
  assert.equal(cfg.rewardAsset.code, 'hopequest');
  const child = await store.getItem(MAIN_TENANT, 'child_project', 'hope-quest');
  assert.equal(child.launcherUserId, 'launcher-1');
});

test('launcher upside includes dual-written child participation', async () => {
  const store = createMemoryStore();
  const childGranter = createRewardGranter({
    store,
    tenant: 'hope-quest',
    launcherTenant: MAIN_TENANT,
    slykTransfer: fakeSlykTransfer(),
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'hopequest',
  });
  await childGranter.grant({
    userId: 'u2',
    walletId: 'w2',
    kind: 'contribute',
    claimId: 'contribute:abc',
    amount: 25,
    childProject: 'hope-quest',
  });
  const childBal = await childGranter.upside.getBalance('u2');
  assert.equal(childBal.units, 25);

  const launcher = createIncentives({ store, tenant: MAIN_TENANT, isLauncher: true });
  const launcherBal = await launcher.upside.getBalance('u2');
  assert.equal(launcherBal.units, 25);
});

test('provision dry-run includes incentives plan and 300 bps fee hint', async () => {
  const store = createMemoryStore();
  const fsg = await createFsg({
    env: ENV,
    store,
    stripe: {
      accounts: { create: async () => ({ id: 'acct_x' }), retrieve: async () => ({ id: 'acct_x', payouts_enabled: false }) },
      accountLinks: { create: async () => ({ url: 'https://x' }) },
      webhookEndpoints: { list: async () => ({ data: [] }) },
      webhooks: { constructEvent: (b) => JSON.parse(b) },
    },
    slykClient: {
      async ensureDomain({ dryRun, slug }) {
        return {
          ok: true,
          dryRun: true,
          planned: { slug, features: ['users', 'groups', 'tasks', 'rewards', 'admin'] },
          ownerEmail: 'tim@slyk.io',
        };
      },
      async ensureSharedWebhooks() {
        return { ok: true, dryRun: true, action: 'ensure_only', created: [] };
      },
    },
  });

  assert.equal(fsg.config.stripe.platformFeeBps, 300);
  const child = await fsg.provision.provisionChildProject({
    project: 'bright-lab',
    dryRun: true,
    launcherUserId: 'u-launch',
  });
  assert.equal(child.ok, true);
  assert.equal(child.envHints.FSG_PLATFORM_FEE_BPS, '300');
  assert.ok(child.incentives?.planned || child.incentives?.ok);
  assert.equal(child.fees.slykPayPlatformFeeBps, 300);
  assert.equal(child.fees.slykRaiseFeeBps, 500);
  assert.equal(child.features.upsideTracking, true);
  assert.equal(child.features.referralRewards, true);
});

test('contribute and launch reward kinds are distinct and capped by hard cap math', () => {
  assert.equal(REWARD_AMOUNTS.contribute, 25);
  assert.equal(REWARD_AMOUNTS.launch_subproject, 100);
  assert.equal(REWARD_AMOUNTS.attract_user, 25);
  assert.ok(HARD_CAP >= 1_000_000);
});
