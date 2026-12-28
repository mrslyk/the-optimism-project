import { randomBytes } from 'node:crypto';
import { FsgConfigError, SLYK_OWNER_EMAIL } from './config.js';
import { findProject, projectIdentity } from './resources.js';

/** Default sharing tasks seeded (disabled) by fs-store-manager on every domain. */
export const SHARE_TASK_IDS = Object.freeze({
  x: 'ef5a5050-833f-4cf8-92aa-2bf888e2eafc',
  facebook: '634f2cb9-a659-4738-8abc-eaff339e9245',
  instagram: 'cfa98330-3904-4272-be51-6073ed4d9fda',
  reddit: 'c61d6d16-5763-433f-9f44-f85315743d26',
  youtube: '747b3a61-6a5f-4b9f-b942-8d599f525a6e',
  nextdoor: '46d81bab-db72-4da5-bc91-f13bee5bfe78',
});

export const INITIALIZE_TIMEOUT_MS = 120_000;
const TASK_AMOUNT = /^(?=.*[1-9])\d{1,12}(\.\d{1,8})?$/;
const RESERVED_ASSET_CODES = new Set(['usd', 'eur', 'gbp', 'btc', 'eth', 'usdc', 'usdt']);

export function rewardAssetFor({ tenant, name, code, assetName }) {
  // Explicit funded codes (cmv, l2e, nvl, god, …) must be kept as-is. Only
  // name-derived defaults get the ≤3-char / reserved-cash "coin" suffix.
  const explicit = String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  let derived = explicit || String(`${tenant || 'reward'}coin`).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!explicit && (RESERVED_ASSET_CODES.has(derived) || derived.length <= 3)) {
    derived = `${derived}coin`;
  } else if (explicit && RESERVED_ASSET_CODES.has(derived)) {
    derived = `${derived}coin`;
  }
  const symbol = derived.slice(0, 16).toUpperCase();
  return {
    code: derived,
    name: assetName || `${name || tenant} Coin`,
    symbol,
    type: 'custom',
    decimalPlaces: 0,
    decimalPlacesToDisplay: 0,
    enabled: true,
    system: false,
    skipTrailingZeros: true,
  };
}

/**
 * Public Slyk HTTP API (api.slyk.io) used for reward transfers.
 * Matches the Node SDK: `apikey` header + POST /transactions/transfer with wallets.
 * Cluster-internal managers never see these calls.
 */
export function createSlykPublicApi({
  apiKey,
  baseUrl = 'https://api.slyk.io',
  fetchImpl = globalThis.fetch,
  ownerEmail = SLYK_OWNER_EMAIL,
  originWalletId = '',
} = {}) {
  const base = String(baseUrl || 'https://api.slyk.io').replace(/\/$/, '');
  const unwrap = (data) => data?.data ?? data;

  async function request(method, path, body) {
    if (!apiKey) {
      const err = new Error('Slyk API key required');
      err.code = 'slyk_api_key_missing';
      throw err;
    }
    if (!fetchImpl) {
      const err = new Error('fetchImpl required for Slyk public API');
      err.code = 'fetch_missing';
      throw err;
    }
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        apikey: apiKey,
      },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const text = typeof res.text === 'function' ? await res.text() : '';
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { ok: res.ok, status: res.status, data: unwrap(data), raw: data };
  }

  async function getUser(userId) {
    const res = await request('GET', `/users/${encodeURIComponent(userId)}`);
    return res.ok ? res.data : null;
  }

  async function walletIdForUser(userId) {
    const user = await getUser(userId);
    if (user?.primaryWalletId) return user.primaryWalletId;
    const listed = await request('GET', `/wallets?filter[ownerId]=${encodeURIComponent(userId)}&page[size]=1`);
    const rows = Array.isArray(listed.data) ? listed.data : [];
    return rows[0]?.id || null;
  }

  /**
   * Resolve the domain master wallet for reward transfers.
   * Prefer the configured id (FSG_SLYK_REWARD_ORIGIN_WALLET_ID from provision), else
   * GET /settings/masterWalletId. Never fall back to the owner's primaryWalletId.
   */
  async function resolveOriginWalletId() {
    if (originWalletId) return originWalletId;
    const setting = await request('GET', '/settings/masterWalletId');
    if (!setting.ok) return null;
    const raw = setting.data;
    const value = String(
      (raw && typeof raw === 'object' ? raw.value : raw) ?? '',
    ).trim();
    return value && value !== '[object Object]' ? value : null;
  }

  async function ensureRewardAssetCode(assetCode) {
    const code = String(assetCode || '').toLowerCase();
    if (!code) return { ok: false, code: 'reward_asset_missing', error: 'reward asset code required' };
    const res = await request('GET', `/assets/${encodeURIComponent(code)}`);
    if (!res.ok) {
      return {
        ok: false,
        code: 'reward_asset_missing',
        error: `reward asset ${code} not found on tenant — reuse the provisioned custom coin`,
        status: res.status,
      };
    }
    const type = res.data?.type;
    if (type && type !== 'custom') {
      return {
        ok: false,
        code: 'reward_asset_not_custom',
        error: `asset ${code} is ${type}; rewards must be non-cash custom coins`,
      };
    }
    return { ok: true, code };
  }

  /**
   * Reconcile a prior transfer attempt.
   * Returns { ok:true, transfer } when the lookup succeeded (transfer may be null = definitive miss),
   * or { ok:false, code, error } when the lookup itself failed — callers must not treat that as "no tx".
   */
  async function findTransferByExternalReference(externalReference) {
    if (!externalReference) return { ok: true, transfer: null };
    try {
      const res = await request(
        'GET',
        `/transactions?filter[externalReference]=${encodeURIComponent(externalReference)}&filter[type]=transfer&page[size]=5`,
      );
      if (!res.ok) {
        return {
          ok: false,
          code: 'reconcile_failed',
          status: res.status,
          error: `Slyk transaction lookup failed (${res.status})`,
        };
      }
      const rows = Array.isArray(res.data) ? res.data : [];
      return { ok: true, transfer: rows[0] || null };
    } catch (err) {
      return {
        ok: false,
        code: 'reconcile_failed',
        error: err?.message || String(err),
      };
    }
  }

  async function transferReward({
    amount,
    assetCode,
    originWalletId: origin,
    destinationWalletId,
    externalReference,
    description,
  }) {
    const res = await request('POST', '/transactions/transfer', {
      amount: String(amount),
      assetCode,
      code: 'internal',
      commit: true,
      originWalletId: origin,
      destinationWalletId,
      externalReference,
      description: description || `fsg-kit reward ${externalReference}`,
    });
    if (!res.ok) {
      return {
        ok: false,
        code: 'reward_transfer_failed',
        error: `Slyk transfer failed (${res.status})`,
        status: res.status,
        data: res.raw,
      };
    }
    return { ok: true, dryRun: false, transfer: res.data, externalReference };
  }

  return {
    request,
    getUser,
    walletIdForUser,
    originWalletId: resolveOriginWalletId,
    ensureRewardAssetCode,
    findTransferByExternalReference,
    transferReward,
  };
}

