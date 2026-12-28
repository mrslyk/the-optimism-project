import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, fsgFailure, optimismFsg } from '@/lib/fsg-runtime';

/** Public contact → fsg-mailer /api/contact (or consent notify). No Brevo. */
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = field(body.email, 320).toLowerCase();
    if (!email.includes('@')) throw new HttpError(400, 'Valid email required');
    const message = field(body.message, 5000);
    const name = field(body.name, 120);

    const fsg = await optimismFsg();
    const result = await fsg.email.contact({
      email,
      name: name || undefined,
      message: message || undefined,
      meta: {
        app: 'optimism',
        source: typeof body.source === 'string' ? body.source : 'site',
      },
    });
    return Response.json({ ok: true, ...result });
  } catch (e) {
    return fsgFailure(e);
  }
}
