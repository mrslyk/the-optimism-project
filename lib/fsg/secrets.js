import {
  slykSecretId,
  runtimeSecretId,
  SLYKPAY_PLATFORM_ACCOUNT,
  PLATFORM_STRIPE_SECRET_ID,
  PLATFORM_MAILER_SECRET_ID,
} from './config.js';
import { projectIdentity } from './resources.js';

/** Keys allowed in fsg/<project>/runtime and loaded into config before production validation. */
export const RUNTIME_SECRET_KEYS = Object.freeze([
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_CONNECT_WEBHOOK_SECRET',
  'FSG_ADMIN_TOKEN',
  'FSG_MAILER_URL',
  'FSG_MAILER_TOKEN',
  'SLYK_API_KEY',
  'SLYK_PAYSPACE_SLUG',
  'FSG_SLYK_DOMAIN_SLUG',
  'FSG_PROJECT',
  'FSG_UPSIDE_ROLLUP_TOKEN',
  'FSG_LAUNCHER_ROLLUP_URL',
  'FSG_LAUNCHER_URL',
  'FSG_PUBLIC_URL',
  'FSG_SLYK_REWARD_ORIGIN_WALLET_ID',
  // Actual funded custom coin (may differ from derived ${tenant}coin — e.g. cmv, l2e, nvl).
  'FSG_SLYK_REWARD_ASSET_CODE',
  // Per-project signed-session secret (launcher + each child get a stable value).
  'OPTIMISM_SESSION_SECRET',
]);

/** Runtime secrets written by older ops-host workers record the owner as FSG_PROJECT. */
function secretOwner(data) {
  return data?.fsg_project || data?.FSG_PROJECT || null;
}

/**
 * Runtime secret ids a provisioning message may target for a child: the child's own
 * fsg/<child>/runtime, or a launcher-namespaced fsg/<launcher>/<child>/runtime
 * (Xpatria uses fsg/xpatria/<slug>/runtime). Anything else is refused.
 */
export function allowedRuntimeSecretId({ child, launcher, secretId }) {
  const c = projectIdentity(child).awsSlug;
  const l = projectIdentity(launcher).awsSlug;
  if (!secretId) return `fsg/${c}/runtime`;
  if (secretId === `fsg/${c}/runtime` || secretId === `fsg/${child}/runtime`) return secretId;
  if (secretId === `fsg/${l}/${child}/runtime` || secretId === `fsg/${launcher}/${child}/runtime`) return secretId;
  return null;
}

export function legacySlykSecretId(tenant) {
  return `slyk/provisioner/${tenant}`;
}

export function legacyOwnerSecretId(tenant) {
  return `slyk/provisioner/${tenant}/owner`;
}

function sameProject(a, b) {
  return projectIdentity(a).key === projectIdentity(b).key;
}

/**
 * Per-project secrets in AWS Secrets Manager. Writes always merge into the existing
 * JSON value so a partial update never drops keys written by another step or tool.
 *
 * - fsg/<awsSlug>/slyk     Slyk domainId, ownerPassword (kit-owned; older apiKey read for reuse)
 * - fsg/<awsSlug>/runtime  Stripe / webhook / admin / fsg-mailer secrets and SLYK_API_KEY
 * - slyk/provisioner/<tenant>[/owner]  legacy provisioner secrets, read-only here
 */
