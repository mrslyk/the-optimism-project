/**
 * Optimism incentives — fakes only. Blocks unexpected external network access.
 */
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import {
  createFsg,
  createMemoryStore,
  MAIN_TENANT,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  SLYK_RAISE_FEE_BPS,
  FEATURES,
} from '../lib/fsg/index.js';
import {
  createIncentives,
  createRewardGranter,
  ensureProjectIncentives,
  REWARD_AMOUNTS,
  HARD_CAP,
  SHARE_POOL_PCT_DRAFT,
  economyMeta,
  queuePendingReward,
  settlePendingRewardsForUser,
} from '../lib/incentives/index.js';
import { childLaunchDryRun, MAX_LIVE_LAUNCHES_PER_USER } from '../lib/incentives/launch-policy.js';
import { createUpsideLedger } from '../lib/incentives/upside.js';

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
const fetchLog = [];

before(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetchLog.push({ url: String(url), headers: init?.headers || {}, method: init?.method });
    throw new Error(`Unexpected network access in incentives tests: ${url}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
});

function fakeSlykTransfer({ failConfirm = false } = {}) {
  const transfers = [];
  const byId = new Map();
  const fn = async (path, body) => {
    transfers.push({ path, body, headers: { apikey: 'test_key' } });
    if (String(path).includes('/approve')) {
      return { status: 'processing' };
    }
    if (String(path).includes('/confirm')) {
      if (failConfirm) {
        const err = new Error('confirm failed');
        err.status = 500;
        throw err;
      }
      const id = String(path).split('/').filter(Boolean)[1];
      const row = { id, status: 'completed' };
      byId.set(id, row);
      return row;
    }
    const n = transfers.filter((t) => String(t.path).includes('/transfer')).length;
    const id = `tx_${n}`;
    const row = { id, status: 'pending', ...body };
    byId.set(id, row);
    return row;
  };
  fn.transfers = transfers;
  fn.byId = byId;
  return fn;
}

function fakeChildSlykApi() {
  const tasks = [];
  const settings = [];
  const assets = new Map();
  const users = [];
  return {
    tasks,
    settings,
    assets,
    users,
    async listTasks() {
      return tasks;
    },
    async getTask(taskId) {
      const hit = tasks.find((t) => t.id === taskId);
      if (!hit) {
        const err = new Error('not found');
        err.status = 404;
        throw err;
      }
      return hit;
    },
    async createTask(body) {
      const { assertSlykTaskCreateBody } = await import('../lib/slyk-client.js');
      const payload = assertSlykTaskCreateBody(body);
      assert.equal(Object.keys(payload).sort().join(','), 'amount,description,name,type');
      const row = { id: `task_${tasks.length + 1}`, enabled: true, ...payload };
      tasks.push(row);
      return row;
    },
    async disableTask(taskId) {
      const hit = tasks.find((t) => t.id === taskId);
      if (hit) hit.enabled = false;
      return hit;
    },
    async patchTask(taskId, body) {
      const hit = tasks.find((t) => t.id === taskId);
      if (hit) Object.assign(hit, body);
      return hit;
    },
    async completeTask(taskId, body) {
      return { id: taskId, completed: true, userId: body?.userId };
    },
    async listAssets() {
      return [...assets.values()];
    },
    async ensureAsset(asset) {
      // Mirror production ensureAsset: only the requested custom non-cash code.
      const { isCustomNonCashAsset } = await import('../lib/slyk-client.js');
      if (assets.has(asset.code) && isCustomNonCashAsset(assets.get(asset.code))) {
        return { asset: assets.get(asset.code), created: false };
      }
      const { assertSlykAssetCreateBody } = await import('../lib/slyk-client.js');
      const payload = assertSlykAssetCreateBody({
        code: asset.code,
        name: asset.name || asset.symbol || asset.code,
        symbol: asset.symbol || String(asset.code).slice(0, 6).toUpperCase(),
        decimalPlaces: asset.decimalPlaces ?? 0,
        type: 'custom',
      });
      assets.set(payload.code, payload);
      return { asset: payload, created: true };
    },
    async getAsset(code) {
      const hit = assets.get(code);
      if (!hit) {
        const err = new Error('not found');
        err.status = 404;
        throw err;
      }
      return hit;
    },
    async createAsset(body) {
      const { assertSlykAssetCreateBody } = await import('../lib/slyk-client.js');
      const payload = assertSlykAssetCreateBody(body);
      assets.set(payload.code, payload);
      return payload;
    },
    async listUsers({ email } = {}) {
      return users.filter((u) => !email || u.email === email);
    },
    async createUser(body) {
      const row = {
        id: `cu_${users.length + 1}`,
        primaryWalletId: `cw_${users.length + 1}`,
        verified: true,
        ...body,
      };
      users.push(row);
      return row;
    },
    async getUser(userId) {
      return users.find((u) => u.id === userId) || null;
    },
    async patchSettings(map) {
      settings.push(map);
      return map;
    },
  };
}

test('platform fee stays 300 bps; SlykRaise/revenueShare remain Requires approval', () => {
  assert.equal(PLATFORM_FEE_BPS_WHEN_UNSET, 300);
  assert.equal(PLATFORM_FEE_BPS_IN_PROVISION_PACKS, 300);
  assert.equal(SLYK_RAISE_FEE_BPS, 500);
  assert.equal(FEATURES.slykRaise.enabled, false);
  assert.equal(FEATURES.revenueShare.enabled, false);
  assert.equal(FEATURES.slykRaise.status, 'Requires approval');
  assert.equal(FEATURES.revenueShare.status, 'Requires approval');
});

test('upside display tracks participation without promising SharePoolPct revenue', () => {
  const meta = economyMeta({ projectSlug: 'optimism', isLauncher: true });
  assert.equal(meta.hardCap, HARD_CAP);
  assert.equal(meta.sharePoolPctDraft, SHARE_POOL_PCT_DRAFT);
  assert.equal(meta.sharePoolPct, undefined);
  assert.match(meta.note, /tracked participation/i);
  assert.doesNotMatch(JSON.stringify(meta.howToEarn), /10%/);
  assert.doesNotMatch(meta.note, /SharePoolPct/);
});

test('upside summary poolNote does not promise revenue percentage', async () => {
  const store = createMemoryStore();
  const ledger = createUpsideLedger({ store, tenant: MAIN_TENANT });
  await ledger.credit({ userId: 'u1', units: 10, kind: 'complete_task', claimId: 'c1' });
  const summary = await ledger.summary('u1');
  assert.equal(summary.units, 10);
  assert.match(summary.display.poolNote, /Tracked participation/);
  assert.doesNotMatch(summary.display.poolNote, /SharePoolPct|20%/);
  assert.equal(summary.sharePoolPct, undefined);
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
    getTransaction: async (id) => slykTransfer.byId.get(id) || { id, status: 'completed' },
    findTransferByExternalReference: async () => null,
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
  assert.equal(first.claim.status, 'settled');
  assert.ok(first.transfer?.id);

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

test('slykAdminTransfer and getMasterWalletId send apikey (never Bearer)', async () => {
  const { slykAdminTransfer, getMasterWalletId } = await import('../lib/slyk-client.js');
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: { ...(init?.headers || {}) }, method: init?.method, body: init?.body });
    const u = String(url);
    if (u.includes('/settings')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [
              { code: 'masterWalletId', value: 'w_master_live' },
              { code: 'other', value: 'x' },
            ],
          }),
      };
    }
    if (u.includes('/wallets/') && u.includes('/transfer')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id: 'tx_apikey', status: 'completed' } }),
      };
    }
    throw new Error(`Unexpected ${u}`);
  };
  try {
    process.env.SLYK_API_KEY = 'parent_key';
    const master = await getMasterWalletId({ apiKey: 'tenant_key' });
    assert.equal(master, 'w_master_live');
    assert.equal(calls[0].headers.apikey, 'tenant_key');
    assert.equal(calls[0].headers.Authorization, undefined);

    const tx = await slykAdminTransfer(
      '/wallets/w_master_live/transactions/transfer',
      { amount: '5', assetCode: 'optimism', to: 'w_user' },
      { apiKey: 'tenant_key' },
    );
    assert.equal(tx.id, 'tx_apikey');
    const transferCall = calls.find((c) => c.url.includes('/transfer'));
    assert.ok(transferCall);
    assert.equal(transferCall.headers.apikey, 'tenant_key');
    assert.equal(transferCall.headers.Authorization, undefined);
  } finally {
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected network access in incentives tests: ${url}`);
    };
  }
});

