import { readJson } from '@/lib/fsg/optimism-http';
import { readSession } from '@/lib/session';
import { slykList, slykPost } from '@/lib/slyk-client.js';

export async function GET() {
  try {
    const tasks = await slykList('/tasks', { page: 1, size: 50 });
    return Response.json({ tasks });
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
    const taskId = String(body.taskId ?? '').trim();
    if (!taskId) {
      return Response.json({ error: 'taskId required' }, { status: 400 });
    }

    const result = await slykPost(`/tasks/${encodeURIComponent(taskId)}/complete`, {}, { token: session.token });
    return Response.json({ ok: true, result });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}