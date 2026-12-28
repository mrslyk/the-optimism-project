export function getSlykConfig() {
  const apiKey = process.env.SLYK_API_KEY;
  const host = process.env.SLYK_API_HOST || 'api.slyk.io';
  return { apiKey, host };
}

export function rewardAssetCode() {
  // Provisioned optimism.slyk.io tenant uses the `optimism` reward asset (never cash).
  return process.env.OPTIMISM_REWARD_ASSET || 'optimism';
}

export function rewardAssetSymbol() {
  return process.env.OPTIMISM_REWARD_SYMBOL || 'OPTIMISM';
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
      return slykPost('/tasks', body, opts);
    },
    async completeTask(taskId, body) {
      return slykPost(`/tasks/${encodeURIComponent(taskId)}/complete`, body, opts);
    },
    async getAsset(code) {
      return slykGet(`/assets/${encodeURIComponent(code)}`, {}, opts);
    },
    async createAsset(body) {
      return slykPost('/assets', body, opts);
    },
    async ensureAsset(asset) {
      const code = asset?.code;
      if (!code) throw new Error('asset.code required');
      try {
        const existing = await this.getAsset(code);
        if (existing?.code || existing?.id) return { asset: existing, created: false };
      } catch (err) {
        if (err.status && err.status !== 404) throw err;
      }
      const created = await this.createAsset({
        code,
        name: asset.name || asset.symbol || code,
        symbol: asset.symbol || String(code).slice(0, 6).toUpperCase(),
        decimalPlaces: asset.decimalPlaces ?? 0,
        custom: true,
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
