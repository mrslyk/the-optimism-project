import { fsgFailure, optimismFsg } from '@/lib/fsg-runtime';
import { FsgConfigError } from '@/lib/fsg/index.js';

/**
 * Stripe Connect webhook — connected Express account events (account.updated).
 * Uses STRIPE_CONNECT_WEBHOOK_SECRET (falls back to platform secret only for verification resilience).
 */
export async function POST(req: Request) {
  try {
    const fsg = await optimismFsg();
    const signature = req.headers.get('stripe-signature') || '';
    const rawBody = await req.text();

    let event;
    try {
      event = fsg.payments.verifyWebhook(rawBody, signature, { connect: true });
    } catch (err) {
      if (err instanceof FsgConfigError) throw err;
      return Response.json({ error: 'Invalid signature' }, { status: 400 });
    }

    try {
      const result = await fsg.payments.handleEvent(event);
      return Response.json({ received: true, ...result });
    } catch {
      console.error('Optimism Stripe Connect webhook processing failed', event?.id);
      return Response.json({ error: 'Processing failed; retry.' }, { status: 500 });
    }
  } catch (e) {
    return fsgFailure(e);
  }
}
