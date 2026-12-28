/**
 * Periodic settlement Lambda — EventBridge schedule.
 * Syncs Express account readiness from Stripe, creates a deferred Connect webhook
 * when possible, then settles transferPending marketplace payments.
 * Skips / reverses around refunds and disputes via conditional writes.
 */
import { loadRuntimeSecrets } from '../../lib/load-runtime-secrets.js';
import { createFsg } from '../../lib/fsg/index.js';

export async function handler(event = {}) {
  await loadRuntimeSecrets({ force: true });
  const fsg = await createFsg();
  const result = await fsg.payments.runPeriodicSettlement();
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
