/**
 * Optimism FSG wiring tests — fakes only (no live AWS / Stripe / Slyk / email).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createFsg,
  createMemoryStore,
  FsgConfigError,
  loadConfig,
  FEATURES,
  assertFeatureEnabled,
  FeatureDisabledError,
  SLYKPAY_PLATFORM_ACCOUNT,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  resolveAwsResources,
  MAIN_TENANT,
  assertCashCurrency,
} from '../lib/fsg/index.js';
import { planOptimismHosting, OPTIMISM_HOSTING } from '../lib/fsg-hosting.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function transferCreates(stripe) {
  return (stripe.calls.transfers || []).filter((c) => !c.action && c.p);
}

function fakeStripe({
  failTransfers = false,
  retrievePayoutsEnabled = true,
  allowConnectWebhook = false,
  connectApproved = true,
} = {}) {
  const calls = {
    sessions: [],
    accounts: [],
    retrieves: [],
    transfers: [],
    reversals: [],
    links: [],
    webhooks: [],
  };
  const existingWebhooks = [
    { id: 'we_shared_ok', url: 'https://api.slyk.io/callbacks/stripe/payment/confirm', enabled_events: ['payment_intent.succeeded'] },
    { id: 'we_shared_fail', url: 'https://api.slyk.io/callbacks/stripe/payment/fail', enabled_events: ['payment_intent.payment_failed'] },
  ];
  const accountsById = new Map();
  const transferRecords = [];
  return {
    calls,
    accountsById,
    transferRecords,
    checkout: {
      sessions: {
        create: async (p) => {
          calls.sessions.push(p);
          return { id: `cs_test_${calls.sessions.length}`, url: `https://checkout.test/${calls.sessions.length}` };
        },
      },
    },
    accounts: {
      create: async (p) => {
        calls.accounts.push(p);
        const acct = {
          id: `acct_${calls.accounts.length}`,
          payouts_enabled: false,
          details_submitted: false,
        };
        accountsById.set(acct.id, acct);
        return acct;
      },
      retrieve: async (id) => {
        calls.retrieves.push(id);
        const known = accountsById.get(id);
        return {
          id,
          payouts_enabled: known ? Boolean(known.payouts_enabled) : Boolean(retrievePayoutsEnabled),
          details_submitted: known ? Boolean(known.details_submitted) : true,
        };
      },
      createLoginLink: async () => ({ url: 'https://connect.test/login' }),
    },
    accountLinks: {
      create: async (p) => {
        calls.links.push(p);
        return { url: 'https://connect.test/onboard' };
      },
    },
    transfers: {
      create: async (p, opts) => {
        calls.transfers.push({ p, opts });
        if (failTransfers) throw new Error('insufficient platform balance');
        // Honor idempotency — same key returns the same transfer (crash recovery).
        if (opts?.idempotencyKey) {
          const prior = transferRecords.find((t) => t._idempotencyKey === opts.idempotencyKey);
          if (prior) return prior;
        }
        const created = {
          id: `tr_${transferRecords.length + 1}`,
          amount: p.amount,
          currency: p.currency,
          destination: p.destination,
          transfer_group: p.transfer_group,
          metadata: p.metadata || {},
          reversed: false,
          amount_reversed: 0,
          _idempotencyKey: opts?.idempotencyKey || null,
        };
        transferRecords.push(created);
        return created;
      },
      list: async (params = {}) => {
        calls.transfers.push({ action: 'list', ...params });
        const data = transferRecords.filter((t) => {
          if (params.transfer_group && t.transfer_group !== params.transfer_group) return false;
          return true;
        });
        return { data };
      },
      createReversal: async (id, p, opts) => {
        calls.reversals.push({ id, p, opts });
        const tr = transferRecords.find((t) => t.id === id);
        if (tr) {
          tr.reversed = true;
          tr.amount_reversed = tr.amount;
        }
        return { id: `trr_${calls.reversals.length}` };
      },
    },
    webhookEndpoints: {
      list: async () => {
        calls.webhooks.push({ action: 'list' });
        return { data: existingWebhooks };
      },
      create: async (p) => {
        calls.webhooks.push({ action: 'create', ...p });
        // Shared Slyk platform webhooks must never be created from tests.
        if (/api\.slyk\.io\/callbacks\/stripe/i.test(String(p.url || ''))) {
          throw new Error('tests must never create shared Slyk webhooks');
        }
        if (p.connect) {
          if (!connectApproved) {
            const err = new Error('Connect is not enabled on this account');
            err.code = 'connect_not_enabled';
            throw err;
          }
          if (!allowConnectWebhook) {
            throw new Error('tests must opt into Connect webhook create');
          }
        }
        const created = {
          id: p.connect ? `we_connect_${calls.webhooks.length}` : `we_proj_${calls.webhooks.length}`,
          url: p.url,
          secret: p.connect
            ? `whsec_connect_${calls.webhooks.length}`
            : `whsec_proj_${calls.webhooks.length}`,
          connect: Boolean(p.connect),
        };
        existingWebhooks.push({
          id: created.id,
          url: p.url,
          connect: Boolean(p.connect),
          enabled_events: p.enabled_events || [],
        });
        return created;
      },
    },
    webhooks: { constructEvent: (body) => JSON.parse(body) },
  };
}

function fakeMailer() {
  const sent = [];
  return {
    sent,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      sent.push({ url: String(url), method: init?.method || 'GET', body, headers: init?.headers || {} });
      return { ok: true, status: 200, json: async () => ({ ok: true, messageId: `m${sent.length}` }) };
    },
  };
}

function fakeSlyk() {
  const calls = [];
  return {
    calls,
    async ensureDomain({ project: proj, slug, name, dryRun } = {}) {
      const tenant = slug || proj || 'optimism';
      calls.push({ op: 'ensureDomain', slug: tenant, project: proj, name, dryRun });
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          ownerEmail: 'tim@slyk.io',
          planned: {
            slug: tenant === 'optimism-project' ? 'optimism' : tenant,
            name: name || tenant,
            ownerEmail: 'tim@slyk.io',
            sendInvite: false,
            sendConfirmation: false,
            sendNotification: false,
            features: ['users', 'groups', 'tasks', 'rewards', 'admin'],
          },
        };
      }
      return {
        ok: true,
        dryRun: false,
        domain: {
          id: `dom_${tenant}`,
          slug: tenant === 'optimism-project' ? 'optimism' : tenant,
          status: 'ready',
        },
        ownerEmail: 'tim@slyk.io',
        apiKeyPresent: true,
        rewards: { assetCode: 'optimism', type: 'custom', redeemableForCash: false },
        // Raw apiKey is not returned by the kit; credentials live in Secrets Manager.
        steps: ['create', 'initialize', 'suppress_notifications', 'setup', 'api_key'],
      };
    },
    async ensureSharedWebhooks({ dryRun } = {}) {
      calls.push({ op: 'ensureSharedWebhooks', dryRun });
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        action: 'ensure_only',
        created: [],
        note: 'Shared Slyk webhooks are never deleted or recreated.',
      };
    },
  };
}

/** Injected AWS SDK clients — never open real AWS from tests. */
function fakeAwsClients({
  existingBuckets = ['dfx-543135316866-optimism-project-store'],
  existingTables = ['dfx-543135316866-optimism-project-registry'],
  existingUsers = ['dfx-product-optimism-project'],
  existingRoles = ['fsg-optimism-project-runtime'],
} = {}) {
  const buckets = new Set(existingBuckets);
  const tables = new Set(existingTables);
  const users = new Set(existingUsers);
  const roles = new Set(existingRoles);
  return {
    s3Client: {
      send: async (cmd) => {
        const name = cmd.constructor?.name || 'Cmd';
        if (name === 'HeadBucketCommand') {
          if (!buckets.has(cmd.input.Bucket)) {
            const err = new Error('NotFound');
            err.name = 'NotFound';
            err.$metadata = { httpStatusCode: 404 };
            throw err;
          }
          return {};
        }
        if (name === 'CreateBucketCommand') {
          buckets.add(cmd.input.Bucket);
          return {};
        }
        return {};
      },
    },
    ddbClient: {
      send: async (cmd) => {
        const name = cmd.constructor?.name || 'Cmd';
        if (name === 'DescribeTableCommand') {
          if (!tables.has(cmd.input.TableName)) {
            const err = new Error('not found');
            err.name = 'ResourceNotFoundException';
            throw err;
          }
          return {
            Table: {
              TableName: cmd.input.TableName,
              TableStatus: 'ACTIVE',
              TableArn: `arn:aws:dynamodb:us-west-2:543135316866:table/${cmd.input.TableName}`,
            },
          };
        }
        if (name === 'CreateTableCommand') {
          tables.add(cmd.input.TableName);
          return {};
        }
        if (name === 'DescribeTimeToLiveCommand') {
          return { TimeToLiveDescription: { TimeToLiveStatus: 'ENABLED' } };
        }
        return {};
      },
    },
    iamClient: {
      send: async (cmd) => {
        const name = cmd.constructor?.name || 'Cmd';
        if (name === 'GetUserCommand') {
          if (!users.has(cmd.input.UserName)) {
            const err = new Error('missing');
            err.name = 'NoSuchEntityException';
            throw err;
          }
          return { User: { UserName: cmd.input.UserName } };
        }
        if (name === 'CreateUserCommand') {
          users.add(cmd.input.UserName);
          return { User: { UserName: cmd.input.UserName } };
        }
        if (name === 'GetRoleCommand') {
          if (!roles.has(cmd.input.RoleName)) {
            const err = new Error('missing');
            err.name = 'NoSuchEntityException';
            throw err;
          }
          return {
            Role: {
              RoleName: cmd.input.RoleName,
              Arn: `arn:aws:iam::543135316866:role/${cmd.input.RoleName}`,
            },
          };
        }
        if (name === 'CreateRoleCommand') {
          roles.add(cmd.input.RoleName);
          return {
            Role: {
              RoleName: cmd.input.RoleName,
              Arn: `arn:aws:iam::543135316866:role/${cmd.input.RoleName}`,
            },
          };
        }
        return {};
      },
    },
  };
}