export function createSecrets({ config, secretsClient } = {}) {
  const region = config.aws.region;
  let cached = null;

  async function client() {
    if (secretsClient) return secretsClient;
    if (cached) return cached;
    const { SecretsManagerClient } = await import('@aws-sdk/client-secrets-manager');
    const opts = { region };
    if (config.aws.accessKeyId && config.aws.secretAccessKey) {
      opts.credentials = {
        accessKeyId: config.aws.accessKeyId,
        secretAccessKey: config.aws.secretAccessKey,
      };
    }
    cached = new SecretsManagerClient(opts);
    return cached;
  }

  async function readJson(SecretId) {
    const sm = await client();
    const { GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
    try {
      const out = await sm.send(new GetSecretValueCommand({ SecretId }));
      return JSON.parse(out.SecretString || '{}');
    } catch (err) {
      if (err?.name === 'ResourceNotFoundException') return null;
      throw err;
    }
  }

  async function mergeJson(SecretId, patch, { project, description }) {
    const clean = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== ''),
    );
    const sm = await client();
    const { CreateSecretCommand, PutSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
    const existing = await readJson(SecretId);
    const owner = secretOwner(existing);
    if (owner && clean.fsg_project && !sameProject(owner, clean.fsg_project)) {
      return {
        ok: false,
        secretId: SecretId,
        code: 'secret_project_mismatch',
        error: `secret ${SecretId} belongs to project ${owner}, not ${clean.fsg_project}`,
      };
    }
    const merged = { ...(existing || {}), ...clean, updatedAt: new Date().toISOString() };
    const SecretString = JSON.stringify(merged);
    if (existing) {
      await sm.send(new PutSecretValueCommand({ SecretId, SecretString }));
      return { ok: true, secretId: SecretId, action: 'merge', keys: Object.keys(clean) };
    }
    await sm.send(new CreateSecretCommand({
      Name: SecretId,
      Description: description,
      SecretString,
      Tags: [
        { Key: 'fsg:managed-by', Value: 'fsg-kit' },
        { Key: 'fsg:project', Value: projectIdentity(project).key },
      ],
    }));
    return { ok: true, secretId: SecretId, action: 'create', keys: Object.keys(clean) };
  }

  const api = {
    secretIdFor(project = config.project) {
      return config.slyk.secretId && sameProject(project, config.project)
        ? config.slyk.secretId
        : slykSecretId(project);
    },

    runtimeSecretIdFor(project = config.project) {
      return config.runtimeSecretId && sameProject(project, config.project)
        ? config.runtimeSecretId
        : runtimeSecretId(project);
    },

    async putSlykCredentials({
      project = config.project,
      apiKey,
      credentialId,
      domainId,
      slug,
      ownerPassword,
      dryRun = config.provisionDryRun,
    } = {}) {
      const SecretId = api.secretIdFor(project);
      const identity = projectIdentity(project);
      const patch = {
        apiKey,
        credentialId,
        domainId,
        slug: slug || identity.tenant,
        ownerEmail: config.slyk.ownerEmail,
        ownerPassword,
        fsg_project: identity.key,
        fsg_launcher: config.launcher || config.project,
      };
      if (dryRun) {
        return { ok: true, dryRun: true, secretId: SecretId, action: 'merge', keys: Object.keys(patch).filter((k) => patch[k]) };
      }
      return mergeJson(SecretId, patch, { project, description: `FSG Slyk credentials for ${identity.key}` });
    },

    /**
     * Load Slyk credentials, falling back to the legacy provisioner secrets for any field
     * the kit secret lacks. Returns { ok, apiKey, domainId, ownerPassword, sources }.
     */
    async loadSlykCredentials({ project = config.project, tenant } = {}) {
      const SecretId = api.secretIdFor(project);
      const identity = projectIdentity(project);
      const slug = tenant || identity.tenant;
      const own = await readJson(SecretId);
      if (own?.fsg_project && !sameProject(own.fsg_project, project)) {
        return {
          ok: false,
          secretId: SecretId,
          error: `secret ${SecretId} belongs to project ${own.fsg_project}, not ${identity.key}`,
          code: 'secret_project_mismatch',
        };
      }
      const legacy = (await readJson(legacySlykSecretId(slug))) || {};
      const legacyOwner = (await readJson(legacyOwnerSecretId(slug))) || {};
      const apiKey = own?.apiKey || legacy.apiKey || null;
      const ownerPassword = own?.ownerPassword || legacyOwner.password || null;
      const domainId = own?.domainId || legacy.domainId || legacyOwner.domainId || null;
      const found = Boolean(own || legacy.apiKey || legacyOwner.password);
      return {
        ok: found,
        secretId: SecretId,
        apiKey,
        credentialId: own?.credentialId || legacy.credentialId || null,
        domainId,
        ownerPassword,
        slug,
        sources: {
          kit: Boolean(own),
          legacyApiKey: Boolean(!own?.apiKey && legacy.apiKey),
          legacyOwner: Boolean(!own?.ownerPassword && legacyOwner.password),
        },
        ...(found ? {} : { error: 'secret not found', code: 'secret_not_found' }),
      };
    },

    async putRuntimeSecrets({ project = config.project, values = {}, dryRun = config.provisionDryRun, secretId } = {}) {
      const SecretId = secretId || api.runtimeSecretIdFor(project);
      const unknown = Object.keys(values).filter((k) => !RUNTIME_SECRET_KEYS.includes(k));
      if (unknown.length) {
        return { ok: false, secretId: SecretId, code: 'unknown_runtime_secret', error: `unsupported keys: ${unknown.join(', ')}` };
      }
      const patch = { ...values, fsg_project: projectIdentity(project).key };
      if (dryRun) return { ok: true, dryRun: true, secretId: SecretId, action: 'merge', keys: Object.keys(values) };
      return mergeJson(SecretId, patch, { project, description: `FSG runtime secrets for ${projectIdentity(project).key}` });
    },

    async loadRuntimeSecrets({ project = config.project, secretId } = {}) {
      const SecretId = secretId || api.runtimeSecretIdFor(project);
      const data = await readJson(SecretId);
      if (!data) return { ok: false, secretId: SecretId, code: 'secret_not_found', values: {} };
      if (secretOwner(data) && !sameProject(secretOwner(data), project)) {
        return { ok: false, secretId: SecretId, code: 'secret_project_mismatch', values: {} };
      }
      const values = Object.fromEntries(RUNTIME_SECRET_KEYS.filter((k) => data[k]).map((k) => [k, data[k]]));
      return { ok: true, secretId: SecretId, values };
    },
  };
  return api;
}

