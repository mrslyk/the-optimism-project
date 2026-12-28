import { createHash, randomBytes } from 'node:crypto';
import { ConditionFailed } from './store.js';
import { projectIdentity } from './resources.js';

export function hashRollupToken(token) {
  return createHash('sha256').update(String(token || '')).digest('hex');
}

/** Ensure a launcher base URL ends with /fsg-upside-rollup. */
export function normalizeRollupUrl(url) {
  const raw = String(url || '').trim().replace(/\/$/, '');
  if (!raw) return '';
  return /fsg-upside-rollup$/i.test(raw) ? raw : `${raw}/fsg-upside-rollup`;
}

export function normalizePublicUrl(url) {
  return String(url || '').trim().replace(/\/$/, '');
}

/**
 * Resolve a launcher public HTTPS origin for rollup/callback defaults.
 * Prefer stored FSG_PUBLIC_URL; fall back to the first registered callback origin
 * so launchers provisioned before FSG_PUBLIC_URL was auto-written still work.
 */
export function resolveLauncherPublicUrl({ publicUrl, callbackOrigins = [] } = {}) {
  const fromSecret = normalizePublicUrl(publicUrl);
  if (fromSecret) return fromSecret;
  for (const raw of callbackOrigins) {
    try {
      const value = String(raw || '').trim();
      if (!value) continue;
      const u = new URL(value.includes('://') ? value : `https://${value}`);
      if (u.protocol !== 'https:') continue;
      return normalizePublicUrl(u.origin);
    } catch {
      // ignore malformed origins
    }
  }
  return '';
}

/**
 * Mint a per-child rollup credential on the launcher store and return the plaintext
 * token for the child's runtime secret. The token only authorizes upside rollups
 * for that childProject — never reward grants.
 *
 * Re-seeds (callback retries, duplicate slyk_domain) must NOT rotate the hash —
 * that would invalidate a token the child may already be using.
 */
export async function issueChildRollupCredential({
  launcherStore,
  launcher,
  child,
  launcherPublicUrl,
} = {}) {
  const launcherKey = projectIdentity(launcher).key;
  const childKey = projectIdentity(child).key;
  if (!launcherStore || !launcherKey || !childKey) {
    return { ok: false, code: 'rollup_cred_unconfigured', error: 'launcher store/child required' };
  }
  const base = normalizePublicUrl(launcherPublicUrl);
  if (!base) {
    return { ok: false, code: 'launcher_public_url_missing', error: 'launcher FSG_PUBLIC_URL required to seed rollup' };
  }
  const token = randomBytes(24).toString('base64url');
  const tokenHash = hashRollupToken(token);
  try {
    await launcherStore.putItem(launcherKey, 'UPSIDE_ROLLUP_CRED', childKey, {
      child: childKey,
      launcher: launcherKey,
      tokenHash,
      createdAt: new Date().toISOString(),
    }, { ifAbsent: true });
    return {
      ok: true,
      token,
      reused: false,
      child: childKey,
      launcherRollupUrl: normalizeRollupUrl(base),
      launcherUrl: base,
    };
  } catch (err) {
    if (!(err instanceof ConditionFailed)) throw err;
    // Preserve the existing hash — retries must not invalidate a live child token.
    const existing = await launcherStore.getItem(launcherKey, 'UPSIDE_ROLLUP_CRED', childKey);
    return {
      ok: true,
      token: null,
      reused: true,
      tokenHash: existing?.tokenHash || null,
      child: childKey,
      launcherRollupUrl: normalizeRollupUrl(base),
      launcherUrl: base,
    };
  }
}

export async function verifyChildRollupCredential({ store, launcher, child, bearer } = {}) {
  if (!store || !bearer || !child) return false;
  const launcherKey = projectIdentity(launcher).key;
  const childKey = projectIdentity(child).key;
  const cred = await store.getItem(launcherKey, 'UPSIDE_ROLLUP_CRED', childKey);
  if (!cred?.tokenHash) return false;
  return cred.tokenHash === hashRollupToken(bearer);
}

/**
 * Issue a per-child rollup credential and merge URL/token into the child's runtime secret.
 * Used by both child_launch (provision.js) and slyk_domain (ops-worker).
 */
export async function seedChildRollupCredentials({
  launcherStore,
  secrets,
  launcher,
  child,
  secretId = null,
  launcherPublicUrl = '',
  callbackOrigins = [],
  dryRun = false,
} = {}) {
  if (dryRun) {
    return { ok: true, dryRun: true, planned: 'issue UPSIDE_ROLLUP_CRED + child runtime secrets' };
  }
  const publicUrl = resolveLauncherPublicUrl({ publicUrl: launcherPublicUrl, callbackOrigins });
  const issued = await issueChildRollupCredential({
    launcherStore,
    launcher,
    child,
    launcherPublicUrl: publicUrl,
  });
  if (!issued.ok) return issued;
  if (!secrets?.putRuntimeSecrets) {
    return { ok: false, code: 'rollup_secrets_missing', error: 'secrets client required to store rollup token' };
  }

  const values = {
    FSG_LAUNCHER_ROLLUP_URL: issued.launcherRollupUrl,
    FSG_LAUNCHER_URL: issued.launcherUrl,
  };
  let tokenStored = false;
  let tokenPreserved = false;
  if (issued.token) {
    values.FSG_UPSIDE_ROLLUP_TOKEN = issued.token;
    tokenStored = true;
  } else {
    // Cred already existed — keep the child's token if it still matches the stored hash.
    const loaded = secrets.loadRuntimeSecrets
      ? await secrets.loadRuntimeSecrets({ project: child, secretId: secretId || undefined }).catch(() => null)
      : null;
    const existingToken = loaded?.values?.FSG_UPSIDE_ROLLUP_TOKEN || '';
    if (existingToken && issued.tokenHash && hashRollupToken(existingToken) === issued.tokenHash) {
      tokenPreserved = true;
    } else if (!existingToken && issued.tokenHash) {
      // Store has a hash but the child never received the plaintext (interrupted first seed).
      // Mint once so the child can proceed — not a callback-retry of a working child.
      const recovery = randomBytes(24).toString('base64url');
      await launcherStore.updateItem(
        projectIdentity(launcher).key,
        'UPSIDE_ROLLUP_CRED',
        projectIdentity(child).key,
        { tokenHash: hashRollupToken(recovery), recoveredAt: new Date().toISOString() },
      );
      values.FSG_UPSIDE_ROLLUP_TOKEN = recovery;
      tokenStored = true;
    } else if (existingToken) {
      // Child has a token that doesn't match (shouldn't happen if we never rotate). Keep it.
      tokenPreserved = true;
    } else {
      return {
        ok: false,
        code: 'rollup_token_unavailable',
        error: 'rollup credential exists but child has no usable token; refusing to rotate on retry',
      };
    }
  }

  const put = await secrets.putRuntimeSecrets({
    project: child,
    secretId: secretId || undefined,
    values,
    dryRun: false,
  });
  if (!put.ok) {
    return { ok: false, code: 'rollup_secrets_failed', error: put.error || 'failed to store rollup secrets' };
  }
  return {
    ok: true,
    child: issued.child,
    launcher: projectIdentity(launcher).key,
    launcherRollupUrl: issued.launcherRollupUrl,
    launcherUrl: issued.launcherUrl,
    tokenStored,
    tokenPreserved,
    reused: Boolean(issued.reused),
    secretId: put.secretId,
  };
}
