import { readJson } from '@/lib/fsg/optimism-http';
import { createAppGroup, hydrateGroupMembers, listAppGroups } from '@/lib/groups-app';
import { readSession } from '@/lib/session';

export async function GET(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const groups = await listAppGroups();
    const hydrated = await Promise.all(groups.map((g) => hydrateGroupMembers(g, session.token)));
    return Response.json({ groups: hydrated });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}

export async function POST(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const body = await readJson(req);
    const name = String(body.name ?? '');
    const rawMembers = Array.isArray(body.memberIds) ? body.memberIds : [];
    const memberIds = rawMembers.map((id) => String(id)).filter(Boolean);

    const group = await createAppGroup({
      name,
      ownerUserId: session.userId,
      memberIds,
      token: session.token,
    });
    const hydrated = await hydrateGroupMembers(group, session.token);
    return Response.json({ group: hydrated });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}