/**
 * Credential store handed to slyk.ensureDomain for one project. The owner password goes
 * to fsg/<project>/slyk before the tenant is created; the API key goes to the project's
 * runtime secret (or the message's validated secretId) as SLYK_API_KEY. Reuse order for
 * an existing key: runtime secret → kit secret → legacy slyk/provisioner/<tenant>.
 * Never consults the caller's own config, so a worker or parent key cannot leak in.
 */
export function slykCredentialStore(secrets, project, { runtimeSecretId, tenant } = {}) {
  const identity = projectIdentity(project);
  return {
    async load() {
      const base = await secrets.loadSlykCredentials({ project, tenant });
      if (base.code === 'secret_project_mismatch') return base;
      const runtime = await secrets.loadRuntimeSecrets({ project, secretId: runtimeSecretId });
      if (runtime.code === 'secret_project_mismatch') {
        return { ok: false, code: 'secret_project_mismatch', error: `${runtime.secretId} belongs to another project` };
      }
      const inRuntime = runtime.values?.SLYK_API_KEY || null;
      return { ...base, apiKey: inRuntime || base.apiKey || null, syncApiKey: !inRuntime && Boolean(base.apiKey) };
    },
    saveOwnerPassword: (ownerPassword, extra = {}) => secrets.putSlykCredentials({
      project, ownerPassword, domainId: extra.domainId, slug: extra.slug, dryRun: false,
    }),
    saveApiKey: (apiKey, extra = {}) => secrets.putRuntimeSecrets({
      project,
      secretId: runtimeSecretId,
      dryRun: false,
      values: {
        SLYK_API_KEY: apiKey,
        SLYK_PAYSPACE_SLUG: extra.slug || identity.tenant,
        FSG_SLYK_DOMAIN_SLUG: extra.slug || identity.tenant,
        FSG_PROJECT: identity.key,
      },
    }),
    saveRewardOriginWalletId: (walletId, extra = {}) => secrets.putRuntimeSecrets({
      project,
      secretId: runtimeSecretId,
      dryRun: false,
      values: {
        FSG_SLYK_REWARD_ORIGIN_WALLET_ID: walletId,
        ...(extra.assetCode ? { FSG_SLYK_REWARD_ASSET_CODE: String(extra.assetCode).toLowerCase() } : {}),
        FSG_PROJECT: identity.key,
      },
    }),
    /** Persist master wallet + the actual funded custom coin used for grants. */
    saveRewardFunding: ({ walletId, assetCode } = {}) => secrets.putRuntimeSecrets({
      project,
      secretId: runtimeSecretId,
      dryRun: false,
      values: {
        ...(walletId ? { FSG_SLYK_REWARD_ORIGIN_WALLET_ID: walletId } : {}),
        ...(assetCode ? { FSG_SLYK_REWARD_ASSET_CODE: String(assetCode).toLowerCase() } : {}),
        FSG_PROJECT: identity.key,
      },
    }),
  };
}

/**
 * Read JSON from an arbitrary Secrets Manager id (platform secrets have no fsg_project owner).
 * Never logs or returns secret material beyond structured fields the caller needs.
 */