const ENV = {
  FSG_PROJECT: 'optimism-project',
  FSG_LAUNCHER: 'optimism-project',
  FSG_HOSTING: 'test',
  FSG_STORE: 'memory',
  FSG_SLYK_DOMAIN_SLUG: 'optimism',
  FSG_SLYK_OWNER_EMAIL: 'tim@slyk.io',
  FSG_STRIPE_PLATFORM_ACCOUNT: 'acct_1FUya9IaVtodKh2s',
  FSG_STRIPE_PROVIDER: 'slykpay',
  FSG_MAILER_URL: 'https://mailer.test',
  FSG_MAILER_TOKEN: 'mailer-test-token',
  FSG_MAILER_FROM_EMAIL: 'hello@optimism.test',
  FSG_S3_BUCKET: 'dfx-543135316866-optimism-project-store',
  FSG_DDB_TABLE: 'dfx-543135316866-optimism-project-registry',
  FSG_AWS_REGION: 'us-west-2',
  FSG_PROVISION_DRY_RUN: '0',
  FSG_STRIPE_DRY_RUN: '0',
};

function fakeSecretsClient(seed = {}) {
  const secrets = new Map(Object.entries(seed));
  return {
    secrets,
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
        return { SecretString: typeof row === 'string' ? row : JSON.stringify(row) };
      }
      if (n.includes('CreateSecret') || n.includes('PutSecretValue') || n.includes('UpdateSecret')) {
        const prev = secrets.get(name) || {};
        const incoming = JSON.parse(cmd.input.SecretString || '{}');
        secrets.set(name, { ...(typeof prev === 'object' ? prev : {}), ...incoming });
        return { ARN: `arn:aws:secretsmanager:us-west-2:543135316866:secret:${name}` };
      }
      if (n.includes('DescribeSecret')) {
        return { ARN: `arn:aws:secretsmanager:us-west-2:543135316866:secret:${name}` };
      }
      return {};
    },
  };
}

