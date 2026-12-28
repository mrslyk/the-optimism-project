import { readJson } from '@/lib/fsg/optimism-http';
import { HttpError, MAIN_TENANT, fsgFailure, requireAdmin } from '@/lib/fsg-runtime';
import { assertTenant } from '@/lib/fsg/tenant.js';

/** Admin-gated until Optimism has a verified participant session. */
export async function POST(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const tenant = typeof body.tenant === 'string' && body.tenant ? body.tenant : MAIN_TENANT;
    assertTenant(tenant);
    const participantId = typeof body.participantId === 'string' ? body.participantId : '';
    if (!participantId) throw new HttpError(400, 'participantId required');
    const amountCents = Number(body.amountCents);
    if (!Number.isInteger(amountCents)) throw new HttpError(400, 'amountCents must be an integer');

    const result = await fsg.withdrawals.request({
      tenant,
      participantId,
      amountCents,
      currency: typeof body.currency === 'string' ? body.currency : 'usd',
    });
    return Response.json(result);
  } catch (e) {
    return fsgFailure(e);
  }
}
