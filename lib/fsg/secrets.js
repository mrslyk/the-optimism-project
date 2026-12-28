import { slykSecretId, runtimeSecretId } from './config.js';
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
