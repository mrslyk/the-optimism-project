import { field, readJson } from '@/lib/fsg/optimism-http';
import { MAIN_TENANT, fsgFailure, optimismFsg, requireAdmin } from '@/lib/fsg-runtime';

/** Admin: plan or bind Optimism SlykPay Express under platform acct_1FUya9IaVtodKh2s. */
export async function POST(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const dryRun = typeof body.dryRun === 'boolean' ? body.dryRun : fsg.config.dryRun;
    const businessName =
      typeof body.businessName === 'string' ? field(body.businessName, 200) : 'The Optimism Project';
    const email = typeof body.email === 'string' && body.email.includes('@') ? String(body.email).trim() : undefined;
    const existingStripeAccountId =
      typeof body.existingStripeAccountId === 'string' ? body.existingStripeAccountId : undefined;

    const result = await fsg.payments.ensureProjectAccount({
      email,
      businessName,
      dryRun,
      existingStripeAccountId,
    });
    return Response.json({ tenant: MAIN_TENANT, dryRun, ...result });
  } catch (e) {
    return fsgFailure(e);
  }
}

export async function GET(req: Request) {
  try {
    await requireAdmin(req);
    const fsg = await optimismFsg();
    const account = await fsg.payments.getProjectAccount();
    return Response.json({
      tenant: MAIN_TENANT,
      account,
      chargeMode: fsg.config.stripe.chargeMode,
      platformAccountId: fsg.config.stripe.platformAccountId,
      feeBps: fsg.config.stripe.platformFeeBps,
      fees: fsg.provision.feeReport(),
    });
  } catch (e) {
    return fsgFailure(e);
  }
}