/**
 * Real Slyk tenant provisioning via the cluster-internal managers in namespace slyk-prd
 * (port 3000), reached through the ops-host kubectl port-forward. Sequence matches the
 * one that created domain-economy-launcher.slyk.io and parsapol.slyk.io:
 *
 *   GET   saas    /domains/{slug}/validate                 204 → free
 *   save owner password (Secrets Manager) before create
 *   POST  saas    /domains  {…, email: tim@slyk.io, options.emailDomains: null}
 *   POST  saas    /domains/{id}/initialize  {}             up to 120 s
 *   POST  event   /integrations/marketing/deactivate       204 (404 = already inactive)
 *   PATCH setting /settings/disableUserNotifications|disableAdminNotifications = true
 *   POST  saas    /domains/{id}/setup  {defaultCurrency:'usd'}
 *   POST  saas    /domains/{id}/credentials/api-key        (reuse stored key first)
 *   POST  asset   /assets  {type:'custom', …}              non-cash reward coin
 *   PATCH setting /settings/defaultBonusAssetCode
 *   PATCH store   /tasks/{id}  {enabled:true, amount}      default sharing tasks
 *   POST  saas    /domains/{id}/signup-mode {signupMode:'public', options:{requireApproval:false}}
 *
 * Tenants are created private (invitations off) and opened to public signup last, only
 * after marketing and notifications are disabled: fs-user-manager privateRegister rejects
 * normal registration on private tenants without emailDomains. Existing tenants are
 * switched only when the deployment opts in (openExistingSignup / FSG_SLYK_OPEN_EXISTING_SIGNUP=1).
 *
 * Tenant-scoped calls send X-Domain-ID and X-Mask: admin. Never calls transfer-ownership
 * or any invite/confirmation path; tim@slyk.io is assigned directly.
 */