async function kit(opts = {}) {
  const stripe = opts.stripe || fakeStripe(opts);
  const mailer = fakeMailer();
  const slykClient = opts.slykClient || fakeSlyk();
  const awsClients = opts.awsClients || fakeAwsClients();
  const secretsClient = opts.secretsClient || fakeSecretsClient();
  const store = opts.store || createMemoryStore();
  const fsg = await createFsg({
    env: { ...ENV, ...(opts.env || {}) },
    store,
    storeFactory: opts.storeFactory || (async () => store),
    stripe,
    fetchImpl: mailer.fetchImpl,
    slykClient,
    awsClients,
    secretsClient,
    loadSecrets: false,
  });
  return { fsg, stripe, mailer, slykClient, awsClients, secretsClient, store };
}

test('vendored kit pin is fsg-kit de9e9ca', () => {
  const version = readFileSync(join(ROOT, 'lib/fsg/VERSION'), 'utf8').trim();
  assert.equal(version, 'de9e9ca');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.fsgKit.commit, version);
  assert.equal(pkg.fsgKit.slykTenant, 'optimism.slyk.io');
});

test('Optimism defaults to SlykPay marketplace under FSG with unset fee = 300 bps', () => {
  const c = loadConfig({ FSG_PROJECT: 'optimism-project', FSG_SLYK_DOMAIN_SLUG: 'optimism' });
  assert.equal(c.stripe.platformAccountId, SLYKPAY_PLATFORM_ACCOUNT);
  assert.equal(c.stripe.chargeMode, 'marketplace');
  assert.equal(c.stripe.platformFeeBps, PLATFORM_FEE_BPS_WHEN_UNSET);
  assert.equal(PLATFORM_FEE_BPS_WHEN_UNSET, 300);
  assert.equal(PLATFORM_FEE_BPS_IN_PROVISION_PACKS, 300);
  assert.equal(c.slyk.ownerEmail, 'tim@slyk.io');
  assert.equal(c.slyk.domainSlug, 'optimism');
  assert.equal(c.aws.region, 'us-west-2');
});

test('AWS catalog resolves optimism-project store/registry/role (Slyk stays optimism)', () => {
  const plan = resolveAwsResources({ project: 'optimism-project' });
  assert.equal(plan.bucket, 'dfx-543135316866-optimism-project-store');
  assert.equal(plan.table, 'dfx-543135316866-optimism-project-registry');
  assert.equal(plan.region, 'us-west-2');
  assert.equal(plan.roleName, 'fsg-optimism-project-runtime');
  assert.equal(plan.tenant, 'optimism');
  assert.equal(plan.reused.fromCatalog, true);
  const alias = resolveAwsResources({ project: 'optimism' });
  assert.equal(alias.bucket, plan.bucket);
  assert.equal(alias.table, plan.table);
  assert.equal(alias.roleName, plan.roleName);
});