async function readSecretJson(SecretId, { secretsClient, region, accessKeyId, secretAccessKey } = {}) {
  let sm = secretsClient;
  if (!sm) {
    const { SecretsManagerClient } = await import('@aws-sdk/client-secrets-manager');
    const opts = { region: region || 'us-west-2' };
    if (accessKeyId && secretAccessKey) {
      opts.credentials = { accessKeyId, secretAccessKey };
    }
    sm = new SecretsManagerClient(opts);
  }
  const { GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  try {
    const out = await sm.send(new GetSecretValueCommand({ SecretId }));
    return { ok: true, secretId: SecretId, data: JSON.parse(out.SecretString || '{}') };
  } catch (err) {
    if (err?.name === 'ResourceNotFoundException') {
      return { ok: false, secretId: SecretId, code: 'secret_not_found', error: `secret ${SecretId} not found` };
    }
    return {
      ok: false,
      secretId: SecretId,
      code: 'secret_read_failed',
      error: err?.name || err?.message || 'secret read failed',
    };
  }
}

/**
 * SM/network failures that should systemd-restart the worker
 * (RestartPreventExitStatus=2 3 — exit 1 restarts, exit 3 does not).
 * Permanent misconfig (missing secret, wrong account, test key) stays exit 3.
 */
const TRANSIENT_PLATFORM_SECRET_CODES = new Set([
  'secret_read_failed',
  'stripe_account_verify_network',
]);

function isLiveStripeSecretKey(secretKey) {
  return /^(sk|rk)_live_/.test(String(secretKey || ''));
}

/**
 * Validate a live SlykPay key: prefix check, optional stored accountId match, then
 * read-only Stripe GET /v1/account (or stripe.accounts.retrieve()) for the key's account.
 * Never includes the key value in error strings.
 */
export async function verifyLivePlatformStripeKey({
  secretKey,
  expectedAccountId = SLYKPAY_PLATFORM_ACCOUNT,
  storedAccountId = '',
  stripeClient = null,
  fetchImpl = globalThis.fetch,
  source = 'key',
} = {}) {
  const key = String(secretKey || '').trim();
  if (!key) {
    return {
      ok: false,
      transient: false,
      code: 'stripe_key_missing',
      error: `${source} has no Stripe secret key`,
    };
  }
  if (!isLiveStripeSecretKey(key)) {
    return {
      ok: false,
      transient: false,
      code: 'stripe_key_not_live',
      error: `${source} must be a live SlykPay key (sk_live_…)`,
    };
  }
  const stored = String(storedAccountId || '').trim();
  if (stored && stored !== expectedAccountId) {
    return {
      ok: false,
      transient: false,
      code: 'stripe_account_mismatch',
      error: `${source} accountId does not match SlykPay platform account`,
      expectedAccountId,
      accountId: stored,
    };
  }

  let accountId = '';
  try {
    if (stripeClient?.accounts?.retrieve) {
      // No id → account belonging to the API key (read-only).
      const account = await stripeClient.accounts.retrieve();
      accountId = String(account?.id || '').trim();
    } else {
      if (!fetchImpl) {
        return {
          ok: false,
          transient: false,
          code: 'stripe_account_verify_failed',
          error: 'fetchImpl required to verify Stripe account',
        };
      }
      const res = await fetchImpl('https://api.stripe.com/v1/account', {
        method: 'GET',
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
        },
      });
      const text = typeof res.text === 'function' ? await res.text() : '';
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!res.ok) {
        const type = data?.error?.type || '';
        const transient = res.status >= 500 || res.status === 429;
        return {
          ok: false,
          transient,
          code: transient ? 'stripe_account_verify_network' : 'stripe_account_verify_failed',
          error: `Stripe GET /v1/account failed (${res.status}${type ? ` ${type}` : ''})`,
          status: res.status,
        };
      }
      accountId = String(data?.id || '').trim();
    }
  } catch (err) {
    return {
      ok: false,
      transient: true,
      code: 'stripe_account_verify_network',
      error: err?.message || 'Stripe account verify network error',
    };
  }

  if (!accountId) {
    return {
      ok: false,
      transient: false,
      code: 'stripe_account_verify_failed',
      error: 'Stripe GET /v1/account returned no account id',
    };
  }
  if (accountId !== expectedAccountId) {
    return {
      ok: false,
      transient: false,
      code: 'stripe_account_mismatch',
      error: `${source} Stripe account does not match SlykPay platform account`,
      expectedAccountId,
      accountId,
    };
  }
  return {
    ok: true,
    secretKey: key,
    accountId,
    keyPresent: true,
    verified: true,
  };
}

/**
 * Load the live SlykPay platform key from fsg/platform/stripe.
 * Accepts STRIPE_SECRET_KEY or secretKey; requires accountId (or aliases) to match
 * acct_1FUya9IaVtodKh2s, then verifies with Stripe GET /v1/account.
 * Never includes the key value in error strings.
 */
