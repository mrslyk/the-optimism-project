export function getSlykConfig() {
  const apiKey = process.env.SLYK_API_KEY;
  const host = process.env.SLYK_API_HOST || 'api.slyk.io';
  return { apiKey, host };
}

const RESERVED_CASH_ASSET_CODES = new Set(['usd', 'eur', 'gbp', 'btc', 'eth', 'usdc', 'usdt']);

export function isCustomNonCashAsset(asset) {
  if (!asset) return false;
  const code = String(asset.code || '').toLowerCase();
  if (!code || RESERVED_CASH_ASSET_CODES.has(code)) return false;
  return String(asset.type || '').toLowerCase() === 'custom';
}

export function rewardAssetCode() {
  // Prefer the funded coin from the shared worker / runtime secret.
  return (
    process.env.FSG_SLYK_REWARD_ASSET_CODE
    || process.env.SLYK_REWARD_ASSET_CODE
    || process.env.OPTIMISM_REWARD_ASSET
    || 'optimism'
  );
}

export function rewardAssetSymbol() {
  const code = rewardAssetCode();
  return process.env.OPTIMISM_REWARD_SYMBOL || process.env.FSG_SLYK_REWARD_ASSET_SYMBOL || code.slice(0, 16).toUpperCase();
}

async function parseResponse(res, path) {
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not json */
  }
  if (!res.ok) {
    const message =
      json?.message ||
      json?.code ||
      (json?.errors ? JSON.stringify(json.errors) : null) ||
      text ||
      `Slyk ${path} failed: ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json?.data ?? json;
}

/**
 * @param {'user'|'apikey'} authMode - reward transfers and master-wallet reads must use apikey
 */
export async function slykRequest(method, path, { body, params, token, apiKey: apiKeyOverride, authMode } = {}) {
  const { apiKey, host } = getSlykConfig();
  const key = apiKeyOverride || apiKey;
  const preferApikey = authMode === 'apikey' || (!token && Boolean(key));

  if (preferApikey && !key) {
    throw new Error('SLYK_API_KEY not configured');
  }
  if (!preferApikey && !token && !key) {
    throw new Error('SLYK_API_KEY not configured');
  }

  const url = new URL(`https://${host}${path}`);
  for (const [k, value] of Object.entries(params || {})) {
    if (value != null) url.searchParams.set(k, String(value));
  }

  const headers = { 'Content-Type': 'application/json' };
  // Master/admin operations: always apikey — never end-user Bearer.
  if (preferApikey || authMode === 'apikey') {
    headers.apikey = key;
  } else if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else {
    headers.apikey = key;
  }

  const res = await fetch(url.toString(), {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });

  return parseResponse(res, path);
}

export async function slykGet(path, params = {}, opts = {}) {
  return slykRequest('GET', path, { params, token: opts.token, apiKey: opts.apiKey, authMode: opts.authMode });
}

export async function slykPost(path, body = {}, opts = {}) {
  return slykRequest('POST', path, { body, token: opts.token, apiKey: opts.apiKey, authMode: opts.authMode });
}

export async function slykPatch(path, body = {}, opts = {}) {
  return slykRequest('PATCH', path, { body, token: opts.token, apiKey: opts.apiKey, authMode: opts.authMode });
}

/**
 * List with Slyk field filters: filter[<field>]=value (not filter[0][name]/value]).
 */
export async function slykList(path, { page = 1, size = 20, filters = [], token, apiKey, authMode } = {}) {
  const params = {
    'page[number]': page,
    'page[size]': size,
  };
  for (const filter of filters || []) {
    if (!filter?.name) continue;
    params[`filter[${filter.name}]`] = filter.value;
  }
  const data = await slykGet(path, params, { token, apiKey, authMode });
  return Array.isArray(data) ? data : [];
}

export async function getWalletBalances(walletId, opts = {}) {
  const data = await slykGet(`/wallets/${walletId}/balance`, {}, opts);
  return Array.isArray(data) ? data : [];
}

export function balanceOf(balances, assetCode) {
  const row = (balances || []).find((b) => b.assetCode === assetCode);
  return row ? String(row.amount) : '0';
}

/** Master wallet id for the tenant bound to the given apikey (never Bearer). */
export async function getMasterWalletId(opts = {}) {
  const settings = await slykList('/settings', {
    page: 1,
    size: 100,
    apiKey: opts.apiKey,
    authMode: 'apikey',
  });
  return settings.find((s) => s.code === 'masterWalletId')?.value || null;
}

/**
 * Find transactions by externalReference using filter[externalReference]=id.
 * Returns only rows whose externalReference exactly matches.
 */
export async function findTransactionsByExternalReference(externalReference, opts = {}) {
  const ref = String(externalReference || '');
  if (!ref) return [];
  const rows = await slykList('/transactions', {
    page: 1,
    size: 50,
    filters: [{ name: 'externalReference', value: ref }],
    apiKey: opts.apiKey,
    authMode: 'apikey',
  });
  return (rows || []).filter((r) => String(r?.externalReference || '') === ref);
}

/** Slyk POST /tasks — required fields only; extra keys are rejected by the API. */
export function assertSlykTaskCreateBody(body = {}) {
  const name = body.name || body.title;
  const description = body.description;
  const amount = body.amount != null ? String(body.amount) : null;
  const type = body.type || 'automatic';
  if (!name || description == null || description === '' || amount == null || !type) {
    const err = new Error('Slyk task create requires name, description, amount, and type');
    err.status = 400;
    err.code = 'slyk_task_schema';
    throw err;
  }
  const allowed = new Set(['name', 'description', 'amount', 'type']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key) && key !== 'title') {
      // Drop known aliases; reject unexpected extras before they hit Slyk.
      if (key === 'assetCode' || key === 'title' || key === 'code') continue;
      const err = new Error(`Slyk task create rejects extra field: ${key}`);
      err.status = 400;
      err.code = 'slyk_task_schema';
      throw err;
    }
  }
  return { name: String(name), description: String(description), amount: String(amount), type: String(type) };
}