test('HTTPS hosting plan covers private S3, CloudFront, Lambda, API Gateway, Secrets Manager', () => {
  const plan = planOptimismHosting({ dryRun: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.project, 'optimism-project');
  assert.equal(plan.slyk.domain, 'optimism');
  assert.equal(plan.slyk.origin, 'https://optimism.slyk.io');
  assert.equal(plan.slyk.sendInvite, false);
  assert.equal(plan.aws.dataBucket, OPTIMISM_HOSTING.dataBucket);
  assert.equal(plan.aws.siteBucket, OPTIMISM_HOSTING.siteBucket);
  assert.equal(plan.aws.runtimeRole, 'fsg-optimism-project-runtime');
  assert.equal(plan.https.cloudFront.viewerProtocolPolicy, 'redirect-to-https');
  assert.equal(plan.https.cloudFront.customErrorResponses, 'none');
  assert.ok(plan.https.cloudFront.origins.some((o) => o.type === 's3-oac'));
  assert.ok(plan.https.cloudFront.origins.some((o) => o.type === 'http-api'));
  assert.equal(plan.https.lambda.runtime, 'nodejs22.x');
  assert.equal(plan.https.secretsManager.name, 'fsg/optimism-project/runtime');
  assert.equal(plan.features.slykRaise, 'Requires approval');
  assert.equal(plan.features.rewardCoinsRedeemable, false);
  assert.equal(plan.features.netlifyDeployPreviews, false);
  assert.equal(plan.features.longLivedAccessKeys, false);
});

test('production rejects test Stripe keys and memory store', async () => {
  await assert.rejects(
    createFsg({
      env: {
        FSG_PROJECT: 'optimism-project',
        NODE_ENV: 'production',
        FSG_HOSTING: 'aws-production',
        STRIPE_SECRET_KEY: 'sk_test_x',
        FSG_STORE: 'memory',
      },
      store: createMemoryStore(),
      stripe: null,
    }),
    /live Stripe keys|Memory storage/,
  );
});

test('production with instance role does not require long-lived access keys', () => {
  const c = loadConfig({
    FSG_PROJECT: 'optimism-project',
    FSG_AWS_USE_INSTANCE_ROLE: '1',
    FSG_S3_BUCKET: 'dfx-543135316866-optimism-project-store',
    FSG_DDB_TABLE: 'dfx-543135316866-optimism-project-registry',
    AWS_LAMBDA_FUNCTION_NAME: 'optimism-project-app',
  });
  // Kit uses the default credential chain (Lambda role); access keys stay empty.
  assert.equal(c.aws.accessKeyId, '');
  assert.equal(c.aws.secretAccessKey, '');
  assert.equal(c.onLambda, true);
});

test('marketplace donation charges platform (no destination) and works without Express', async () => {
  const { fsg, stripe } = await kit();
  await fsg.payments.createCheckout({
    tenant: MAIN_TENANT,
    kind: 'donation',
    amountCents: 2500,
    name: 'Support Optimism',
    successUrl: 'https://optimism.test/ok',
    cancelUrl: 'https://optimism.test/no',
    metadata: { app: 'optimism' },
  });
  const donation = stripe.calls.sessions[0];
  assert.equal(donation.submit_type, 'donate');
  assert.equal(donation.payment_intent_data.transfer_data, undefined);
  assert.equal(donation.metadata.fsg_project, 'optimism-project');
  assert.equal(donation.metadata.fsg_tenant, MAIN_TENANT);
  assert.equal(donation.metadata.fsg_launcher, 'optimism-project');
  assert.equal(donation.metadata.fsg_platform_account, SLYKPAY_PLATFORM_ACCOUNT);
  assert.equal(donation.metadata.fsg_charge_mode, 'marketplace');
  assert.equal((await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_test_1')).routedTo, 'platform');
});

test('paid marketplace purchase transfers remainder when Express is ready', async () => {
  const { fsg, stripe } = await kit({ env: { ...ENV, FSG_PLATFORM_FEE_BPS: '500' } });
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_optimism',
    payoutsEnabled: true,
  });
  await fsg.payments.createCheckout({
    tenant: MAIN_TENANT,
    kind: 'purchase',
    amountCents: 10000,
    name: 'Optimism support',
    successUrl: 'https://optimism.test/ok',
    cancelUrl: 'https://optimism.test/no',
  });
  assert.equal(stripe.calls.sessions[0].metadata.fsg_platform_fee_cents, '500');
  assert.equal(stripe.calls.sessions[0].metadata.fsg_transfer_cents, '9500');

  const meta = {
    fsg_project: 'optimism-project',
    fsg_tenant: MAIN_TENANT,
    fsg_kind: 'purchase',
    fsg_launcher: 'optimism-project',
    fsg_project_account: 'acct_optimism',
    fsg_platform_fee_cents: '500',
    fsg_transfer_cents: '9500',
  };
  const result = await fsg.payments.handleEvent({
    id: 'evt_paid',
    type: 'checkout.session.completed',
    created: 1_790_000_000,
    data: {
      object: {
        id: 'cs_test_1',
        payment_status: 'paid',
        amount_total: 10000,
        currency: 'usd',
        payment_intent: 'pi_1',
        metadata: meta,
      },
    },
  });
  assert.equal(result.action, 'payment_recorded');
  assert.equal(transferCreates(stripe).length, 1);
  assert.equal(transferCreates(stripe)[0].p.destination, 'acct_optimism');
  assert.equal(transferCreates(stripe)[0].p.amount, 9500);
});

test('account.updated settles transferPending payments once Express is payouts-ready', async () => {
  const { fsg, stripe } = await kit({ env: { ...ENV, FSG_PLATFORM_FEE_BPS: '500' } });

  // Payment taken before any Express account existed.
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_pending_1', {
    status: 'paid',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferCents: 1900,
    routedTo: 'platform',
    transferPending: true,
    projectAccountId: null,
    paymentIntent: 'pi_pending_1',
    gsi1pk: 'PAY#cs_pending_1',
    gsi1sk: MAIN_TENANT,
  });

  const result = await fsg.payments.handleEvent({
    id: 'evt_acct_ready',
    type: 'account.updated',
    created: 1_790_000_100,
    data: {
      object: {
        id: 'acct_new_optimism',
        payouts_enabled: true,
        details_submitted: true,
        metadata: { fsg_project: 'optimism-project', fsg_role: 'project' },
      },
    },
  });

  assert.equal(result.action, 'project_account_updated');
  assert.equal(result.settled?.length, 1);
  assert.equal(result.settled[0].sessionId, 'cs_pending_1');
  assert.equal(transferCreates(stripe).length, 1);
  assert.equal(transferCreates(stripe)[0].p.destination, 'acct_new_optimism');
  assert.equal(transferCreates(stripe)[0].p.amount, 1900);

  // Idempotent: second account.updated must not create another transfer.
  const again = await fsg.payments.handleEvent({
    id: 'evt_acct_ready_2',
    type: 'account.updated',
    created: 1_790_000_200,
    data: {
      object: {
        id: 'acct_new_optimism',
        payouts_enabled: true,
        details_submitted: true,
        metadata: { fsg_project: 'optimism-project', fsg_role: 'project' },
      },
    },
  });
  assert.equal(again.action, 'project_account_updated');
  assert.equal(again.settled?.length || 0, 0);
  assert.equal(transferCreates(stripe).length, 1);

  const payment = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_pending_1');
  assert.equal(payment.transferPending, false);
  assert.equal(payment.routedTo, 'project');
  assert.ok(payment.transferId);
});

