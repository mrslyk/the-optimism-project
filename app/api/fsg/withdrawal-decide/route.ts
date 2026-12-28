import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, MAIN_TENANT, fsgFailure, requireAdmin } from '@/lib/fsg-runtime';
import { assertTenant } from '@/lib/fsg/tenant.js';

export async function POST(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const tenant = typeof body.tenant === 'string' && body.tenant ? body.tenant : MAIN_TENANT;
    assertTenant(tenant);
    const withdrawalId = field(body.withdrawalId, 120);
    const action = String(body.action || '');
    if (!withdrawalId) throw new HttpError(400, 'withdrawalId required');
    if (action !== 'approve' && action !== 'reject') throw new HttpError(400, 'action must be approve or reject');

    const result =
      action === 'approve'
        ? await fsg.withdrawals.approve({ tenant, withdrawalId })
        : await fsg.withdrawals.reject({
            tenant,
            withdrawalId,
            reason: typeof body.reason === 'string' ? body.reason : undefined,
          });
    return Response.json(result);
  } catch (e) {
    return fsgFailure(e);
  }
}
