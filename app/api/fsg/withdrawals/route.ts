import { fsgFailure, requireAdmin } from '@/lib/fsg-runtime';

export async function GET(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const status = new URL(req.url).searchParams.get('status') || 'requested';
    const items = await fsg.withdrawals.list({ status });
    return Response.json({ items });
  } catch (e) {
    return fsgFailure(e);
  }
}