test('periodic settlePendingTransfers skips refunded and disputed payments', async () => {
  const { fsg, stripe } = await kit({
    env: { ...ENV, FSG_PLATFORM_FEE_BPS: '500' },
    stripe: fakeStripe({ retrievePayoutsEnabled: true }),
  });
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_ready',
    payoutsEnabled: true,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_ok', {
    status: 'paid',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferPending: true,
    routedTo: 'platform',
    paymentIntent: 'pi_ok',
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_refunded', {
    status: 'refunded',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferPending: false,
    settlementBlocked: true,
    refundedCents: 2000,
    paymentIntent: 'pi_refunded',
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_disputed', {
    status: 'disputed',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferPending: false,
    settlementBlocked: true,
    disputeId: 'dp_1',
    paymentIntent: 'pi_disputed',
  });

  const result = await fsg.payments.settlePendingTransfers();
  assert.equal(result.settled.length, 1);
  assert.equal(result.settled[0].sessionId, 'cs_ok');
  assert.equal(transferCreates(stripe).length, 1);
  assert.equal(transferCreates(stripe)[0].p.destination, 'acct_ready');
});

test('runPeriodicSettlement syncs Express readiness from Stripe without stored payoutsEnabled', async () => {
  const stripe = fakeStripe({ retrievePayoutsEnabled: true, allowConnectWebhook: true });
  const { fsg } = await kit({
    env: {
      ...ENV,
      FSG_PLATFORM_FEE_BPS: '500',
      FSG_CLOUDFRONT_DOMAIN: 'd123.cloudfront.net',
    },
    stripe,
  });
  // Profile exists but payoutsEnabled is still false (Connect webhook deferred/missed).
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_live',
    payoutsEnabled: false,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_late', {
    status: 'paid',
    kind: 'donation',
    amountCents: 4000,
    currency: 'usd',
    platformFeeCents: 200,
    transferPending: true,
    routedTo: 'platform',
    paymentIntent: 'pi_late',
  });

  const secrets = [];
  const result = await fsg.payments.runPeriodicSettlement();
  // Force connect webhook path by clearing env and calling ensure with saver.
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  const connect = await fsg.payments.ensureConnectWebhook({
    cloudFrontDomain: 'd123.cloudfront.net',
    saveSecret: async (secret) => {
      secrets.push(secret);
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET = secret;
    },
  });

  assert.equal(stripe.calls.retrieves.includes('acct_live'), true);
  const profile = await fsg.store.getItem(MAIN_TENANT, 'PROJECT', 'profile');
  assert.equal(profile.payoutsEnabled, true);
  assert.equal(result.settled.length, 1);
  assert.equal(result.settled[0].sessionId, 'cs_late');
  assert.equal(connect.created, true);
  assert.equal(connect.secretSaved, true);
  assert.equal(secrets.length, 1);
  assert.match(secrets[0], /^whsec_connect_/);
});

test('runPeriodicSettlement defers Connect webhook when Connect is not approved', async () => {
  const stripe = fakeStripe({ allowConnectWebhook: true, connectApproved: false });
  const { fsg } = await kit({
    env: { ...ENV, FSG_CLOUDFRONT_DOMAIN: 'd123.cloudfront.net' },
    stripe,
  });
  delete process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  const connect = await fsg.payments.ensureConnectWebhook({
    cloudFrontDomain: 'd123.cloudfront.net',
    saveSecret: async () => {
      throw new Error('should not save');
    },
  });
  assert.equal(connect.deferred, true);
  assert.equal(connect.reason, 'connect_not_approved');
});

test('settlement race with dispute reverses the transfer via conditional commit', async () => {
  const stripe = fakeStripe({ retrievePayoutsEnabled: true });
  const { fsg } = await kit({ env: { ...ENV, FSG_PLATFORM_FEE_BPS: '500' }, stripe });
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_race',
    payoutsEnabled: true,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_race', {
    status: 'paid',
    kind: 'donation',
    amountCents: 3000,
    currency: 'usd',
    platformFeeCents: 150,
    transferPending: true,
    routedTo: 'platform',
    paymentIntent: 'pi_race',
  });

  // Claim succeeds, then a dispute lands before the transfer commit.
  const originalCreate = stripe.transfers.create.bind(stripe.transfers);
  stripe.transfers.create = async (p, opts) => {
    const tr = await originalCreate(p, opts);
    await fsg.payments.handleEvent({
      id: 'evt_race_dispute',
      type: 'charge.dispute.created',
      created: 1_790_000_400,
      data: {
        object: {
          id: 'dp_race',
          amount: 3000,
          payment_intent: 'pi_race',
          metadata: { fsg_project: 'optimism-project', fsg_tenant: MAIN_TENANT },
        },
      },
    });
    return tr;
  };

  const settled = await fsg.payments.settlePendingTransfers('acct_race');
  assert.equal(settled.settled.length, 0);
  assert.equal(transferCreates(stripe).length, 1);
  assert.equal(stripe.calls.reversals.length >= 1, true);
  const pay = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_race');
  assert.equal(pay.status, 'disputed');
  assert.equal(pay.settlementBlocked, true);
  assert.equal(pay.transferId == null || pay.transferReversed === true || pay.settling === false, true);
});