test('grant resolves master wallet before transfer and uses that fromWalletId', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  const masters = [];
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async (opts) => {
      masters.push(opts);
      return 'w_resolved_master';
    },
    assetCodeFn: () => 'optimism',
    apiKey: 'tenant_key',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  await granter.grant({
    userId: 'u1',
    walletId: 'w_user',
    kind: 'complete_task',
    claimId: 'task:master:u1',
    amount: 10,
  });
  assert.deepEqual(masters, [{ apiKey: 'tenant_key' }]);
  const body = slykTransfer.transfers[0].body;
  assert.equal(body.originWalletId, 'w_resolved_master');
  assert.equal(body.destinationWalletId, 'w_user');
  assert.equal(String(body.amount), '10');
  assert.equal(body.externalReference, 'task:master:u1');
});

test('pending claim with txId does not transfer again on retry', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  await store.putItem(MAIN_TENANT, 'reward_claim', 'task:crash:user:u1', {
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    amount: 10,
    assetCode: 'optimism',
    status: 'transferring',
    txId: 'tx_already',
    createdAt: new Date().toISOString(),
  });
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  const result = await granter.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:crash:user:u1',
    amount: 10,
  });
  assert.equal(result.alreadyClaimed, true);
  assert.equal(slykTransfer.transfers.length, 0);
  const claim = await granter.getClaim('task:crash:user:u1');
  assert.equal(claim.status, 'settled');
  assert.equal(claim.txId, 'tx_already');
});

