/** Shared JSON helpers for Optimism FSG Next.js routes. */
export function field(value: unknown, max = 200) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  const err = new Error('Body must be a JSON object') as Error & { status: number };
  err.status = 400;
  throw err;
}