test('charge.dispute.created blocks pending settlement and reverses existing transfer', async () => {
  const { fsg, stripe } = await kit();
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_disp', {
    status: 'paid',
    kind: 'donation',
    amountCents: 5000,
    currency: 'usd',
    transferPending: false,
    transferId: 'tr_existing',
    routedTo: 'project',
    paymentIntent: 'pi_disp',
  });
  const result = await fsg.payments.handleEvent({
    id: 'evt_dispute',
    type: 'charge.dispute.created',
    created: 1_790_000_300,
    data: {
      object: {
        id: 'dp_test',
        amount: 5000,
        payment_intent: 'pi_disp',
        metadata: { fsg_project: 'optimism-project', fsg_tenant: MAIN_TENANT },
      },
    },
  });
  assert.equal(result.action, 'charge_disputed');
  assert.equal(stripe.calls.reversals.length, 1);
  assert.equal(stripe.calls.reversals[0].id, 'tr_existing');
  const pay = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_disp');
  assert.equal(pay.status, 'disputed');
  assert.equal(pay.transferPending, false);
  assert.equal(pay.settlementBlocked, true);
});

test('refund recovers transfer by transfer_group when transferId was never stored', async () => {
  const stripe = fakeStripe();
  const { fsg } = await kit({ stripe });
  // Simulate settle crash: Stripe has the transfer, DDB row does not.
  stripe.transferRecords.push({
    id: 'tr_orphan',
    amount: 1900,
    currency: 'usd',
    destination: 'acct_x',
    transfer_group: 'cs_orphan',
    metadata: { fsg_project: 'optimism-project', fsg_session: 'cs_orphan' },
    reversed: false,
    amount_reversed: 0,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_orphan', {
    status: 'paid',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferPending: true,
    settling: true,
    routedTo: 'platform',
    paymentIntent: 'pi_orphan',
  });

  const result = await fsg.payments.handleEvent({
    id: 'evt_refund_orphan',
    type: 'charge.refunded',
    created: 1_790_000_500,
    data: {
      object: {
        id: 'ch_orphan',
        amount: 2000,
        amount_refunded: 2000,
        payment_intent: 'pi_orphan',
        metadata: { fsg_project: 'optimism-project', fsg_tenant: MAIN_TENANT },
      },
    },
  });
  assert.equal(result.action, 'charge_refunded');
  assert.equal(result.transferReversal?.transferId, 'tr_orphan');
  assert.equal(result.transferReversal?.recovered, true);
  assert.equal(stripe.calls.reversals.length, 1);
  assert.equal(stripe.calls.reversals[0].id, 'tr_orphan');
  const pay = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_orphan');
  assert.equal(pay.status, 'refunded');
  assert.equal(pay.transferId, 'tr_orphan');
  assert.equal(pay.transferReversed, true);
});

test('scheduled reconcile reverses orphaned transfer on refunded payment without transferId', async () => {
  const stripe = fakeStripe({ retrievePayoutsEnabled: true });
  const { fsg } = await kit({
    env: { ...ENV, FSG_CLOUDFRONT_DOMAIN: 'd123.cloudfront.net' },
    stripe,
  });
  stripe.transferRecords.push({
    id: 'tr_sched',
    amount: 950,
    currency: 'usd',
    destination: 'acct_sched',
    transfer_group: 'cs_sched',
    metadata: { fsg_project: 'optimism-project', fsg_session: 'cs_sched' },
    reversed: false,
    amount_reversed: 0,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_sched',
    payoutsEnabled: false,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_sched', {
    status: 'refunded',
    kind: 'donation',
    amountCents: 1000,
    currency: 'usd',
    platformFeeCents: 50,
    transferPending: false,
    settlementBlocked: true,
    refundedCents: 1000,
    paymentIntent: 'pi_sched',
  });

  const result = await fsg.payments.reconcileInterruptedTransfers();
  assert.equal(result.length, 1);
  assert.equal(result[0].action, 'reversed');
  assert.equal(result[0].transferId, 'tr_sched');
  assert.equal(result[0].recovered, true);
  assert.equal(stripe.calls.reversals[0].id, 'tr_sched');
  const pay = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_sched');
  assert.equal(pay.transferId, 'tr_sched');
  assert.equal(pay.transferReversed, true);
});

test('settle adopts orphaned Stripe transfer instead of creating a duplicate', async () => {
  const stripe = fakeStripe({ retrievePayoutsEnabled: true });
  const { fsg } = await kit({ env: { ...ENV, FSG_PLATFORM_FEE_BPS: '500' }, stripe });
  stripe.transferRecords.push({
    id: 'tr_adopt',
    amount: 1900,
    currency: 'usd',
    destination: 'acct_adopt',
    transfer_group: 'cs_adopt',
    metadata: { fsg_project: 'optimism-project', fsg_session: 'cs_adopt' },
    reversed: false,
    amount_reversed: 0,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
    stripeAccountId: 'acct_adopt',
    payoutsEnabled: true,
  });
  await fsg.store.putItem(MAIN_TENANT, 'PAYMENT', 'cs_adopt', {
    status: 'paid',
    kind: 'donation',
    amountCents: 2000,
    currency: 'usd',
    platformFeeCents: 100,
    transferPending: true,
    settling: true,
    routedTo: 'platform',
    paymentIntent: 'pi_adopt',
  });

  const result = await fsg.payments.settlePendingTransfers('acct_adopt');
  assert.equal(result.settled.length, 1);
  assert.equal(result.settled[0].transferId, 'tr_adopt');
  assert.equal(stripe.calls.transfers.filter((c) => !c.action).length, 0);
  const pay = await fsg.store.getItem(MAIN_TENANT, 'PAYMENT', 'cs_adopt');
  assert.equal(pay.transferId, 'tr_adopt');
  assert.equal(pay.transferPending, false);
  assert.equal(pay.routedTo, 'project');
});