export async function loadPlatformStripeSecret({
  secretsClient,
  region,
  accessKeyId,
  secretAccessKey,
  secretId = PLATFORM_STRIPE_SECRET_ID,
  expectedAccountId = SLYKPAY_PLATFORM_ACCOUNT,
  stripeClient = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const loaded = await readSecretJson(secretId, {
    secretsClient, region, accessKeyId, secretAccessKey,
  });
  if (!loaded.ok) {
    return {
      ...loaded,
      transient: TRANSIENT_PLATFORM_SECRET_CODES.has(loaded.code) || loaded.code === 'secret_read_failed',
    };
  }
  const data = loaded.data || {};
  const secretKey = String(data.STRIPE_SECRET_KEY || data.secretKey || '').trim();
  const accountId = String(
    data.accountId || data.stripeAccountId || data.FSG_STRIPE_PLATFORM_ACCOUNT || '',
  ).trim();
  if (!secretKey) {
    return {
      ok: false,
      transient: false,
      secretId,
      code: 'stripe_key_missing',
      error: `${secretId} has no STRIPE_SECRET_KEY / secretKey`,
    };
  }
  if (!accountId) {
    return {
      ok: false,
      transient: false,
      secretId,
      code: 'stripe_account_missing',
      error: `${secretId} has no accountId`,
    };
  }
  const verified = await verifyLivePlatformStripeKey({
    secretKey,
    expectedAccountId,
    storedAccountId: accountId,
    stripeClient,
    fetchImpl,
    source: secretId,
  });
  if (!verified.ok) {
    return { ...verified, secretId };
  }
  return {
    ok: true,
    secretId,
    secretKey: verified.secretKey,
    accountId: verified.accountId,
    keyPresent: true,
    verified: true,
    keyPrefix: `${verified.secretKey.slice(0, 8)}…`,
  };
}

/**
 * Load shared fsg-mailer URL + Bearer token from fsg/platform/mailer (or override id).
 * Fields: FSG_MAILER_URL|url, FSG_MAILER_TOKEN|token|MAILER_TOKEN.
 */
export async function loadPlatformMailerSecret({
  secretsClient,
  region,
  accessKeyId,
  secretAccessKey,
  secretId = PLATFORM_MAILER_SECRET_ID,
} = {}) {
  const loaded = await readSecretJson(secretId, {
    secretsClient, region, accessKeyId, secretAccessKey,
  });
  if (!loaded.ok) return loaded;
  const data = loaded.data || {};
  const url = String(data.FSG_MAILER_URL || data.url || data.mailerUrl || '').trim().replace(/\/$/, '');
  const token = String(data.FSG_MAILER_TOKEN || data.token || data.MAILER_TOKEN || '').trim();
  if (!url || !token) {
    return {
      ok: false,
      secretId,
      code: 'mailer_secret_incomplete',
      error: `${secretId} needs FSG_MAILER_URL and FSG_MAILER_TOKEN`,
      urlPresent: Boolean(url),
      tokenPresent: Boolean(token),
    };
  }
  return {
    ok: true,
    secretId,
    url,
    token,
    urlPresent: true,
    tokenPresent: true,
  };
}

/**
 * Apply platform Stripe (+ optional mailer) secrets onto a worker config.
 * Env keys are NOT trusted as-is: they get the same live-key + GET /v1/account checks.
 * Clears Express dry-run when a verified live platform key is in place.
 * Never prints secret values.
 */
export async function applyPlatformSecretsToConfig(config, {
  secretsClient,
  stripeSecretId,
  mailerSecretId,
  env = {},
  stripeClient = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const region = config.aws?.region || 'us-west-2';
  const accessKeyId = config.aws?.accessKeyId;
  const secretAccessKey = config.aws?.secretAccessKey;
  const expectedAccountId = config.stripe.platformAccountId || SLYKPAY_PLATFORM_ACCOUNT;
  const report = {
    ok: true,
    transient: false,
    stripe: { loaded: false, secretId: stripeSecretId || env.FSG_PLATFORM_STRIPE_SECRET_ID || PLATFORM_STRIPE_SECRET_ID },
    mailer: { loaded: false, secretId: mailerSecretId || env.FSG_PLATFORM_MAILER_SECRET_ID || PLATFORM_MAILER_SECRET_ID },
  };

  const envKey = String(config.stripe.secretKey || '').trim();
  let stripe;
  if (envKey) {
    // Env STRIPE_SECRET_KEY still must pass live + account verification (or be ignored/rejected).
    stripe = await verifyLivePlatformStripeKey({
      secretKey: envKey,
      expectedAccountId,
      storedAccountId: expectedAccountId,
      stripeClient,
      fetchImpl,
      source: 'STRIPE_SECRET_KEY env',
    });
    report.stripe = {
      ...report.stripe,
      loaded: false,
      fromEnv: true,
      ok: stripe.ok,
      code: stripe.code || null,
      error: stripe.ok ? null : stripe.error,
      accountId: stripe.ok ? stripe.accountId : undefined,
      keyPresent: true,
      verified: Boolean(stripe.verified),
      transient: Boolean(stripe.transient),
    };
  } else {
    stripe = await loadPlatformStripeSecret({
      secretsClient,
      region,
      accessKeyId,
      secretAccessKey,
      secretId: report.stripe.secretId,
      expectedAccountId,
      stripeClient,
      fetchImpl,
    });
    report.stripe = {
      ...report.stripe,
      loaded: Boolean(stripe.ok),
      ok: stripe.ok,
      code: stripe.code || null,
      error: stripe.ok ? null : stripe.error,
      accountId: stripe.ok ? stripe.accountId : undefined,
      keyPresent: Boolean(stripe.keyPresent || stripe.ok),
      verified: Boolean(stripe.verified),
      transient: Boolean(stripe.transient),
    };
  }

  if (!stripe.ok) {
    report.ok = false;
    report.transient = Boolean(stripe.transient);
    report.code = stripe.code;
    report.error = stripe.error;
    // Reject unverified env keys — do not leave a bad key on config.
    if (envKey) config.stripe.secretKey = '';
    return report;
  }

  config.stripe.secretKey = stripe.secretKey;
  config.stripe.platformAccountId = stripe.accountId || config.stripe.platformAccountId;

  // Live platform key ⇒ attempt Express create (Connect-pending tolerated); never stay dry-run.
  config.stripeDryRun = false;
  config.stripe.dryRun = false;

  if (!config.mailer.url || !config.mailer.token) {
    const mailer = await loadPlatformMailerSecret({
      secretsClient,
      region,
      accessKeyId,
      secretAccessKey,
      secretId: report.mailer.secretId,
    });
    report.mailer = {
      ...report.mailer,
      loaded: Boolean(mailer.ok),
      ok: mailer.ok,
      code: mailer.code || null,
      error: mailer.ok ? null : mailer.error,
      urlPresent: Boolean(mailer.urlPresent || (mailer.ok && mailer.url)),
      tokenPresent: Boolean(mailer.tokenPresent || (mailer.ok && mailer.token)),
      transient: mailer.code === 'secret_read_failed',
    };
    if (mailer.ok) {
      config.mailer.url ||= mailer.url;
      config.mailer.token ||= mailer.token;
    }
    // Mailer absence is reported but does not block Stripe load — provision fails closed later.
  } else {
    report.mailer = {
      ...report.mailer,
      loaded: false,
      ok: true,
      fromEnv: true,
      urlPresent: true,
      tokenPresent: true,
    };
  }

  return report;
}

/**
 * Merge platform Stripe + mailer into a child/launcher runtime secret without overwriting
 * keys already present. Never logs values.
 */
export async function seedRuntimePlatformSecrets(secrets, {
  project,
  secretId,
  stripeSecretKey,
  mailerUrl,
  mailerToken,
  dryRun = false,
} = {}) {
  const existing = dryRun
    ? { values: {} }
    : await secrets.loadRuntimeSecrets({ project, secretId }).catch(() => ({ values: {} }));
  const have = existing.values || {};
  const values = {};
  if (stripeSecretKey && !have.STRIPE_SECRET_KEY) values.STRIPE_SECRET_KEY = stripeSecretKey;
  if (mailerUrl && !have.FSG_MAILER_URL) values.FSG_MAILER_URL = mailerUrl;
  if (mailerToken && !have.FSG_MAILER_TOKEN) values.FSG_MAILER_TOKEN = mailerToken;
  if (!Object.keys(values).length) {
    return { ok: true, action: 'reuse', added: [], secretId: secretId || secrets.runtimeSecretIdFor?.(project) };
  }
  const put = await secrets.putRuntimeSecrets({ project, secretId, values, dryRun });
  return {
    ok: put.ok,
    action: put.action || 'merge',
    added: Object.keys(values),
    secretId: put.secretId || secretId,
    code: put.code,
    error: put.error,
  };
}
