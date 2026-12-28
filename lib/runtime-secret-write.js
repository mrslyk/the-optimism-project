/**
 * Merge keys into the Optimism runtime Secrets Manager secret.
 * Used by the settle Lambda when a deferred Connect webhook is created at runtime.
 * Never logs secret values.
 */
export async function mergeRuntimeSecretKeys(patch) {
  const secretId =
    process.env.FSG_SECRETS_ARN
    || process.env.FSG_SECRETS_MANAGER_ARN
    || process.env.FSG_SECRETS_NAME
    || '';
  if (!secretId) return { ok: false, reason: 'no_secrets_arn' };
  if (!patch || !Object.keys(patch).length) return { ok: false, reason: 'empty_patch' };

  const { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand } = await import(
    '@aws-sdk/client-secrets-manager'
  );
  const client = new SecretsManagerClient({
    region: process.env.FSG_AWS_REGION || process.env.AWS_REGION || 'us-west-2',
  });

  let current = {};
  try {
    const got = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    current = JSON.parse(got.SecretString || '{}');
  } catch (err) {
    if (err?.name !== 'ResourceNotFoundException') throw err;
  }

  const next = { ...current, ...patch };
  await client.send(
    new PutSecretValueCommand({
      SecretId: secretId,
      SecretString: JSON.stringify(next),
    }),
  );

  // Also refresh local process.env for this invocation.
  for (const [k, v] of Object.entries(patch)) {
    if (v != null && v !== '') process.env[k] = String(v);
  }
  return { ok: true, keys: Object.keys(patch) };
}