test('person Express account can be reused across tenants', async () => {
  const { fsg } = await kit();
  await fsg.payments.ensureAccount({
    tenant: 'hub-a',
    participantId: 'u1',
    email: 'u1@example.com',
    personKey: 'u1@example.com',
    dryRun: false,
  });
  const again = await fsg.payments.ensureAccount({
    tenant: 'hub-b',
    participantId: 'u1',
    personKey: 'u1@example.com',
    dryRun: false,
  });
  assert.equal(again.reused, true);
  assert.equal(again.stripeAccountId, 'acct_1');
});

test('Slyk provision dry-run plans optimism tenant owned by tim@slyk.io without invite emails', async () => {
  const { fsg, slykClient } = await kit();
  const plan = await fsg.provision.provisionProject({
    dryRun: true,
    businessName: 'The Optimism Project',
    existingBuckets: ['dfx-543135316866-optimism-project-store'],
    existingTables: ['dfx-543135316866-optimism-project-registry'],
  });
  assert.equal(plan.dryRun, true);
  assert.equal(plan.ok, true);
  assert.equal(plan.ownerEmail, 'tim@slyk.io');
  assert.equal(plan.project, 'optimism-project');
  assert.equal(plan.aws.bucket, 'dfx-543135316866-optimism-project-store');
  assert.equal(plan.aws.table, 'dfx-543135316866-optimism-project-registry');
  assert.equal(plan.fees.whenUnsetBps, 300);
  assert.equal(plan.fees.provisionPackBps, 300);
  assert.equal(plan.fees.configuredBps, 300);
  assert.equal(plan.fees.slykRaiseFeeBps, 500);
  assert.equal(plan.features.slykRaise, 'Requires approval');
  assert.equal(plan.features.rewardCoinsRedeemable, false);
  assert.equal(plan.features.revenueShare, 'Requires approval');
  assert.equal(plan.features.netlifyDeployPreviews, false);
  assert.ok(
    slykClient.calls.some(
      (c) =>
        c.op === 'ensureDomain'
        && c.dryRun === true
        && (c.slug === 'optimism' || c.slug === 'optimism-project' || c.project === 'optimism-project'),
    ),
  );
  assert.equal(plan.slyk.planned?.sendInvite, false);
});

