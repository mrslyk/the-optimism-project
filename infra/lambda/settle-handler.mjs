/**
 * Periodic settlement Lambda — EventBridge schedule.
 * Loads Secrets Manager, then settles transferPending marketplace payments
 * when the project Express account is payouts-ready. Skips refunds/disputes.
 */
import { loadRuntimeSecrets } from '../../lib/load-runtime-secrets.js';
import { createFsg } from '../../lib/fsg/index.js';

export async function handler(event = {}) {
  await loadRuntimeSecrets({ force: true });
  const fsg = await createFsg();
  const result = await fsg.payments.settlePendingTransfers();
  return {
    statusCode: 200,
    body: JSON.stringify({
      ok: true,
      source: event?.source || 'fsg.settle',
      ...result,
      settledCount: Array.isArray(result?.settled) ? result.settled.length : 0,
    }),
  };
}
