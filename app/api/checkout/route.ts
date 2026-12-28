import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, MAIN_TENANT, fsgFailure, optimismFsg, siteOrigin } from '@/lib/fsg-runtime';

/**
 * Donation / support checkout via SlykPay marketplace (charge on FSG, transfer when Express ready).
 * Preserves live checkout while Connect awaits approval. Dry-run is for explicit tests/provision only.
 */
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const amountCents = Number(body.amountCents);
    if (!Number.isInteger(amountCents) || amountCents < 50) {
      throw new HttpError(400, 'Enter a contribution of at least $0.50 (amountCents integer).');
    }

    const origin = siteOrigin(req);
    const successUrl =
      (typeof body.successUrl === 'string' && body.successUrl) ||
      `${origin}/donate?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl =
      (typeof body.cancelUrl === 'string' && body.cancelUrl) || `${origin}/donate?checkout=cancelled`;
    const email =
      typeof body.email === 'string' && body.email.includes('@')
        ? String(body.email).trim().toLowerCase()
        : undefined;
    const name = field(body.name, 200) || 'Support The Optimism Project';

    const fsg = await optimismFsg();
    const result = await fsg.payments.createCheckout({
      tenant: MAIN_TENANT,
      kind: 'donation',
      amountCents,
      name,
      description: 'Support The Optimism Project',
      customerEmail: email,
      successUrl,
      cancelUrl,
      metadata: { app: 'optimism', purpose: 'project_support' },
    });
    return Response.json({ url: result.url, id: result.id, mode: 'stripe' });
  } catch (e) {
    return fsgFailure(e);
  }
}
