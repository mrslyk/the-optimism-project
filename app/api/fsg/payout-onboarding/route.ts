import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, MAIN_TENANT, fsgFailure, requireAdmin } from '@/lib/fsg-runtime';
import { assertTenant } from '@/lib/fsg/tenant.js';

/** Admin-gated payout onboarding (Optimism has no participant session yet). */
export async function POST(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const tenant = typeof body.tenant === 'string' && body.tenant ? body.tenant : MAIN_TENANT;
    assertTenant(tenant);
    const refreshUrl = field(body.refreshUrl, 2000);
    const returnUrl = field(body.returnUrl, 2000);
    if (!refreshUrl || !returnUrl) throw new HttpError(400, 'refreshUrl and returnUrl are required');

    const account = await fsg.payments.ensureAccount({
      tenant,
      participantId: typeof body.participantId === 'string' ? body.participantId : null,
      email: typeof body.email === 'string' ? body.email : undefined,
      dryRun: typeof body.dryRun === 'boolean' ? body.dryRun : false,
      existingStripeAccountId:
        typeof body.existingStripeAccountId === 'string' ? body.existingStripeAccountId : undefined,
      personKey: typeof body.personKey === 'string' ? body.personKey : undefined,
    });
    if (account.dryRun || !account.stripeAccountId) {
      return Response.json({ url: null, accountId: null, ...account });
    }
    const url = await fsg.payments.onboardingLink({
      accountId: account.stripeAccountId,
      refreshUrl,
      returnUrl,
    });
    return Response.json({ url, accountId: account.stripeAccountId, ...account });
  } catch (e) {
    return fsgFailure(e);
  }
}
