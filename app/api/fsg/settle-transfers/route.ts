import { fsgFailure, optimismFsg, requireAdmin } from '@/lib/fsg-runtime';

/**
 * Admin / scheduled: settle transferPending marketplace payments once Express is ready.
 * Skips refunded and disputed payments. Idempotent.
 */
export async function POST(req: Request) {
  try {
    await requireAdmin(req);
    const fsg = await optimismFsg();
    const result = await fsg.payments.settlePendingTransfers();
    return Response.json({ ok: true, ...result });
  } catch (e) {
    return fsgFailure(e);
  }
}

export async function GET(req: Request) {
  return POST(req);
}
