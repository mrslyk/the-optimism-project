/**
 * Next.js server instrumentation — load Secrets Manager into process.env
 * before the Lambda Web Adapter serves requests.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (!process.env.FSG_SECRETS_ARN && !process.env.FSG_SECRETS_MANAGER_ARN && !process.env.FSG_SECRETS_NAME) {
    return;
  }
  try {
    const { loadRuntimeSecrets } = await import('./lib/load-runtime-secrets.js');
    await loadRuntimeSecrets();
  } catch (err) {
    console.error('Failed to load FSG runtime secrets at instrumentation', (err as Error)?.message || err);
  }
}