test('real create-or-reuse provision (fakes) binds Optimism Express and reuses AWS', async () => {
  const { fsg, stripe, mailer, slykClient } = await kit({ allowConnectWebhook: true });
  // Live incentives catalog uses the project store — no self-claimable Slyk task creates.
  const prevFetch = globalThis.fetch;
  let taskPosts = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('api.slyk.io')) {
      const headers = init.headers || {};
      assert.equal(headers.apikey, 'slyk_test_key');
      assert.equal(headers.Authorization, undefined);
      if (u.includes('/assets/') && (!init.method || init.method === 'GET')) {
        return { ok: false, status: 404, text: async () => JSON.stringify({ message: 'missing' }) };
      }
      if (u.includes('/assets') && init.method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        assert.equal(body.type, 'custom');
        assert.equal(body.custom, undefined);
        assert.ok(body.code && body.name && body.symbol);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: { ...body } }),
        };
      }
      if (u.includes('/assets') && (!init.method || init.method === 'GET') && !u.includes('/assets/')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
      }
      if (u.includes('/tasks') && (!init.method || init.method === 'GET')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
      }
      if (u.includes('/tasks') && init.method === 'POST') {
        taskPosts += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: { id: `task_${taskPosts}` } }),
        };
      }
      if (u.includes('/settings')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ data: { ok: true } }) };
      }
      throw new Error(`Unexpected Slyk fetch in provision test: ${u}`);
    }
    if (typeof prevFetch === 'function') return prevFetch(url, init);
    throw new Error(`Unexpected fetch ${u}`);
  };
  try {
    const result = await fsg.provision.provisionProject({
      dryRun: false,
      businessName: 'The Optimism Project',
      existingBuckets: ['dfx-543135316866-optimism-project-store'],
      existingTables: ['dfx-543135316866-optimism-project-registry'],
    });
    assert.equal(result.ok, true, JSON.stringify(result.failures || result));
    assert.equal(result.dryRun, false);
    assert.equal(result.aws.bucket, 'dfx-543135316866-optimism-project-store');
    assert.equal(result.aws.table, 'dfx-543135316866-optimism-project-registry');
    assert.equal(result.aws.roleName, 'fsg-optimism-project-runtime');
    assert.equal(result.aws.steps.s3.reused, true);
    assert.equal(result.aws.steps.dynamodb.reused, true);
    assert.equal(result.stripe.stripeAccountId, 'acct_1');
    assert.ok(slykClient.calls.some((c) => c.op === 'ensureDomain' && c.dryRun === false));
    assert.ok(slykClient.calls.some((c) => c.op === 'ensureSharedWebhooks'));
    assert.equal(
      stripe.calls.webhooks.some(
        (w) => w.action === 'create' && /api\.slyk\.io\/callbacks\/stripe/i.test(String(w.url || '')),
      ),
      false,
      'must never create shared Slyk webhooks',
    );
    assert.ok(
      stripe.calls.webhooks.some((w) => w.action === 'create' && /fsg-stripe-webhook/.test(String(w.url || ''))),
      'project webhook endpoints are created for the hosted URL',
    );
    assert.equal(result.mailer.endpoints.notify, '/api/notify');
    assert.equal(mailer.sent.length, 0, 'provision itself must not send emails');
    assert.ok(result.incentives?.ok);
    assert.equal(result.incentives?.catalog, true);
    assert.equal(taskPosts, 0, 'must not create self-claimable automatic Slyk tasks');
    assert.equal(result.slyk?.apiKey, undefined, 'provision must not return raw apiKey');
    assert.equal(result.slyk?.ownerPassword, undefined);
    assert.equal(result.slyk?.apiKeyPresent, true);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('contact goes through fsg-mailer /api/contact (Bearer notify path available)', async () => {
  const { fsg, mailer } = await kit();
  await fsg.email.contact({
    email: 'reader@example.com',
    name: 'Reader',
    message: 'Funding enquiry',
    formName: 'optimism-contact',
  });
  assert.ok(mailer.sent.some((s) => s.url.endsWith('/api/contact')));
  await fsg.email.notify({
    template: 'notice',
    to: 'reader@example.com',
    vars: { subject: 'Thanks', body: 'Hello', name: 'Reader' },
  });
  const notify = mailer.sent.find((s) => s.url.endsWith('/api/notify'));
  assert.ok(notify);
  assert.match(String(notify.headers.authorization || ''), /Bearer mailer-test-token/);
});

test('pool stays on platform; reward coins cannot withdraw', async () => {
  const { fsg, stripe } = await kit();
  await fsg.payments.createCheckout({
    tenant: MAIN_TENANT,
    kind: 'pool',
    amountCents: 5000,
    name: 'Fund curriculum rewards',
    successUrl: 'a',
    cancelUrl: 'b',
  });
  assert.equal(stripe.calls.sessions[0].payment_intent_data.transfer_data, undefined);
  assert.throws(() => assertCashCurrency('coin'), (e) => e.code === 'coins_not_redeemable');
});

test('SlykRaise and revenue share require approval', () => {
  assert.equal(FEATURES.slykRaise.enabled, false);
  assert.equal(FEATURES.slykRaise.status, 'Requires approval');
  assert.equal(FEATURES.revenueShare.status, 'Requires approval');
  assert.throws(() => assertFeatureEnabled('slykRaise'), FeatureDisabledError);
});

test('production live configuration missing fails closed', async () => {
  await assert.rejects(
    createFsg({
      env: {
        FSG_PROJECT: 'optimism-project',
        NODE_ENV: 'production',
        FSG_HOSTING: 'aws-production',
        FSG_STORE: 'aws',
        FSG_AWS_USE_INSTANCE_ROLE: '1',
        STRIPE_SECRET_KEY: 'sk_live_x',
      },
      stripe: null,
    }),
    FsgConfigError,
  );
});

test('Netlify Deploy Previews are ignored in netlify.toml', () => {
  const toml = readFileSync(join(ROOT, 'netlify.toml'), 'utf8');
  assert.match(toml, /\[context\.deploy-preview\]/);
  assert.match(toml, /ignore\s*=\s*"exit 0"/);
});

test('AWS template reuses optimism-project data plane and hosts SSR on nodejs22.x', () => {
  const yaml = readFileSync(join(ROOT, 'infra/aws/template.yaml'), 'utf8');
  assert.match(yaml, /AWS::CloudFront::Distribution/);
  // Runtime secret is owned by deploy-aws.mjs — template only references ExistingSecretsArn.
  assert.match(yaml, /ExistingSecretsArn/);
  assert.doesNotMatch(yaml, /Type:\s*AWS::SecretsManager::Secret\b/);
  assert.match(yaml, /b689b0a8-53d0-40ab-baf2-68738e2966ac/); // AllViewerExceptHostHeader
  assert.doesNotMatch(yaml, /b689b0a8-53d0-40ab-baf2-68738f896c7f/);
  assert.match(yaml, /AWS::Serverless::Function/);
  assert.match(yaml, /optimism-project-settle/);
  assert.match(yaml, /settle-handler\.handler/);
  assert.match(yaml, /rate\(15 minutes\)/);
  // Settle Lambda must receive CloudFront domain for deferred Connect webhook creation.
  assert.match(
    yaml,
    /FunctionName: optimism-project-settle[\s\S]*FSG_CLOUDFRONT_DOMAIN: !Ref CloudFrontDomainOverride/,
  );
  assert.match(yaml, /nodejs22\.x/);
  assert.match(yaml, /fsg-optimism-project-runtime/);
  assert.match(yaml, /dfx-543135316866-optimism-project-store/);
  assert.match(yaml, /dfx-543135316866-optimism-project-registry/);
  assert.match(yaml, /dfx-543135316866-optimism-project-site/);
  assert.match(yaml, /FSG_SLYK_DOMAIN_SLUG: optimism/);
  assert.match(yaml, /FSG_PLATFORM_FEE_BPS: '300'/);
  assert.match(yaml, /NEXT_PUBLIC_FSG_CHECKOUT: '1'/);
  assert.match(yaml, /FSG_AWS_USE_INSTANCE_ROLE/);
  assert.match(yaml, /OPTIMISM_REWARD_ASSET: optimism/);
  assert.doesNotMatch(yaml, /BucketName: dfx-543135316866-optimism-project-store/);
  assert.doesNotMatch(yaml, /TableName: dfx-543135316866-optimism-project-registry/);
  assert.doesNotMatch(yaml, /ErrorCode:\s*403[\s\S]*ResponseCode:\s*200/);
  assert.doesNotMatch(yaml, /FsgAwsAccessKeyId|FSG_AWS_ACCESS_KEY_ID:\s*!Ref/);
});