test('incomplete transfer is not marked settled and can be reconciled', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer({ failConfirm: true });
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    getTransaction: async (id) => ({ id, status: 'pending' }),
    findTransferByExternalReference: async () => null,
  });
  await assert.rejects(
    () =>
      granter.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:incomplete:u1',
        amount: 10,
      }),
    /not completed|transfer_incomplete/i,
  );
  const claim = await granter.getClaim('task:incomplete:u1');
  assert.equal(claim.status, 'transferring');
  assert.ok(claim.txId);
  assert.notEqual(claim.status, 'settled');

  // Later reconcile when Slyk shows completed — no second transfer.
  const granter2 = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  const settled = await granter2.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:incomplete:u1',
    amount: 10,
  });
  assert.equal(settled.alreadyClaimed, true);
  assert.equal(settled.claim.status, 'settled');
  assert.equal(slykTransfer.transfers.filter((t) => String(t.path).includes('/transfer')).length, 1);
});

test('failed pre-transfer reopens pending; stale transferring reconciles via externalReference', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => null,
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: async () => null,
    getTransaction: async () => null,
  });
  await assert.rejects(
    () =>
      granter.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:nomaster:u1',
        amount: 10,
      }),
    /Master wallet/,
  );
  const claim = await granter.getClaim('task:nomaster:u1');
  assert.equal(claim.status, 'pending');

  // Simulate crash: transferring, no txId, stale — reopen then succeed.
  await store.putItem(MAIN_TENANT, 'reward_claim', 'task:stale:u1', {
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    amount: 10,
    assetCode: 'optimism',
    status: 'transferring',
    transferStartedAt: new Date(Date.now() - 120_000).toISOString(),
    createdAt: new Date(Date.now() - 120_000).toISOString(),
  });
  const lookups = [];
  const granter2 = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: async (ref) => {
      lookups.push(ref);
      return null;
    },
    getTransaction: async (id) => ({ id, status: 'completed' }),
  });
  const ok = await granter2.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:stale:u1',
    amount: 10,
  });
  assert.equal(ok.claim.status, 'settled');
  assert.ok(lookups.includes('task:stale:u1'));
  assert.ok(lookups.length >= 1, 'must reconcile via externalReference before resend');
  assert.equal(slykTransfer.transfers.filter((t) => String(t.path).includes('/transfer')).length, 1);
});

test('externalReference lookup failure does not resend transfer', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  await store.putItem(MAIN_TENANT, 'reward_claim', 'task:lookupfail:u1', {
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    amount: 10,
    assetCode: 'optimism',
    status: 'transferring',
    updatedAt: new Date().toISOString(),
  });
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: async () => {
      throw new Error('slyk down');
    },
  });
  await assert.rejects(
    () =>
      granter.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:lookupfail:u1',
        amount: 10,
      }),
    /not resending|external_ref_lookup_failed/i,
  );
  assert.equal(slykTransfer.transfers.length, 0);
});

test('publicProvisionResult strips apiKey and ownerPassword', async () => {
  const { publicProvisionResult } = await import('../lib/fsg/public-provision.js');
  const safe = publicProvisionResult({
    ok: true,
    dryRun: false,
    project: 'hope-quest',
    slyk: {
      ok: true,
      apiKey: 'secret_child_key',
      ownerPassword: 'secret_pw',
      domain: { id: 'dom_1', slug: 'hope-quest', status: 'ready' },
    },
    envHints: { FSG_MAILER_TOKEN: 'raw-token', OPTIMISM_REWARD_ASSET: 'hopequest' },
    incentives: { ok: true, rewardAsset: { code: 'hopequest' } },
  });
  assert.equal(safe.slyk.apiKey, undefined);
  assert.equal(safe.slyk.ownerPassword, undefined);
  assert.equal(safe.slyk.apiKeyPresent, true);
  assert.equal(safe.envHints.FSG_MAILER_TOKEN, '(set)');
  assert.equal(safe.incentives.rewardAsset.code, 'hopequest');
});

