import { KINDS } from '@/lib/fsg/payments.js';
import { assertTenant } from '@/lib/fsg/tenant.js';
import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, MAIN_TENANT, fsgFailure, optimismFsg, siteOrigin } from '@/lib/fsg-runtime';

/** Marketplace checkout: charge FSG platform, tag project/launcher, transfer when Express ready. */
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const kind = String(body.kind || '');
    if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);

    const name = field(body.name, 200);
    const origin = siteOrigin(req);
    const successUrl =
      field(body.successUrl, 2000) || `${origin}/donate?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = field(body.cancelUrl, 2000) || `${origin}/donate?checkout=cancelled`;
    if (!name) throw new HttpError(400, 'name is required');

    const tenant = typeof body.tenant === 'string' && body.tenant ? body.tenant : MAIN_TENANT;
    assertTenant(tenant);

    const amountCents = Number(body.amountCents);
    if (!Number.isInteger(amountCents)) throw new HttpError(400, 'amountCents must be an integer');

    const emailRaw =
      typeof body.email === 'string' ? body.email : typeof body.customerEmail === 'string' ? body.customerEmail : '';
    const email = emailRaw.trim().toLowerCase();
    if (email && !email.includes('@')) throw new HttpError(400, 'Valid email required');

    const fsg = await optimismFsg();
    const result = await fsg.payments.createCheckout({
      tenant,
      kind,
      amountCents,
      currency: typeof body.currency === 'string' ? body.currency : 'usd',
      name,
      description: typeof body.description === 'string' ? body.description : undefined,
      customerEmail: email || undefined,
      participantId: typeof body.participantId === 'string' ? body.participantId : undefined,
      successUrl,
      cancelUrl,
      metadata: {
        ...(typeof body.metadata === 'object' && body.metadata ? (body.metadata as Record<string, unknown>) : {}),
        app: 'optimism',
      },
    });
    return Response.json({ url: result.url, id: result.id });
  } catch (e) {
    return fsgFailure(e);
  }
}