/** Slyk POST /assets — type must be 'custom'; no `custom: true` boolean. */
export function assertSlykAssetCreateBody(body = {}) {
  const code = body.code;
  const name = body.name || body.symbol || code;
  const symbol = body.symbol || String(code || '').slice(0, 6).toUpperCase();
  const decimalPlaces = body.decimalPlaces ?? 0;
  const type = body.type === 'custom' ? 'custom' : body.type;
  if (!code || !name || !symbol || type !== 'custom') {
    const err = new Error("Slyk asset create requires code, name, symbol, and type: 'custom'");
    err.status = 400;
    err.code = 'slyk_asset_schema';
    throw err;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'custom')) {
    const err = new Error('Slyk asset create rejects custom boolean — use type: \"custom\"');
    err.status = 400;
    err.code = 'slyk_asset_schema';
    throw err;
  }
  return {
    code: String(code),
    name: String(name),
    symbol: String(symbol),
    decimalPlaces: Number(decimalPlaces) || 0,
    type: 'custom',
  };
}

/**
 * Build a tenant-scoped Slyk admin client (child or launcher) that always sends apikey.
 * Used for task create/list, settings, assets, users, and reward transfers on that tenant.
 */
export function createSlykApiClient({ apiKey, host } = {}) {
  if (!apiKey) throw new Error('createSlykApiClient requires apiKey');
  const opts = { apiKey, authMode: 'apikey' };
  return {
    apiKey,
    host: host || getSlykConfig().host,
    async listTasks() {
      return slykList('/tasks', { page: 1, size: 100, ...opts });
    },
    async getTask(taskId) {
      return slykGet(`/tasks/${encodeURIComponent(taskId)}`, {}, opts);
    },
    async createTask(body) {
      // Slyk task create: only name, description, amount, type — extra fields are rejected.
      const payload = assertSlykTaskCreateBody(body);
      return slykPost('/tasks', payload, opts);
    },
    async patchTask(taskId, body) {
      return slykPatch(`/tasks/${encodeURIComponent(taskId)}`, body, opts);
    },
    async disableTask(taskId) {
      return this.patchTask(taskId, { enabled: false });
    },
    async completeTask(taskId, body) {
      return slykPost(`/tasks/${encodeURIComponent(taskId)}/complete`, body, opts);
    },
    async getAsset(code) {
      return slykGet(`/assets/${encodeURIComponent(code)}`, {}, opts);
    },
    async listAssets({ page = 1, size = 100 } = {}) {
      return slykList('/assets', { page, size, ...opts });
    },
    async createAsset(body) {
      const payload = assertSlykAssetCreateBody(body);
      return slykPost('/assets', payload, opts);
    },
    /**
     * Resolve the funded non-cash custom coin only.
     * Never reuse usd/cash defaultBonusAssetCode or an arbitrary sole custom asset.
     */
    async ensureAsset(asset) {
      const code = String(asset?.code || '').toLowerCase();
      if (!code) throw new Error('asset.code required');
      if (RESERVED_CASH_ASSET_CODES.has(code)) {
        const err = new Error(`Refusing cash/reserved asset code ${code}`);
        err.status = 400;
        err.code = 'reward_asset_reserved';
        throw err;
      }
      try {
        const existing = await this.getAsset(code);
        if (isCustomNonCashAsset(existing)) {
          return { asset: existing, created: false };
        }
        if (existing?.code || existing?.id) {
          const err = new Error(`Asset ${code} exists but is not a custom non-cash coin`);
          err.status = 409;
          err.code = 'reward_asset_not_custom';
          throw err;
        }
      } catch (err) {
        if (err.code === 'reward_asset_not_custom') throw err;
        if (err.status && err.status !== 404) throw err;
      }
      try {
        const listed = await this.listAssets();
        const exact = (listed || []).find((a) => String(a?.code || '').toLowerCase() === code);
        if (isCustomNonCashAsset(exact)) return { asset: exact, created: false };
      } catch {
        /* create below */
      }
      const created = await this.createAsset({
        code,
        name: asset.name || asset.symbol || code,
        symbol: asset.symbol || String(code).slice(0, 6).toUpperCase(),
        decimalPlaces: asset.decimalPlaces ?? 0,
        type: 'custom',
      });
      return { asset: created, created: true };
    },
    async patchSettings(map) {
      const results = [];
      for (const [code, value] of Object.entries(map || {})) {
        results.push(await slykPatch(`/settings/${encodeURIComponent(code)}`, { value }, opts));
      }
      return results;
    },
    async listUsers({ email, page = 1, size = 20 } = {}) {
      const filters = email ? [{ name: 'email', value: String(email).trim().toLowerCase() }] : [];
      return slykList('/users', { page, size, filters, ...opts });
    },
    async createUser(body) {
      return slykPost('/users', body, opts);
    },
    async getUser(userId) {
      return slykGet(`/users/${encodeURIComponent(userId)}`, {}, opts);
    },
    async transfer(path, body) {
      return slykPost(path, body, opts);
    },
    async getMasterWalletId() {
      return getMasterWalletId(opts);
    },
    async findTransactionsByExternalReference(ref) {
      return findTransactionsByExternalReference(ref, opts);
    },
  };
}

/** Admin transfer helper — always apikey, never end-user Bearer. */
export async function slykAdminTransfer(path, body, { apiKey } = {}) {
  return slykPost(path, body, { apiKey, authMode: 'apikey' });
}
