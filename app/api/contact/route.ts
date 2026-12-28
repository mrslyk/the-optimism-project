import { field, readJson } from '@/lib/fsg/optimism-http';
import { HttpError, fsgFailure, optimismFsg } from '@/lib/fsg-runtime';

/** Contact / funding enquiry → fsg-mailer POST /api/contact (Amazon SES). No Brevo. */
export async function POST(req: Request) {
  try {
    const body = await readJson(req);
    const email = field(body.email, 320).toLowerCase();
    if (!email.includes('@')) throw new HttpError(400, 'Valid email required');

    const fsg = await optimismFsg();
    const result = await fsg.email.contact({
      email,
      name: field(body.name, 120) || undefined,
      message: field(body.message, 5000) || undefined,
      formName: typeof body.formName === 'string' ? body.formName : 'optimism-contact',
      page: typeof body.page === 'string' ? body.page : '/contact',
      website: typeof body.website === 'string' ? body.website : '',
    });
    return Response.json({ ok: true, ...result });
  } catch (e) {
    return fsgFailure(e);
  }
}
