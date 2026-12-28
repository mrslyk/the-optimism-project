/**
 * Persist child Slyk credentials on the launcher registry from the worker-written
 * child runtime secret (SLYK_API_KEY / FSG_SLYK_REWARD_ASSET_CODE). Live queue
 * launches no longer call the vendored provision.js child_slyk write path.
 */
import { MAIN_TENANT } from '../fsg/tenant.js';
import { projectRewardAsset } from './economy.js';
import { runtimeSecretId } from '../fsg/config.js';

function now() {
  return new Date().toISOString();
}

/**
 * Load the child's runtime secret (least-privilege GetSecretValue on that id)
 * and upsert MAIN_TENANT/child_slyk/<child> for launcher reward routes.
 */
export async function syncChildSlykFromRuntimeSecret(fsg, child, {
  secretsClient = null,
} = {}) {
  const project = String(child || '')
    .trim()
    .toLowerCase();
  if (!fsg?.store || !project) {
    return { ok: false, code: 'bad_request', error: 'child required' };
  }

  const secretId = runtimeSecretId(project);
  let values = {};

  if (fsg.secrets?.loadRuntimeSecrets) {
    const loaded = await fsg.secrets
      .loadRuntimeSecrets({ project, secretId })
      .catch(() => null);
    values = loaded?.values || {};
  } else if (secretsClient) {
    const { GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
    const out = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
    const raw = out.SecretString || Buffer.from(out.SecretBinary || '', 'base64').toString('utf8');
    values = JSON.parse(raw || '{}');
  } else {
    return { ok: false, code: 'secrets_unavailable', error: 'no secrets client' };
  }

  const apiKey = values.SLYK_API_KEY || values.slykApiKey || null;
  if (!apiKey) {
    return {
      ok: false,
      code: 'child_runtime_api_key_missing',
      error: `SLYK_API_KEY missing in ${secretId}`,
      secretId,
    };
  }

  const derived = projectRewardAsset(project, { isLauncher: false });
  const rewardAssetCode =
    values.FSG_SLYK_REWARD_ASSET_CODE
    || values.SLYK_REWARD_ASSET_CODE
    || derived.code;

  const row = {
    project,
    apiKey: String(apiKey),
    apiKeyPresent: true,
    domainId: values.FSG_SLYK_DOMAIN_ID || values.domainId || null,
    rewardAssetCode: String(rewardAssetCode).toLowerCase(),
    rewardAssetSymbol: String(rewardAssetCode).slice(0, 16).toUpperCase(),
    secretId,
    updatedAt: now(),
  };

  const prior = await fsg.store.getItem(MAIN_TENANT, 'child_slyk', project);
  await fsg.store.putItem(MAIN_TENANT, 'child_slyk', project, {
    ...prior,
    ...row,
    createdAt: prior?.createdAt || now(),
  });

  return { ok: true, project, secretId, rewardAssetCode: row.rewardAssetCode, apiKeyPresent: true };
}
