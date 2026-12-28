import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'optimism_session';
/** @deprecated prefer sessionAudience() — children sign for their own tenant. */
export const SESSION_AUDIENCE = 'optimism';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

export type OptimismSession = {
  userId: string;
  token: string;
  refreshToken?: string;
  email?: string;
  name?: string;
  primaryWalletId?: string;
  referralCode?: string;
  sessionVersion?: number;
  audience?: string;
  issuedAt?: number;
  expiresAt?: number;
};

/**
 * Session audience is the Slyk tenant slug for this host.
 * Launcher: optimism. Child Lambda: FSG_SLYK_DOMAIN_SLUG / child FSG_PROJECT.
 */
export function sessionAudience(): string {
  const slug = String(process.env.FSG_SLYK_DOMAIN_SLUG || '').trim().toLowerCase();
  if (slug) return slug;
  const explicit = String(process.env.FSG_SESSION_AUDIENCE || '').trim().toLowerCase();
  if (explicit) return explicit;
  const project = String(process.env.FSG_PROJECT || '').trim().toLowerCase();
  if (project && project !== 'optimism-project') return project;
  return 'optimism';
}

function secret() {
  const value = process.env.OPTIMISM_SESSION_SECRET;
  if (!value || Buffer.byteLength(value) < 32) {
    const error = new Error(
      'OPTIMISM_SESSION_SECRET must contain at least 32 bytes of independent random secret material',
    ) as Error & { status?: number };
    error.status = 503;
    throw error;
  }
  return value;
}

function signature(body: string, audience = sessionAudience()) {
  return createHmac('sha256', secret()).update(`${audience}:${body}`).digest();
}

function secureSuffix() {
  return process.env.NODE_ENV === 'production' ? '; Secure' : '';
}

function parseSignedCookieRaw(raw: string): OptimismSession | null {
  try {
    if (raw.length > 12000) return null;
    const parts = raw.split('.');
    if (
      parts.length !== 2 ||
      !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !/^[A-Za-z0-9_-]{43}$/.test(parts[1])
    ) {
      return null;
    }
    const audience = sessionAudience();
    const actual = Buffer.from(parts[1], 'base64url');
    const expected = signature(parts[0], audience);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const session = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as OptimismSession;
    const now = Math.floor(Date.now() / 1000);
    if (
      session.sessionVersion !== 1 ||
      session.audience !== audience ||
      !Number.isSafeInteger(session.issuedAt) ||
      !Number.isSafeInteger(session.expiresAt) ||
      session.issuedAt! > now + 60 ||
      session.expiresAt! <= now ||
      session.expiresAt! <= session.issuedAt! ||
      session.expiresAt! - session.issuedAt! > SESSION_MAX_AGE ||
      typeof session.userId !== 'string' ||
      !session.userId ||
      typeof session.token !== 'string' ||
      !session.token
    ) {
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function readSessionFromCookieHeader(cookieHeader: string | null | undefined): OptimismSession | null {
  try {
    const pair = String(cookieHeader || '')
      .split(';')
      .map((p) => p.trim())
      .find((p) => p.startsWith(`${SESSION_COOKIE}=`));
    if (!pair) return null;
    const raw = decodeURIComponent(pair.slice(SESSION_COOKIE.length + 1));
    return parseSignedCookieRaw(raw);
  } catch {
    return null;
  }
}

export function readSession(request: Request): OptimismSession | null {
  return readSessionFromCookieHeader(request.headers.get('cookie'));
}

function sealSession(session: OptimismSession): string {
  if (typeof session?.userId !== 'string' || !session.userId || typeof session.token !== 'string' || !session.token) {
    throw new Error('A provider-authenticated identity is required');
  }
  const audience = sessionAudience();
  const issuedAt = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      ...session,
      sessionVersion: 1,
      audience,
      issuedAt,
      expiresAt: issuedAt + SESSION_MAX_AGE,
    }),
  ).toString('base64url');
  return `${body}.${signature(body, audience).toString('base64url')}`;
}

/** Returns a full Set-Cookie header value for Next.js `Response` headers. */
export function writeSessionCookieValue(session: OptimismSession): string {
  const value = sealSession(session);
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secureSuffix()}`;
}

export function clearSessionCookieValue(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureSuffix()}`;
}

export function jsonWithSetCookie(
  data: unknown,
  setCookie: string | null,
  init: ResponseInit = {},
): Response {
  const headers = new Headers(init.headers);
  if (setCookie) headers.append('Set-Cookie', setCookie);
  return Response.json(data, { ...init, headers });
}