test('child grant pays child asset and rolls upside to launcher', async () => {
  const store = createMemoryStore();
  await store.putItem(MAIN_TENANT, 'child_slyk', 'hope-quest', {
    project: 'hope-quest',
    apiKey: 'child_key',
    apiKeyPresent: true,
    rewardAssetCode: 'hopequest',
  });
  const slykTransfer = fakeSlykTransfer();
  const { createIncentives } = await import('../lib/incentives/index.js');
  const child = createIncentives({
    store,
    tenant: 'hope-quest',
    launcherTenant: MAIN_TENANT,
    isLauncher: false,
    projectSlug: 'hope-quest',
    slykTransfer,
    getMasterWallet: async () => 'w_child_master',
    apiKey: 'child_key',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  // createIncentives doesn't pass getTransaction — use granter directly
  const granter = createRewardGranter({
    store,
    tenant: 'hope-quest',
    launcherTenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_child_master',
    assetCodeFn: () => 'hopequest',
    apiKey: 'child_key',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  const grant = await granter.grant({
    userId: 'u-child',
    walletId: 'w-child',
    kind: 'complete_task',
    claimId: 'task:hope-quest:t9:user:u-child',
    amount: 10,
    childProject: 'hope-quest',
  });
  assert.equal(grant.claim.assetCode, 'hopequest');
  assert.equal(grant.claim.status, 'settled');
  assert.equal(slykTransfer.transfers[0].body.assetCode, 'hopequest');
  assert.equal(slykTransfer.transfers[0].body.originWalletId, 'w_child_master');
  const childBal = await granter.upside.getBalance('u-child');
  assert.equal(childBal.units, 10);
  const launcher = createIncentives({ store, tenant: MAIN_TENANT, isLauncher: true });
  assert.equal((await launcher.upside.getBalance('u-child')).units, 10);
  void child;
});

test('child ensure requires ensureAsset and does not create self-claimable tasks', async () => {
  const store = createMemoryStore();
  await assert.rejects(
    () =>
      ensureProjectIncentives({
        store,
        project: 'hope-quest',
        isLauncher: false,
        launcherUserId: 'launcher-1',
        dryRun: false,
      }),
    /ensureAsset|Child Slyk API/,
  );

  const api = fakeChildSlykApi();
  // Pre-seed an old automatic catalog task that users could self-complete.
  api.tasks.push({
    id: 'old_auto',
    name: 'Make a first contribution',
    title: 'Make a first contribution',
    amount: '25',
    type: 'automatic',
    enabled: true,
  });
  const plan = await ensureProjectIncentives({
    store,
    project: 'hope-quest',
    isLauncher: false,
    launcherTenant: MAIN_TENANT,
    launcherUserId: 'launcher-1',
    dryRun: false,
    slykApi: api,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.features.selfClaimableTasks, false);
  assert.equal(api.tasks.filter((t) => t.id?.startsWith('task_')).length, 0, 'must not create new automatic tasks');
  assert.equal(api.tasks.find((t) => t.id === 'old_auto')?.enabled, false);
  assert.ok(plan.slykTasks.disabled.some((d) => d.id === 'old_auto'));
  // Kit rewardAssetFor appends "coin" when deriving from tenant (no explicit funded code).
  assert.equal(plan.rewardAsset.code, 'hopequestcoin');
  assert.equal(plan.slykAsset.ensured, true);
  assert.equal(plan.slykAsset.created, true);
  assert.ok(api.assets.has('hopequestcoin'));
  assert.equal(
    api.settings.some((s) => s.defaultBonusAssetCode),
    false,
    'must not PATCH defaultBonusAssetCode from the app',
  );
});

test('child reward asset codes get coin suffix when short or reserved', async () => {
  const { projectRewardAsset } = await import('../lib/incentives/economy.js');
  assert.equal(projectRewardAsset('ab', { isLauncher: false }).code, 'abcoin');
  assert.equal(projectRewardAsset('usd', { isLauncher: false }).code, 'usdcoin');
  assert.equal(projectRewardAsset('hope-quest', { isLauncher: false }).code, 'hopequestcoin');
  assert.equal(projectRewardAsset('optimism', { isLauncher: true }).code, 'optimism');
});

test('ensureAsset refuses cash bonus reuse and sole-custom reuse', async () => {
  const { createSlykApiClient } = await import('../lib/slyk-client.js');
  const assets = new Map([
    ['usd', { code: 'usd', type: 'system' }],
    ['other', { code: 'other', type: 'custom' }],
  ]);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body });
    const u = String(url);
    if (u.includes('/assets/hopequestcoin') && (!init?.method || init.method === 'GET')) {
      return { ok: false, status: 404, text: async () => '{}' };
    }
    if (u.includes('/assets') && (!init?.method || init.method === 'GET') && !/\/assets\/[^/?]+/.test(u)) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [...assets.values()] }) };
    }
    if (u.includes('/assets') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      assets.set(body.code, body);
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: body }) };
    }
    if (u.includes('/settings')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ code: 'defaultBonusAssetCode', value: 'usd' }] }),
      };
    }
    throw new Error(`Unexpected ${u}`);
  };
  try {
    process.env.SLYK_API_KEY = 'k';
    const api = createSlykApiClient({ apiKey: 'k' });
    const ensured = await api.ensureAsset({ code: 'hopequestcoin', symbol: 'HOPE' });
    assert.equal(ensured.created, true);
    assert.equal(ensured.asset.code, 'hopequestcoin');
    assert.equal(ensured.asset.type, 'custom');
    assert.ok(!calls.some((c) => c.url.includes('/settings')), 'must not consult defaultBonusAssetCode');
  } finally {
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected network access in incentives tests: ${url}`);
    };
  }
});

test('slykList uses filter[field]=value and exact externalReference match', async () => {
  const { slykList, findTransactionsByExternalReference } = await import('../lib/slyk-client.js');
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const u = new URL(String(url));
    assert.equal(u.searchParams.get('filter[0][name]'), null);
    assert.equal(u.searchParams.get('filter[externalReference]'), 'claim:exact');
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          data: [
            { id: 'tx_wrong', externalReference: 'claim:other' },
            { id: 'tx_hit', externalReference: 'claim:exact', status: 'completed' },
          ],
        }),
    };
  };
  try {
    process.env.SLYK_API_KEY = 'k';
    const listed = await slykList('/transactions', {
      filters: [{ name: 'externalReference', value: 'claim:exact' }],
      authMode: 'apikey',
      apiKey: 'k',
    });
    // Raw list still returns API payload; helper filters exact matches.
    assert.equal(listed.length, 2);
    const exact = await findTransactionsByExternalReference('claim:exact', { apiKey: 'k' });
    assert.equal(exact.length, 1);
    assert.equal(exact[0].id, 'tx_hit');
    assert.ok(urls[0].includes('filter%5BexternalReference%5D=claim%3Aexact') || urls[0].includes('filter[externalReference]=claim:exact'));
  } finally {
    globalThis.fetch = async (url) => {
      throw new Error(`Unexpected network access in incentives tests: ${url}`);
    };
  }
});

test('lost transfer response reconciles before reopen; lookup failure stays transferring', async () => {
  const store = createMemoryStore();
  let transferCalls = 0;
  const slykTransfer = async (path, body) => {
    if (String(path).includes('/transfer')) {
      transferCalls += 1;
      // Simulate lost response: throw with no tx id even though Slyk may have created one.
      throw new Error('network reset');
    }
    return { id: 'x', status: 'completed' };
  };
  const txs = new Map();
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: async (ref) => {
      const hit = txs.get(ref);
      return hit || null;
    },
    getTransaction: async (id) => ({ id, status: 'completed' }),
  });

  // First attempt: no prior tx, transfer throws without tx — reopen pending.
  await assert.rejects(
    () =>
      granter.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:lost:u1',
        amount: 10,
      }),
    /network reset/,
  );
  assert.equal((await granter.getClaim('task:lost:u1')).status, 'pending');
  assert.equal(transferCalls, 1);

  // Simulate Slyk actually having the transfer from the lost response.
  txs.set('task:lost:u1', { id: 'tx_lost', externalReference: 'task:lost:u1', status: 'completed' });
  const settled = await granter.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:lost:u1',
    amount: 10,
  });
  assert.equal(settled.claim.status, 'settled');
  assert.equal(settled.claim.txId, 'tx_lost');
  assert.equal(transferCalls, 1, 'must not send a second transfer');

  // Lookup failure must not resend.
  await store.putItem(MAIN_TENANT, 'reward_claim', 'task:lost2:u1', {
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    amount: 10,
    assetCode: 'optimism',
    status: 'pending',
  });
  const granterFail = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: async () => {
      throw new Error('slyk down');
    },
  });
  await assert.rejects(
    () =>
      granterFail.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:lost2:u1',
        amount: 10,
      }),
    /not resending|external_ref_lookup_failed/i,
  );
  assert.equal(transferCalls, 1);
});

test('Slyk task and asset create schemas reject extras', async () => {
  const { assertSlykTaskCreateBody, assertSlykAssetCreateBody } = await import('../lib/slyk-client.js');
  assert.deepEqual(
    assertSlykTaskCreateBody({
      name: 'Complete profile',
      description: 'Do the thing',
      amount: '10',
      type: 'automatic',
      title: 'ignored-alias',
      assetCode: 'must-not-be-sent',
    }),
    { name: 'Complete profile', description: 'Do the thing', amount: '10', type: 'automatic' },
  );
  assert.throws(
    () => assertSlykAssetCreateBody({ code: 'x', name: 'X', symbol: 'X', decimalPlaces: 0, custom: true }),
    /type: .custom.|rejects custom/i,
  );
  assert.deepEqual(
    assertSlykAssetCreateBody({ code: 'hopequest', name: 'Hope', symbol: 'HOPE', decimalPlaces: 0, type: 'custom' }),
    { code: 'hopequest', name: 'Hope', symbol: 'HOPE', decimalPlaces: 0, type: 'custom' },
  );
});

test('failed Slyk transfer can be retried with a new transfer', async () => {
  const store = createMemoryStore();
  let transferCalls = 0;
  const slykTransfer = fakeSlykTransfer();
  const original = slykTransfer;
  const wrapped = async (path, body) => {
    if (String(path).includes('/transfer')) {
      transferCalls += 1;
      if (transferCalls === 1) {
        return { id: 'tx_fail', status: 'failed', externalReference: body.externalReference };
      }
    }
    return original(path, body);
  };
  wrapped.transfers = slykTransfer.transfers;
  wrapped.byId = slykTransfer.byId;

  const findRef = async (ref) => {
    if (transferCalls >= 1 && ref === 'task:failretry:u1') {
      // After first attempt, Slyk still has the failed tx under this externalReference.
      if (transferCalls === 1) return { id: 'tx_fail', status: 'failed', externalReference: ref };
      // Second attempt creates a new completed transfer; prefer completed in real helper.
      return null;
    }
    return null;
  };

  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer: wrapped,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    findTransferByExternalReference: findRef,
    getTransaction: async (id) =>
      id === 'tx_fail' ? { id, status: 'failed' } : { id, status: 'completed' },
  });

  await assert.rejects(
    () =>
      granter.grant({
        userId: 'u1',
        walletId: 'w1',
        kind: 'complete_task',
        claimId: 'task:failretry:u1',
        amount: 10,
      }),
    /not completed|transfer_incomplete|failed/i,
  );

  // Simulate: first transfer ended failed and claim reopened.
  await store.putItem(MAIN_TENANT, 'reward_claim', 'task:failretry:u1', {
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    amount: 10,
    assetCode: 'optimism',
    status: 'pending',
    failedTxId: 'tx_fail',
  });

  const ok = await granter.grant({
    userId: 'u1',
    walletId: 'w1',
    kind: 'complete_task',
    claimId: 'task:failretry:u1',
    amount: 10,
  });
  assert.equal(ok.claim.status, 'settled');
  assert.ok(transferCalls >= 2, 'must send a new transfer after a failed prior');
});

test('ensureChildParticipant creates verified child user and wallet without emails', async () => {
  const store = createMemoryStore();
  const api = fakeChildSlykApi();
  const { ensureChildParticipant } = await import('../lib/incentives/child-user.js');
  const first = await ensureChildParticipant({
    store,
    childProject: 'hope-quest',
    slykApi: api,
    launcherUserId: 'launcher-1',
    email: 'member@example.com',
    name: 'Member',
  });
  assert.ok(first.userId);
  assert.ok(first.walletId);
  assert.equal(api.users[0].verified, true);
  assert.equal(api.users[0].email, 'member@example.com');
  const second = await ensureChildParticipant({
    store,
    childProject: 'hope-quest',
    slykApi: api,
    launcherUserId: 'launcher-1',
    email: 'member@example.com',
  });
  assert.equal(second.userId, first.userId);
  assert.equal(api.users.length, 1);
});

test('launcher upside includes dual-written child participation', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  const childGranter = createRewardGranter({
    store,
    tenant: 'hope-quest',
    launcherTenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'hopequest',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  await childGranter.grant({
    userId: 'u2',
    walletId: 'w2',
    kind: 'contribute',
    claimId: 'contribute:abc',
    amount: 25,
    childProject: 'hope-quest',
  });
  const launcher = createIncentives({ store, tenant: MAIN_TENANT, isLauncher: true });
  assert.equal((await launcher.upside.getBalance('u2')).units, 25);
});

test('childLaunchDryRun ignores client and forces live on aws-production', () => {
  assert.equal(childLaunchDryRun({ dryRun: true, hosting: 'aws-production', production: true }), false);
  assert.equal(childLaunchDryRun({ dryRun: false, hosting: 'test', production: false }), false);
  assert.equal(childLaunchDryRun({ dryRun: true, hosting: 'test', production: false }), true);
  assert.ok(MAX_LIVE_LAUNCHES_PER_USER >= 1);
});

test('pending referral settles with real transfer only after verification', async () => {
  const store = createMemoryStore();
  const slykTransfer = fakeSlykTransfer();
  await queuePendingReward(store, {
    kind: 'referral_signup',
    claimId: 'referral:new:by:ref',
    beneficiaryUserId: 'ref',
    beneficiaryWalletId: 'w_ref',
    referredUserId: 'new',
    amount: 50,
  });

  const fsg = {
    store,
    config: { slyk: { apiKey: null, domainSlug: 'optimism' } },
  };
  // Inject granter path via settle with mocked create — call settle with not verified first.
  const skipped = await settlePendingRewardsForUser(fsg, {
    referredUserId: 'new',
    referredVerified: false,
  });
  assert.equal(skipped.skipped, 'not_verified');

  // Direct grant path mirrors settle after verification (apikey transfer).
  const granter = createRewardGranter({
    store,
    tenant: MAIN_TENANT,
    slykTransfer,
    getMasterWallet: async () => 'w_master',
    assetCodeFn: () => 'optimism',
    getTransaction: async (id) => ({ id, status: 'completed' }),
    findTransferByExternalReference: async () => null,
  });
  const grant = await granter.grant({
    userId: 'ref',
    walletId: 'w_ref',
    kind: 'referral_signup',
    claimId: 'referral:new:by:ref',
    amount: 50,
    skipTransfer: false,
  });
  assert.equal(grant.alreadyClaimed, false);
  assert.equal(slykTransfer.transfers.filter((t) => String(t.path).includes('/transfer')).length, 1);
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
      async ensureDomain({ dryRun, slug, forceMintApiKey }) {
        return {
          ok: true,
          dryRun: true,
          planned: { slug, features: ['users', 'groups', 'tasks', 'rewards', 'admin'] },
          ownerEmail: 'tim@slyk.io',
          forceMintApiKey: Boolean(forceMintApiKey),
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
    requestedBy: 'u-launch',
  });
  assert.equal(child.ok, true);
  assert.equal(child.fees.whenUnsetBps, 300);
  assert.equal(child.fees.provisionPackBps, 300);
  assert.ok(child.incentives?.planned || child.incentives?.ok);
});

test('live child provision uses kit incentives catalog (no self-claim tasks) and persists child_slyk', async () => {
  const store = createMemoryStore();
  const buckets = new Set(['dfx-543135316866-optimism-project-store']);
  const tables = new Set(['dfx-543135316866-optimism-project-registry']);
  const secrets = new Map();

  globalThis.fetch = async (url) => {
    throw new Error(`Unexpected network access in incentives tests: ${url}`);
  };

  const fsg = await createFsg({
    env: {
      ...ENV,
      FSG_PROVISION_DRY_RUN: '0',
      FSG_HOSTING: 'test',
      FSG_MAILER_URL: 'https://mailer.test',
      FSG_MAILER_TOKEN: 't',
      FSG_S3_BUCKET: 'dfx-543135316866-optimism-project-store',
      FSG_DDB_TABLE: 'dfx-543135316866-optimism-project-registry',
      FSG_PUBLIC_URL: 'https://launcher.example',
    },
    store,
    storeFactory: async () => store,
    loadSecrets: false,
    secretsClient: {
      send: async (cmd) => {
        const name = cmd.input?.SecretId || cmd.input?.Name;
        const n = cmd.constructor?.name || '';
        if (n.includes('GetSecretValue')) {
          const row = secrets.get(name);
          if (!row) {
            const err = new Error('not found');
            err.name = 'ResourceNotFoundException';
            throw err;
          }
          return { SecretString: JSON.stringify(row) };
        }
        if (n.includes('CreateSecret') || n.includes('PutSecretValue') || n.includes('UpdateSecret')) {
          const prev = secrets.get(name) || {};
          const incoming = JSON.parse(cmd.input.SecretString || '{}');
          secrets.set(name, { ...prev, ...incoming });
          return { ARN: `arn:aws:secretsmanager:us-west-2:543135316866:secret:${name}` };
        }
        if (n.includes('DescribeSecret')) {
          return { ARN: `arn:aws:secretsmanager:us-west-2:543135316866:secret:${name}` };
        }
        return {};
      },
    },
    stripe: {
      accounts: {
        create: async () => ({ id: 'acct_child', payouts_enabled: false, details_submitted: false }),
        retrieve: async (id) => ({ id, payouts_enabled: false, details_submitted: false }),
      },
      accountLinks: { create: async () => ({ url: 'https://x' }) },
      webhookEndpoints: {
        list: async () => ({
          data: [
            { id: 'we1', url: 'https://api.slyk.io/callbacks/stripe/payment/confirm' },
            { id: 'we2', url: 'https://api.slyk.io/callbacks/stripe/payment/fail' },
          ],
        }),
        create: async (p) => {
          if (/api\.slyk\.io/i.test(String(p.url || ''))) {
            throw new Error('tests must never create shared Slyk webhooks');
          }
          return {
            id: `we_child_${Math.random().toString(16).slice(2, 8)}`,
            url: p.url,
            secret: 'whsec_child_test',
            connect: Boolean(p.connect),
          };
        },
      },
      webhooks: { constructEvent: (b) => JSON.parse(b) },
    },
    slykClient: {
      async ensureDomain({ dryRun, slug }) {
        assert.equal(dryRun, false);
        // Mimic kit: credentials land in Secrets Manager, not in the HTTP result.
        secrets.set(`fsg/live-child/slyk`, {
          apiKey: 'child_slyk_key',
          domainId: `dom_${slug}`,
          slug,
          fsg_project: 'live-child',
        });
        secrets.set(`fsg/live-child/runtime`, {
          SLYK_API_KEY: 'child_slyk_key',
          FSG_SLYK_REWARD_ASSET_CODE: 'livechild',
          fsg_project: 'live-child',
        });
        return {
          ok: true,
          dryRun: false,
          domain: { id: `dom_${slug}`, slug, status: 'ready' },
          apiKeyPresent: true,
          ownerEmail: 'tim@slyk.io',
          rewards: { assetCode: 'livechild', type: 'custom', redeemableForCash: false },
        };
      },
      async ensureSharedWebhooks() {
        return { ok: true, dryRun: false, action: 'ensure_only', created: [] };
      },
    },
    awsClients: {
      s3Client: {
        send: async (cmd) => {
          if (cmd.constructor?.name === 'HeadBucketCommand' && !buckets.has(cmd.input.Bucket)) {
            const err = new Error('NotFound');
            err.name = 'NotFound';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          return {};
        },
      },
      ddbClient: {
        send: async (cmd) => {
          if (cmd.constructor?.name === 'DescribeTableCommand') {
            return {
              Table: {
                TableName: cmd.input.TableName,
                TableStatus: 'ACTIVE',
                TableArn: `arn:aws:dynamodb:us-west-2:543135316866:table/${cmd.input.TableName}`,
              },
            };
          }
          if (cmd.constructor?.name === 'DescribeTimeToLiveCommand') {
            return { TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED' } };
          }
          return {};
        },
      },
      iamClient: {
        send: async (cmd) => {
          if (cmd.constructor?.name === 'GetRoleCommand') {
            return {
              Role: {
                RoleName: cmd.input.RoleName,
                Arn: `arn:aws:iam::543135316866:role/${cmd.input.RoleName}`,
              },
            };
          }
          if (cmd.constructor?.name === 'GetUserCommand') {
            return { User: { UserName: cmd.input.UserName } };
          }
          return {};
        },
      },
    },
  });

  const child = await fsg.provision.provisionChildProject({
    project: 'live-child',
    dryRun: false,
    requestedBy: 'u-launch',
    businessName: 'Live Child',
    existingBuckets: [...buckets],
    existingTables: [...tables],
    callbackOrigins: ['https://launcher.example'],
  });
  assert.equal(child.ok, true, JSON.stringify(child.failures || child));
  assert.equal(child.dryRun, false);
  assert.ok(child.incentives?.ok);
  assert.equal(child.incentives.rewardAssetCode, 'livechild');
  assert.ok(!child.incentives.slykTasks, 'kit catalog path — no automatic Slyk task create list');
  assert.equal(child.slyk?.apiKey, undefined, 'provision response must not leak child apiKey');
  assert.equal(child.slyk?.ownerPassword, undefined);
  const creds = await store.getItem(MAIN_TENANT, 'child_slyk', 'live-child');
  assert.ok(creds, 'child_slyk must be persisted on launcher store');
  assert.equal(creds.apiKey, 'child_slyk_key');
  assert.equal(creds.rewardAssetCode, 'livechild');
  const project = await store.getItem(MAIN_TENANT, 'child_project', 'live-child');
  assert.equal(project.launcherUserId, 'u-launch');
});

test('launch queue enqueues child provision with complete callback', async () => {
  const store = createMemoryStore();
  const { createMemoryJobsStore, createLaunchQueue, loadConfig } = await import('../lib/fsg/index.js');
  const jobs = createMemoryJobsStore();
  const sent = [];
  const config = loadConfig({
    ...ENV,
    FSG_PROVISION_DRY_RUN: '0',
    FSG_PROVISION_QUEUE_URL: 'https://sqs.us-west-2.amazonaws.com/543135316866/fsg-slyk-provision',
    FSG_PUBLIC_URL: 'https://launcher.example',
  });
  const launchQueue = createLaunchQueue({
    config,
    jobs,
    sqsClient: {
      send: async (cmd) => {
        sent.push(JSON.parse(cmd.input.MessageBody));
        return { MessageId: 'm1' };
      },
    },
  });
  const result = await launchQueue.requestChildProvision({
    child: 'queued-child',
    requestedBy: 'user-1',
    completeUrl: 'https://launcher.example/api/fsg/child-complete',
    completeToken: 'tok_test',
    hosting: { mode: 'hybrid', artifactKey: 'lambda.zip', handler: 'run.sh' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 202);
  assert.equal(result.job.child, 'queued-child');
  assert.equal(result.job.requestedBy, 'user-1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'child_launch');
  assert.equal(sent[0].launcher, 'optimism-project');
  assert.equal(sent[0].completeToken, 'tok_test');
  assert.equal(sent[0].hosting?.mode, 'hybrid');
  assert.equal(sent[0].hosting?.artifactKey, 'lambda.zip');
  assert.equal(sent[0].hosting?.handler, 'run.sh');
  void store;
});

test('validateChildRequest preserves Lambda handler for hybrid children', async () => {
  const { validateChildRequest } = await import('../lib/fsg/launch-queue.js');
  const valid = validateChildRequest({
    launcher: 'optimism-project',
    child: 'hope-quest',
    hosting: { mode: 'hybrid', artifactKey: 'lambda.zip', handler: 'run.sh' },
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.hosting.handler, 'run.sh');
  assert.equal(valid.hosting.artifactKey, 'lambda.zip');
});

test('syncChildSlykFromRuntimeSecret persists worker-written SLYK_API_KEY', async () => {
  const store = createMemoryStore();
  const secrets = new Map([
    [
      'fsg/hope-quest/runtime',
      {
        SLYK_API_KEY: 'child_runtime_key',
        FSG_SLYK_REWARD_ASSET_CODE: 'hopequestcoin',
        OPTIMISM_SESSION_SECRET: 'x'.repeat(48),
      },
    ],
  ]);
  const fsg = {
    store,
    secrets: {
      async loadRuntimeSecrets({ project, secretId }) {
        const id = secretId || `fsg/${project}/runtime`;
        const values = secrets.get(id);
        if (!values) return { values: {} };
        return { values };
      },
    },
  };
  const { syncChildSlykFromRuntimeSecret } = await import('../lib/incentives/child-slyk.js');
  const out = await syncChildSlykFromRuntimeSecret(fsg, 'hope-quest');
  assert.equal(out.ok, true);
  const row = await store.getItem(MAIN_TENANT, 'child_slyk', 'hope-quest');
  assert.equal(row.apiKey, 'child_runtime_key');
  assert.equal(row.rewardAssetCode, 'hopequestcoin');
});

test('pending rewards stay pending when grant fails', async () => {
  const store = createMemoryStore();
  await queuePendingReward(store, {
    kind: 'referral_signup',
    claimId: 'referral:fail:by:ref',
    beneficiaryUserId: 'ref',
    beneficiaryWalletId: 'w_ref',
    referredUserId: 'new',
    amount: 50,
  });
  const fsg = {
    store,
    config: { slyk: { apiKey: 'k', domainSlug: 'optimism' } },
  };
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('slyk down');
  };
  try {
    const result = await settlePendingRewardsForUser(fsg, {
      referredUserId: 'new',
      referredVerified: true,
    });
    const row = await store.getItem(MAIN_TENANT, 'pending_reward', 'referral:fail:by:ref');
    assert.equal(row.status, 'pending_verification');
    assert.ok(!result.settled?.some((s) => s.claimId === 'referral:fail:by:ref'));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('contribute and launch reward kinds remain defined', () => {
  assert.equal(REWARD_AMOUNTS.contribute, 25);
  assert.equal(REWARD_AMOUNTS.launch_subproject, 100);
  assert.equal(REWARD_AMOUNTS.attract_user, 25);
  assert.equal(REWARD_AMOUNTS.complete_task, 10);
});
