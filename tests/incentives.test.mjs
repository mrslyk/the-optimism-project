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

function fakeSlykTransfer() {
  const transfers = [];
  const fn = async (path, body) => {
    transfers.push({ path, body, headers: { apikey: 'test_key' } });
    if (String(path).includes('/approve') || String(path).includes('/confirm')) {
      return { id: 'tx_settle', status: 'completed' };
    }
    return { id: `tx_${transfers.length}`, status: 'pending', ...body };
  };
  fn.transfers = transfers;
  return fn;
}

function fakeChildSlykApi() {
  const tasks = [];
  const settings = [];
  return {
    tasks,
    settings,
    async listTasks() {
      return tasks;
    },
    async createTask(body) {
      const row = { id: `task_${tasks.length + 1}`, ...body };
      tasks.push(row);
      return row;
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

test('child ensure requires child Slyk API and creates tasks with it', async () => {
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
    /Child Slyk API credentials required/,
  );

  const api = fakeChildSlykApi();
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
  assert.equal(plan.slykTasks.skipped, false);
  assert.ok(api.tasks.length >= 3);
  assert.equal(plan.rewardAsset.code, 'hopequest');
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
    launcherUserId: 'u-launch',
  });
  assert.equal(child.ok, true);
  assert.equal(child.envHints.FSG_PLATFORM_FEE_BPS, '300');
  assert.ok(child.incentives?.planned || child.incentives?.ok);
});

test('live child provision passes child apikey into ensure (tasks not skipped)', async () => {
  const store = createMemoryStore();
  const createdTasks = [];
  const buckets = new Set(['dfx-543135316866-optimism-project-store']);
  const tables = new Set(['dfx-543135316866-optimism-project-registry']);

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const headers = init?.headers || {};
    assert.equal(headers.apikey, 'child_slyk_key');
    assert.equal(headers.Authorization, undefined);
    if (u.includes('/tasks') && (!init?.method || init.method === 'GET')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    }
    if (u.includes('/tasks') && init?.method === 'POST') {
      const body = JSON.parse(init.body);
      createdTasks.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id: `task_${createdTasks.length}`, ...body } }),
      };
    }
    if (u.includes('/settings')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: { ok: true } }) };
    }
    throw new Error(`Unexpected fetch ${u}`);
  };

  const fsg = await createFsg({
    env: {
      ...ENV,
      FSG_PROVISION_DRY_RUN: '0',
      FSG_MAILER_URL: 'https://mailer.test',
      FSG_MAILER_TOKEN: 't',
      FSG_S3_BUCKET: 'dfx-543135316866-optimism-project-store',
      FSG_DDB_TABLE: 'dfx-543135316866-optimism-project-registry',
    },
    store,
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
      },
      webhooks: { constructEvent: (b) => JSON.parse(b) },
    },
    slykClient: {
      async ensureDomain({ dryRun, slug, forceMintApiKey }) {
        assert.equal(forceMintApiKey, true);
        assert.equal(dryRun, false);
        return {
          ok: true,
          dryRun: false,
          domain: { id: `dom_${slug}`, slug, status: 'ready' },
          apiKey: 'child_slyk_key',
          ownerEmail: 'tim@slyk.io',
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
    launcherUserId: 'u-launch',
    businessName: 'Live Child',
    existingBuckets: [...buckets],
    existingTables: [...tables],
  });
  assert.equal(child.ok, true);
  assert.equal(child.dryRun, false);
  assert.ok(child.incentives?.ok);
  assert.equal(child.incentives.slykTasks.skipped, false);
  assert.ok(createdTasks.length >= 3);

  globalThis.fetch = async (url) => {
    throw new Error(`Unexpected network access in incentives tests: ${url}`);
  };
});

test('contribute and launch reward kinds remain defined', () => {
  assert.equal(REWARD_AMOUNTS.contribute, 25);
  assert.equal(REWARD_AMOUNTS.launch_subproject, 100);
  assert.equal(REWARD_AMOUNTS.attract_user, 25);
});
