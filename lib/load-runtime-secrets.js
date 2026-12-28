/**
 * Load FSG runtime secrets from AWS Secrets Manager into process.env.
 * Used by the Next.js Lambda (Web Adapter) before handling requests.
 * Reloads when forced or when platform/Connect webhook secrets are still missing.
 * Never logs secret values.
 *
 * Children hosted by the kit receive FSG_RUNTIME_SECRET_ID (not FSG_SECRETS_ARN).
 * Accept that id so child Lambdas load SLYK_API_KEY + OPTIMISM_SESSION_SECRET.
 */
let loadedOnce = false;
let loadPromise = null;

const WEBHOOK_SECRET_KEYS = ['STRIPE_WEBHOOK_SECRET', 'STRIPE_CONNECT_WEBHOOK_SECRET'];

function secretsArn() {
  return (
    process.env.FSG_SECRETS_ARN
    || process.env.FSG_SECRETS_MANAGER_ARN
    || process.env.FSG_SECRETS_NAME
    // Kit child hosting stamps this — name or ARN of fsg/<child>/runtime.
    || process.env.FSG_RUNTIME_SECRET_ID
    || ''
  );
}

function missingWebhookSecrets() {
  return WEBHOOK_SECRET_KEYS.some((k) => !process.env[k]);
}

export function runtimeSecretsLoaded() {
  return loadedOnce;
}

export function webhookSecretsFingerprint() {
  return `${process.env.STRIPE_WEBHOOK_SECRET || ''}|${process.env.STRIPE_CONNECT_WEBHOOK_SECRET || ''}`;
}

export async function loadRuntimeSecrets({ force = false } = {}) {
  const needsWebhook = missingWebhookSecrets();
  if (!force && loadedOnce && !needsWebhook) return { loaded: true, skipped: true };
  if (loadPromise && !force) return loadPromise;

  loadPromise = (async () => {
    const arn = secretsArn();
    if (!arn) {
      loadedOnce = true;
      return { loaded: false, reason: 'no_secrets_arn' };
    }

    const { SecretsManagerClient, GetSecretValueCommand } = await import(
      '@aws-sdk/client-secrets-manager'
    );
    const client = new SecretsManagerClient({
      region: process.env.FSG_AWS_REGION || process.env.AWS_REGION || 'us-west-2',
    });
    const out = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    const raw = out.SecretString || Buffer.from(out.SecretBinary || '', 'base64').toString('utf8');
    const parsed = JSON.parse(raw || '{}');

    for (const [k, v] of Object.entries(parsed)) {
      if (v == null || v === '') continue;
      const isWebhookKey = WEBHOOK_SECRET_KEYS.includes(k);
      // Refresh webhook secrets when any were missing; otherwise fill gaps only.
      if (
        force
        || process.env[k] == null
        || process.env[k] === ''
        || (isWebhookKey && needsWebhook)
      ) {
        process.env[k] = String(v);
      }
    }

    loadedOnce = true;
    return { loaded: true, keys: Object.keys(parsed).length, secretId: arn };
  })().catch((err) => {
    loadPromise = null;
    throw err;
  });

  return loadPromise;
}

/**
 * Ensure secrets are present; if a platform or Connect webhook signing secret is
 * still missing after a prior load, force a reload from Secrets Manager.
 */
export async function ensureRuntimeSecrets() {
  await loadRuntimeSecrets();
  if (missingWebhookSecrets()) {
    await loadRuntimeSecrets({ force: true });
  }
}