export function createSlyk({ config, fetchImpl = globalThis.fetch, generatePassword }) {
  const ownerEmail = config.slyk.ownerEmail || SLYK_OWNER_EMAIL;
  const ownerName = config.slyk.ownerName || 'Tim Parsa';
  const strip = (u) => (u || '').replace(/\/$/, '');
  const bases = {
    saas: strip(config.slyk.saasManagerUrl),
    setting: strip(config.slyk.settingManagerUrl),
    event: strip(config.slyk.eventManagerUrl),
    asset: strip(config.slyk.assetManagerUrl),
    store: strip(config.slyk.storeManagerUrl),
    wallet: strip(config.slyk.walletServiceUrl),
  };
  const publicApi = strip(config.slyk.baseUrl || 'https://api.slyk.io');
  const DEFAULT_REWARD_FUND_AMOUNT = String(config.slyk.rewardFundAmount || '1000000');
  /** Deposit code used by master-wallet float funding — internal path, no admin emails. */
  const REWARD_FUND_DEPOSIT_CODE = 'internal:fsg-reward-funding';

  async function call(service, method, path, body, { domainId, timeoutMs } = {}) {
    const base = bases[service];
    if (!base) throw new FsgConfigError(`Slyk ${service}-manager URL is not configured`);
    const headers = { accept: 'application/json', 'content-type': 'application/json' };
    if (domainId) {
      headers['X-Domain-ID'] = domainId;
      headers['X-Mask'] = 'admin';
    }
    const init = { method, headers, body: body == null ? undefined : JSON.stringify(body) };
    if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
    const res = await fetchImpl(`${base}${path}`, init);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  const saas = (method, path, body, opts) => call('saas', method, path, body, opts);
  const unwrap = (data) => data?.data ?? data;

  async function getDomainBySlug(slug) {
    const listed = await saas('GET', `/domains?all=true&filter[slug]=${encodeURIComponent(slug)}`);
    if (listed.status === 200) {
      const rows = (unwrap(listed.data) || []).filter((d) => d?.slug === slug);
      if (rows[0]?.id) {
        const full = await saas('GET', `/domains/${rows[0].id}`);
        if (full.status === 200) return unwrap(full.data);
      }
    }
    const bySlug = await saas('GET', `/domains/${encodeURIComponent(slug)}`);
    if (bySlug.status === 200) return unwrap(bySlug.data);
    return null;
  }

  async function validateSlug(slug) {
    const res = await saas('GET', `/domains/${encodeURIComponent(slug)}/validate`);
    return { free: res.status === 204, status: res.status, data: res.data };
  }

  function makePassword() {
    if (typeof generatePassword === 'function') return generatePassword();
    if (config.slyk.ownerPassword) return config.slyk.ownerPassword;
    return `Sb1!${randomBytes(21).toString('base64url')}`;
  }

  /**
   * Cluster-internal managers have no HTTP auth and stay ClusterIP-only. Project Lambdas
   * never reach them: they enqueue a job (SQS) that the ops-host worker executes.
   */
  function describeReachability() {
    if (config.onLambda) {
      return {
        ok: false,
        mode: 'queue',
        code: 'slyk_managers_unreachable_from_lambda',
        requirement:
          'Slyk managers are ClusterIP-only in slyk-prd. Lambdas enqueue a provisioning job on ' +
          'fsg-slyk-provision; the ops-host worker port-forwards and runs the sequence.',
      };
    }
    // Core managers + wallet-service (reward funding). Dashboard is optional.
    const required = ['saas', 'setting', 'event', 'asset', 'store', 'wallet'];
    const missing = required.filter((k) => !bases[k]).map((k) => `${k}-manager`);
    if (!bases.saas) {
      return {
        ok: false,
        mode: 'unconfigured',
        code: 'slyk_managers_unconfigured',
        missing,
        requirement: 'Run on the ops-host worker (kubectl port-forward to slyk-prd services on port 3000).',
      };
    }
    return { ok: true, mode: 'ops-host-port-forward', missing };
  }

  /**
   * Ownership policy for an existing tenant, judged against the requested project (and,
   * for children, the requesting parent launcher) — never against the caller's own config:
   * - metadata.fsg_project (or string fsgProject) must name the same project, and for a
   *   child any recorded fsg_launcher must be the same parent;
   * - boolean fsgProject:true / no metadata is accepted only through the explicit
   *   project→tenant registry, or for a launcher's own tenant (never for a child).
   */
  function domainOwnedBy(domain, expectedProject, { isChild = false, parent = null } = {}) {
    const meta = domain?.metadata || {};
    const named = meta.fsg_project || (typeof meta.fsgProject === 'string' ? meta.fsgProject : null);
    const expected = projectIdentity(expectedProject);
    if (named) {
      if (projectIdentity(named).key !== expected.key) return { ok: false, owner: named, code: 'slyk_domain_taken' };
      if (isChild && parent && meta.fsg_launcher && projectIdentity(meta.fsg_launcher).key !== projectIdentity(parent).key) {
        return { ok: false, owner: `${named} (launcher ${meta.fsg_launcher})`, code: 'slyk_domain_taken' };
      }
      return { ok: true, owner: named };
    }
    const mapped = findProject(expectedProject);
    if (mapped && mapped.tenant === domain?.slug) return { ok: true, owner: mapped.key, via: 'registry' };
    if (!isChild && meta.fsgProject === true && expected.tenant === domain?.slug) {
      return { ok: true, owner: expected.key, via: 'launcher_self' };
    }
    return {
      ok: false,
      owner: meta.fsgProject === true ? '(fsg project, unmapped)' : null,
      code: 'slyk_domain_taken',
    };
  }

  function fail(code, error, extra = {}) {
    return { ok: false, dryRun: false, code, error, ...extra };
  }

  async function marketingDeactivate(domainId, steps) {
    const res = await call('event', 'POST', '/integrations/marketing/deactivate', null, { domainId });
    steps.push(`marketing_deactivate:${res.status}`);
    return res.status === 204 || res.status === 404;
  }

  async function killSwitches(domainId, steps) {
    for (const code of ['disableUserNotifications', 'disableAdminNotifications']) {
      const res = await call('setting', 'PATCH', `/settings/${code}`, { value: true }, { domainId });
      steps.push(`${code}:${res.status}`);
      if (res.status !== 200) return code;
    }
    return null;
  }

  function isUsableCustomAsset(row) {
    if (!row?.code) return false;
    if (row.type && row.type !== 'custom') return false;
    if (row.enabled === false) return false;
    if (row.system === true) return false;
    const code = String(row.code).toLowerCase();
    if (RESERVED_ASSET_CODES.has(code)) return false;
    return true;
  }

  /**
   * Resolve the tenant reward coin: prefer defaultBonusAssetCode when it is a usable
   * custom coin (live codes like del/parsa/ball/l2e), else an existing custom asset,
   * else create the preferred one.
   *
   * Cash bonuses (usd/eur/…) are skipped — slykgeist/cmv ship with defaultBonusAssetCode=usd
   * and must be switched to a custom coin for rewards. Naval Quest USD withdrawals are
   * Stripe pool payouts and do not use this setting.
   */
  async function ensureRewardAsset(domainId, preferred, steps) {
    const bonus = await call('setting', 'GET', '/settings/defaultBonusAssetCode', null, { domainId });
    steps.push(`defaultBonusAssetCode_get:${bonus.status}`);
    if (bonus.status === 200) {
      const code = String(unwrap(bonus.data)?.value || '').toLowerCase();
      if (code) {
        if (RESERVED_ASSET_CODES.has(code)) {
          steps.push(`defaultBonusAssetCode_skip_cash:${code}`);
        } else {
          const got = await call('asset', 'GET', `/assets/${encodeURIComponent(code)}`, null, { domainId });
          const existing = got.status === 200 ? unwrap(got.data) : null;
          if (isUsableCustomAsset(existing)) {
            steps.push('asset_reuse_bonus');
            return { ok: true, code: String(existing.code).toLowerCase(), reused: true };
          }
          if (existing && !isUsableCustomAsset(existing)) {
            steps.push(`defaultBonusAssetCode_skip_unusable:${code}`);
          }
        }
      }
    }

    const listed = await call('asset', 'GET', '/assets?page[size]=100', null, { domainId });
    steps.push(`assets_list:${listed.status}`);
    if (listed.status === 200) {
      const raw = unwrap(listed.data);
      const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.data) ? raw.data : []);
      const customs = (rows || []).filter(isUsableCustomAsset);
      const preferredHit = customs.find((a) => String(a.code).toLowerCase() === preferred.code);
      const pick = preferredHit || customs[0];
      if (pick) {
        steps.push(preferredHit ? 'asset_reuse_preferred' : 'asset_reuse_existing');
        return { ok: true, code: String(pick.code).toLowerCase(), reused: true };
      }
    }

    const got = await call('asset', 'GET', `/assets/${preferred.code}`, null, { domainId });
    let existing = got.status === 200 ? unwrap(got.data) : null;
    if (!existing) {
      const created = await call('asset', 'POST', '/assets', preferred, { domainId });
      steps.push(`asset_create:${created.status}`);
      if (created.status === 200 || created.status === 201) {
        existing = unwrap(created.data) || preferred;
      } else if (created.status === 409) {
        const again = await call('asset', 'GET', `/assets/${preferred.code}`, null, { domainId });
        existing = again.status === 200 ? unwrap(again.data) : null;
        if (!existing) {
          return { ok: false, code: 'reward_asset_conflict', error: `asset code ${preferred.code} is reserved or taken` };
        }
      } else {
        return { ok: false, code: 'reward_asset_failed', error: `POST /assets failed (${created.status})` };
      }
    } else {
      steps.push('asset_reuse');
    }
    if (!isUsableCustomAsset(existing)) {
      return {
        ok: false,
        code: existing?.type && existing.type !== 'custom' ? 'reward_asset_not_custom' : 'reward_asset_disabled',
        error: `asset ${preferred.code} cannot be used for non-cash rewards`,
      };
    }
    return { ok: true, code: String(existing.code || preferred.code).toLowerCase(), reused: false };
  }

  /**
   * Resolve the domain master wallet (setting masterWalletId). Rewards are paid from
   * this wallet — not the owner's primaryWalletId.
   */
  async function resolveMasterWalletId(domainId, steps = []) {
    const setting = await call('setting', 'GET', '/settings/masterWalletId', null, { domainId });
    steps.push(`masterWalletId_get:${setting.status}`);
    if (setting.status !== 200) {
      return {
        ok: false,
        code: 'master_wallet_missing',
        error: `masterWalletId setting unavailable (${setting.status})`,
      };
    }
    const value = String(unwrap(setting.data)?.value || '').trim();
    if (!value) {
      return { ok: false, code: 'master_wallet_missing', error: 'masterWalletId setting is empty' };
    }
    return { ok: true, walletId: value };
  }

  /**
   * Persist master wallet id + funded asset code into the project's runtime secret.
   * Fail closed — grants must not run against a derived coin or the owner's primary wallet.
   */
  async function persistRewardFunding(credentials, { walletId, assetCode } = {}) {
    if (!credentials) {
      return {
        ok: false,
        code: 'reward_funding_persist_failed',
        error: 'credential store required to persist FSG_SLYK_REWARD_ORIGIN_WALLET_ID / FSG_SLYK_REWARD_ASSET_CODE',
      };
    }
    try {
      let saved;
      if (typeof credentials.saveRewardFunding === 'function') {
        saved = await credentials.saveRewardFunding({ walletId, assetCode });
      } else if (typeof credentials.saveRewardOriginWalletId === 'function') {
        saved = await credentials.saveRewardOriginWalletId(walletId, { assetCode });
      } else {
        return {
          ok: false,
          code: 'reward_funding_persist_failed',
          error: 'credential store cannot persist reward funding secrets',
        };
      }
      if (!saved?.ok) {
        return {
          ok: false,
          code: saved?.code || 'reward_funding_persist_failed',
          error: saved?.error || 'failed to persist FSG_SLYK_REWARD_ORIGIN_WALLET_ID / FSG_SLYK_REWARD_ASSET_CODE',
          saved,
        };
      }
      return { ok: true, saved };
    } catch (err) {
      return {
        ok: false,
        code: 'reward_funding_persist_failed',
        error: err?.message || String(err),
      };
    }
  }

  /**
   * Read the balance of one asset on a wallet via GET /wallets/:id/balance.
   * Fail closed on lookup errors — never treat a failed check as "unfunded".
   */
  async function readWalletAssetBalance({ walletId, assetCode, apiKey }) {
    const api = createSlykPublicApi({
      apiKey,
      baseUrl: publicApi || config.slyk.baseUrl,
      fetchImpl,
      ownerEmail,
      originWalletId: walletId,
    });
    const bal = await api.request(
      'GET',
      `/wallets/${encodeURIComponent(walletId)}/balance?filter[assetCode]=${encodeURIComponent(assetCode)}`,
    );
    if (!bal.ok) {
      return {
        ok: false,
        code: 'wallet_balance_lookup_failed',
        error: `GET /wallets/:id/balance failed (${bal.status})`,
        status: bal.status,
      };
    }
    const rows = Array.isArray(bal.data) ? bal.data : (Array.isArray(bal.data?.data) ? bal.data.data : []);
    const hit = (rows || []).find((b) => String(b.assetCode || b.code).toLowerCase() === String(assetCode).toLowerCase());
    const available = Number(hit?.amount ?? hit?.balance ?? 0);
    return {
      ok: true,
      balance: Number.isFinite(available) ? available : 0,
      rows,
    };
  }

  /**
   * Idempotently fund the domain master wallet with the custom reward coin via
   * wallet-service POST /deposit (code internal:fsg-reward-funding — no admin emails).
   * Slyk does not dedupe deposits by externalReference; skip when balance > 0.
   * Never touches user wallets or cash assets.
   */
  async function fundRewardWallet({
    domainId,
    assetCode,
    walletId,
    amount = DEFAULT_REWARD_FUND_AMOUNT,
    steps = [],
    dryRun = false,
    apiKey = config.slyk.apiKey,
  } = {}) {
    if (!assetCode || !walletId) {
      return { ok: false, code: 'reward_fund_unconfigured', error: 'assetCode and walletId required to fund rewards' };
    }
    if (RESERVED_ASSET_CODES.has(String(assetCode).toLowerCase())) {
      return { ok: false, code: 'reward_fund_cash_blocked', error: `refusing to fund cash asset ${assetCode}` };
    }
    const externalReference = `fsg-kit-fund:${domainId}:${assetCode}`.slice(0, 120);
    if (dryRun) {
      steps.push('reward_fund:dry_run');
      return { ok: true, dryRun: true, walletId, assetCode, amount: String(amount), externalReference };
    }

    let balanceCheck;
    try {
      balanceCheck = await readWalletAssetBalance({ walletId, assetCode, apiKey });
    } catch (err) {
      return {
        ok: false,
        code: 'wallet_balance_lookup_failed',
        error: err?.message || String(err),
      };
    }
    if (!balanceCheck.ok) {
      steps.push(`reward_fund_balance:${balanceCheck.status || 'error'}`);
      return balanceCheck;
    }
    if (balanceCheck.balance > 0) {
      steps.push('reward_fund:already_funded');
      return {
        ok: true,
        dryRun: false,
        reused: true,
        walletId,
        assetCode,
        balance: balanceCheck.balance,
        externalReference,
      };
    }
    steps.push('reward_fund_balance:0');

    if (!bases.wallet) {
      return {
        ok: false,
        code: 'wallet_service_unconfigured',
        error: 'FSG_WALLET_SERVICE_URL required to fund the master reward wallet',
      };
    }

    const payload = {
      amount: String(amount),
      assetCode,
      code: REWARD_FUND_DEPOSIT_CODE,
      commit: true,
      destinationWalletId: walletId,
      externalReference,
      description: `fsg-kit reward float for ${assetCode}`,
    };
    const deposit = await call('wallet', 'POST', '/deposit', payload, { domainId });
    steps.push(`reward_fund_deposit:${deposit.status}`);
    if (deposit.status === 200 || deposit.status === 201) {
      return {
        ok: true,
        dryRun: false,
        reused: false,
        via: 'wallet-service',
        walletId,
        assetCode,
        amount: payload.amount,
        externalReference,
        deposit: unwrap(deposit.data),
      };
    }
    return {
      ok: false,
      code: 'reward_fund_failed',
      error: `reward funding failed (${deposit.status})`,
      status: deposit.status,
      detail: deposit.data,
    };
  }

  /**
   * Public signup with no approval step. The public options schema only accepts
   * requireApproval, so invitation settings cannot be carried into public mode; the
   * private(invites off) → public transition has no user-manager side effects.
   */
  async function openPublicSignup(domain, steps) {
    if (domain.signupMode === 'public') {
      steps.push('signup_mode:already_public');
      return { ok: true, signupMode: 'public', changed: false };
    }
    const res = await saas('POST', `/domains/${domain.id}/signup-mode`, {
      signupMode: 'public',
      options: { requireApproval: false },
    });
    steps.push(`signup_mode:${res.status}`);
    if (res.status !== 200) {
      return { ok: false, code: 'signup_mode_failed', error: `signup-mode public failed (${res.status})` };
    }
    return { ok: true, signupMode: 'public', changed: true };
  }

  async function enableShareTasks(domainId, amount, steps) {
    const enabled = [];
    for (const [name, id] of Object.entries(SHARE_TASK_IDS)) {
      const res = await call('store', 'PATCH', `/tasks/${id}`, { enabled: true, amount }, { domainId });
      steps.push(`task_${name}:${res.status}`);
      if (res.status !== 200) return { ok: false, code: 'share_task_failed', error: `enable task ${name} failed (${res.status})`, enabled };
      enabled.push(name);
    }
    return { ok: true, enabled };
  }

  /**
   * Ensure the project's tenant exists and is fully configured. `credentials` persists
   * secrets as they are produced: { load(), saveOwnerPassword(pw, extra), saveApiKey(key, extra) }.
   * Results never contain passwords or API keys.
   */
  async function ensureDomain({
    project = config.project,
    slug,
    name,
    dryRun = config.provisionDryRun ?? config.dryRun,
    isChild = false,
    parent = null,
    credentials,
    defaultCurrency = 'usd',
    openExistingSignup = Boolean(config.slyk.openExistingSignup),
  } = {}) {
    if (!project) return fail('project_required', 'ensureDomain requires the target project');
    if (isChild && parent && projectIdentity(project).key === projectIdentity(parent).key) {
      return fail('bad_request', 'child project must differ from its parent launcher');
    }
    const identity = projectIdentity(project);
    const tenant = slug || (project === config.project && config.slyk.domainSlug) || identity.tenant;
    const displayName = name || identity.name || tenant;
    const asset = rewardAssetFor({
      tenant,
      name: displayName,
      code: project === config.project ? config.slyk.rewardAssetCode : '',
      assetName: project === config.project ? config.slyk.rewardAssetName : '',
    });
    const taskAmount = String(config.slyk.shareTaskAmount || '10');
    const steps = [];

    if (dryRun) {
      let existing = null;
      if (bases.saas && !config.onLambda) {
        try { existing = await getDomainBySlug(tenant); } catch { existing = null; }
      }
      return {
        ok: true,
        dryRun: true,
        reused: Boolean(existing),
        domain: existing ? { id: existing.id, slug: existing.slug, status: existing.status } : { slug: tenant },
        ownerEmail,
        planned: existing ? [
          'reuse_existing',
          'marketing_deactivate',
          'disable_notifications',
          'reward_asset(reuse_or_create)',
          'defaultBonusAssetCode',
          `fund_reward_wallet(${DEFAULT_REWARD_FUND_AMOUNT})`,
        ] : [
          'validate', 'save_owner_password', 'create(emailDomains:null)', 'initialize(120s)',
          'marketing_deactivate', 'disable_notifications', 'setup(usd)', 'api_key',
          `reward_asset(${asset.code}, custom)`, 'defaultBonusAssetCode', 'enable_share_tasks',
          `fund_reward_wallet(${DEFAULT_REWARD_FUND_AMOUNT})`,
          'signup_mode(public, requireApproval:false)',
        ],
        rewardAsset: { code: asset.code, type: asset.type, redeemableForCash: false },
        sendInvite: false,
        sendConfirmation: false,
        sendNotification: false,
      };
    }

    const reach = describeReachability();
    if (!reach.ok) return fail(reach.code, reach.requirement, { reachability: reach, steps });
    if (reach.missing.length) {
      return fail(
        reach.missing.includes('setting-manager') || reach.missing.includes('event-manager')
          ? 'email_suppression_unavailable'
          : 'slyk_managers_unconfigured',
        `Slyk ${reach.missing.join(', ')} not reachable — refusing to provision (fail closed)`,
        { steps },
      );
    }
    if (!credentials) return fail('credential_store_missing', 'Secrets Manager credential store is required', { steps });
    if (!TASK_AMOUNT.test(taskAmount)) return fail('invalid_task_amount', `share task amount ${taskAmount} is invalid`, { steps });

    const stored = await credentials.load();
    if (stored?.code === 'secret_project_mismatch') return fail(stored.code, stored.error, { steps });

    let domain = await getDomainBySlug(tenant);
    if (domain) {
      const ownership = domainOwnedBy(domain, project, { isChild, parent });
      if (!ownership.ok) {
        return fail(
          'slyk_domain_taken',
          `Slyk tenant ${tenant} is not owned by ${identity.key} (owner: ${ownership.owner || 'unrecorded'}); refusing takeover`,
          { domain: { id: domain.id, slug: domain.slug, status: domain.status }, steps },
        );
      }
    }
    const kitManaged = !domain || domain.metadata?.createdBy === 'fsg-kit';

    if (!domain) {
      const avail = await validateSlug(tenant);
      steps.push(`validate:${avail.status}`);
      if (!avail.free) return fail('slug_unavailable', `slug ${tenant} not available`, { steps });

      const password = stored?.ownerPassword || makePassword();
      const saved = await credentials.saveOwnerPassword(password, { slug: tenant });
      steps.push('owner_password_saved');
      if (!saved?.ok) return fail('owner_password_not_saved', 'could not save owner password before create', { steps });

      const created = await saas('POST', '/domains', {
        name: displayName,
        slug: tenant,
        email: ownerEmail,
        ownerName,
        password,
        signupMode: 'private',
        options: { allowUsersToSendInvitations: false, emailDomains: null },
        metadata: {
          createdBy: 'fsg-kit',
          fsgProject: true,
          fsg_project: identity.key,
          fsg_launcher: parent || config.launcher || config.project,
        },
      });
      steps.push(`create:${created.status}`);
      if (created.status !== 200 && created.status !== 201) {
        return fail('create_failed', `POST /domains failed (${created.status})`, { detail: created.data, steps });
      }
      domain = unwrap(created.data);
      await credentials.saveOwnerPassword(password, { slug: tenant, domainId: domain.id });
    }
    const domainId = domain.id;
    const summary = () => ({ id: domainId, slug: tenant, status: domain.status });

    let suppressed = false;
    if (!kitManaged && domain.status === 'ready') {
      steps.push('reuse_ready_registry_tenant');
      // Always suppress emails before reward/funding work on existing tenants.
      if (!(await marketingDeactivate(domainId, steps))) {
        return fail('marketing_deactivate_failed', 'could not deactivate marketing integration; refusing reward setup', { domain: summary(), steps });
      }
      const blocked = await killSwitches(domainId, steps);
      if (blocked) {
        return fail('email_suppression_failed', `could not set ${blocked}; refusing reward setup (fail closed)`, { domain: summary(), steps });
      }
      suppressed = true;
    } else {
      if (['pending', 'failed'].includes(domain.status)) {
        let init;
        try {
          init = await saas('POST', `/domains/${domainId}/initialize`, {}, { timeoutMs: INITIALIZE_TIMEOUT_MS });
        } catch (err) {
          init = { status: err?.name === 'TimeoutError' ? 'timeout' : 'error' };
        }
        steps.push(`initialize:${init.status}`);
        const after = await getDomainBySlug(tenant);
        if (after) domain = after;
        if (init.status !== 200 && !['unconfigured', 'ready'].includes(domain.status)) {
          return fail('initialize_failed', `initialize failed (${init.status}); retry is safe`, { domain: summary(), steps });
        }
        if (domain.status === 'pending' || domain.status === 'failed') domain = { ...domain, status: 'unconfigured' };
      }

      if (!(await marketingDeactivate(domainId, steps))) {
        return fail('marketing_deactivate_failed', 'could not deactivate marketing integration; refusing setup', { domain: summary(), steps });
      }
      const blocked = await killSwitches(domainId, steps);
      if (blocked) {
        return fail('email_suppression_failed', `could not set ${blocked}; refusing setup (fail closed)`, { domain: summary(), steps });
      }
      suppressed = true;
      if (domain.status !== 'ready') {
        const setup = await saas('POST', `/domains/${domainId}/setup`, { defaultCurrency });
        steps.push(`setup:${setup.status}`);
        if (setup.status !== 200) return fail('setup_failed', `setup failed (${setup.status})`, { domain: summary(), steps });
        domain = { ...domain, status: 'ready' };
      }
    }

    let apiKeyPresent = Boolean(stored?.apiKey);
    let resolvedApiKey = stored?.apiKey || '';
    if (apiKeyPresent) {
      steps.push('api_key:reuse');
      if (stored.syncApiKey) {
        const synced = await credentials.saveApiKey(stored.apiKey, { slug: tenant, domainId });
        steps.push('api_key:synced_to_runtime_secret');
        if (!synced?.ok) return fail('api_key_not_saved', 'reused API key could not be written to the runtime secret', { domain: summary(), steps });
      }
    } else {
      const keyRes = await saas('POST', `/domains/${domainId}/credentials/api-key`, {
        description: `fsg-kit provisioner for ${tenant}`,
      });
      steps.push(`api_key:${keyRes.status}`);
      const minted = keyRes.status === 200 || keyRes.status === 201 ? unwrap(keyRes.data) : null;
      const apiKey = minted?.metadata?.apiKey || minted?.apiKey || null;
      if (!apiKey) return fail('api_key_failed', `api-key mint failed (${keyRes.status})`, { domain: summary(), steps });
      const saved = await credentials.saveApiKey(apiKey, { slug: tenant, domainId, credentialId: minted?.id });
      if (!saved?.ok) return fail('api_key_not_saved', 'minted API key could not be stored', { domain: summary(), steps });
      resolvedApiKey = apiKey;
      apiKeyPresent = true;
    }

    // Reward asset + funding for kit-managed and pre-existing ready tenants alike.
    let rewards = null;
    {
      const assetRes = await ensureRewardAsset(domainId, asset, steps);
      if (!assetRes.ok) return fail(assetRes.code, assetRes.error, { domain: summary(), steps });
      const bonus = await call('setting', 'PATCH', '/settings/defaultBonusAssetCode', { value: assetRes.code }, { domainId });
      steps.push(`defaultBonusAssetCode:${bonus.status}`);
      if (bonus.status !== 200) {
        return fail('bonus_asset_setting_failed', `defaultBonusAssetCode failed (${bonus.status})`, { domain: summary(), steps });
      }
      let shareTasks = { enabled: [], skipped: !kitManaged };
      if (kitManaged) {
        const tasks = await enableShareTasks(domainId, taskAmount, steps);
        if (!tasks.ok) return fail(tasks.code, tasks.error, { domain: summary(), steps });
        shareTasks = tasks;
      } else {
        steps.push('share_tasks:skipped_existing_tenant');
      }

      const freshCreds = await credentials.load().catch(() => null);
      const apiKeyForFund = resolvedApiKey || freshCreds?.apiKey || config.slyk.apiKey || '';
      if (!apiKeyForFund) {
        return fail('slyk_api_key_missing', 'API key required to fund the reward wallet', { domain: summary(), steps });
      }
      // Pay/fund from the domain master wallet (setting masterWalletId), not the owner's primary.
      const master = await resolveMasterWalletId(domainId, steps);
      if (!master.ok) return fail(master.code, master.error, { domain: summary(), steps });
      const walletId = master.walletId;
      const funding = await fundRewardWallet({
        domainId,
        assetCode: assetRes.code,
        walletId,
        amount: DEFAULT_REWARD_FUND_AMOUNT,
        steps,
        dryRun: false,
        apiKey: apiKeyForFund,
      });
      if (!funding.ok) return fail(funding.code, funding.error, { domain: summary(), steps, funding });
      // Persist master wallet + actual funded coin so grants match funding (cmv≠cmvcoin).
      const persist = await persistRewardFunding(credentials, {
        walletId,
        assetCode: assetRes.code,
      });
      if (!persist.ok) {
        return fail(persist.code, persist.error, { domain: summary(), steps, persist });
      }

      rewards = {
        assetCode: assetRes.code,
        type: 'custom',
        redeemableForCash: false,
        reused: Boolean(assetRes.reused),
        shareTasks: shareTasks.enabled || [],
        funding,
        originWalletId: walletId,
      };
    }

    let signup = {
      signupMode: domain.signupMode || 'private',
      changed: false,
      skipped: 'existing tenant; set FSG_SLYK_OPEN_EXISTING_SIGNUP=1 to switch it to public signup',
    };
    if (kitManaged || openExistingSignup) {
      if (!suppressed) {
        return fail('email_suppression_unverified', 'notifications/marketing not disabled in this run; refusing signup change', { domain: summary(), steps });
      }
      signup = await openPublicSignup(domain, steps);
      if (!signup.ok) return fail(signup.code, signup.error, { domain: summary(), steps });
    }
    signup.invitations = 'no invites sent by provisioning; invite emails suppressed by disableUserNotifications';

    return {
      ok: true,
      dryRun: false,
      reused: steps.every((s) => !s.startsWith('create:')),
      domain: summary(),
      ownerEmail,
      apiKeyPresent,
      rewards,
      signup,
      steps,
      publicApi,
    };
  }

  /**
   * Ensure shared Stripe webhook URLs exist on the platform account.
   * Create missing only — never delete or recreate (matches fs-payment-manager ensureSlykWebhooks).
   */
  async function ensureSharedWebhooks({
    stripe,
    urls = config.stripe.sharedWebhookUrls,
    dryRun = config.provisionDryRun ?? config.dryRun,
  } = {}) {
    const required = [
      { url: urls[0], events: ['payment_intent.succeeded'] },
      { url: urls[1], events: ['payment_intent.payment_failed'] },
    ].filter((r) => r.url);
    const note = 'Shared Slyk webhooks are never deleted or recreated.';

    if (dryRun) return { ok: true, dryRun: true, action: 'ensure_only', required: required.map((r) => r.url), note };
    if (!stripe) {
      return { ok: false, dryRun: false, action: 'ensure_only', code: 'stripe_missing', error: 'Stripe client required to ensure shared webhooks', note };
    }

    const listed = await stripe.webhookEndpoints.list({ limit: 100 });
    const existing = listed.data || [];
    const created = [];
    const present = [];
    for (const req of required) {
      const hit = existing.find((w) => {
        const ev = w.enabled_events || [];
        return w.url === req.url && (ev.includes(req.events[0]) || ev.includes('*'));
      });
      if (hit) {
        present.push(req.url);
        continue;
      }
      const wh = await stripe.webhookEndpoints.create({
        url: req.url,
        enabled_events: req.events,
        description: 'fsg-kit ensure-only Slyk shared webhook',
      });
      created.push({ id: wh.id, url: req.url });
    }
    return { ok: true, dryRun: false, action: 'ensure_only', present, created, note };
  }

  const publicClient = () => createSlykPublicApi({
    apiKey: config.slyk.apiKey,
    baseUrl: publicApi || config.slyk.baseUrl || 'https://api.slyk.io',
    fetchImpl,
    ownerEmail,
    originWalletId: config.slyk.rewardOriginWalletId || '',
  });

  /**
   * Safe admin entry: ensure reward asset exists and fund the payer wallet.
   * Intended for existing launchers prepared after the kit landed.
   */
  async function ensureRewardFunding({
    project = config.project,
    amount = DEFAULT_REWARD_FUND_AMOUNT,
    dryRun = config.provisionDryRun ?? config.dryRun,
    credentials,
  } = {}) {
    const identity = projectIdentity(project);
    const domain = await getDomainBySlug(identity.tenant);
    if (!domain?.id) {
      return { ok: false, code: 'domain_not_found', error: `no Slyk tenant for ${identity.key}` };
    }
    const steps = [];
    if (!(await marketingDeactivate(domain.id, steps))) {
      return { ok: false, code: 'marketing_deactivate_failed', error: 'could not deactivate marketing', steps };
    }
    const blocked = await killSwitches(domain.id, steps);
    if (blocked) {
      return { ok: false, code: 'email_suppression_failed', error: `could not set ${blocked}`, steps };
    }
    const preferred = rewardAssetFor({
      tenant: identity.tenant,
      name: identity.name,
      code: project === config.project ? config.slyk.rewardAssetCode : '',
      assetName: project === config.project ? config.slyk.rewardAssetName : '',
    });
    const assetRes = await ensureRewardAsset(domain.id, preferred, steps);
    if (!assetRes.ok) return { ...assetRes, steps };
    const bonus = await call('setting', 'PATCH', '/settings/defaultBonusAssetCode', { value: assetRes.code }, { domainId: domain.id });
    steps.push(`defaultBonusAssetCode:${bonus.status}`);
    if (bonus.status !== 200) {
      return { ok: false, code: 'bonus_asset_setting_failed', error: `defaultBonusAssetCode failed (${bonus.status})`, steps };
    }
    const stored = credentials ? await credentials.load() : null;
    const apiKey = stored?.apiKey || config.slyk.apiKey || '';
    if (!apiKey && !dryRun) {
      return { ok: false, code: 'slyk_api_key_missing', error: 'project Slyk API key required to resolve/fund wallets', steps };
    }
    let walletId = 'dry-run-wallet';
    if (!dryRun) {
      const master = await resolveMasterWalletId(domain.id, steps);
      if (!master.ok) return { ...master, steps };
      walletId = master.walletId;
    } else {
      steps.push('masterWalletId_get:dry_run');
    }
    const funding = await fundRewardWallet({
      domainId: domain.id,
      assetCode: assetRes.code,
      walletId,
      amount,
      steps,
      dryRun,
      apiKey,
    });
    let persist = { ok: true, skipped: true };
    if (funding.ok && walletId !== 'dry-run-wallet') {
      persist = await persistRewardFunding(credentials, {
        walletId,
        assetCode: assetRes.code,
      });
      if (!persist.ok) {
        return {
          ok: false,
          dryRun: Boolean(dryRun),
          project: identity.key,
          tenant: identity.tenant,
          domainId: domain.id,
          assetCode: assetRes.code,
          walletId,
          funding,
          persist,
          steps,
          code: persist.code,
          error: persist.error,
        };
      }
    }
    return {
      ok: funding.ok,
      dryRun: Boolean(dryRun),
      project: identity.key,
      tenant: identity.tenant,
      domainId: domain.id,
      assetCode: assetRes.code,
      walletId,
      funding,
      persist,
      steps,
      ...(funding.ok ? {} : { code: funding.code, error: funding.error }),
    };
  }

  return {
    ownerEmail,
    saasManagerUrl: bases.saas || null,
    settingManagerUrl: bases.setting || null,
    getDomainBySlug,
    validateSlug,
    ensureDomain,
    ensureSharedWebhooks,
    ensureRewardFunding,
    fundRewardWallet,
    describeReachability,
    domainOwnedBy,
    // Public API helpers (reward transfers) — same shapes as createSlykPublicApi.
    walletIdForUser: (userId) => publicClient().walletIdForUser(userId),
    originWalletId: () => publicClient().originWalletId(),
    ensureRewardAssetCode: (code) => publicClient().ensureRewardAssetCode(code),
    findTransferByExternalReference: (ref) => publicClient().findTransferByExternalReference(ref),
    transferReward: (args) => publicClient().transferReward(args),
  };
}
