/**
 * Slyk session + groups store tests — fakes only (mock fetch, memory FSG store).
 */
import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import {
  SESSION_AUDIENCE,
  SESSION_COOKIE,
  clearSessionCookieValue,
  readSessionFromCookieHeader,
  sessionAudience,
  writeSessionCookieValue,
} from '../lib/session.ts';
import { MAIN_TENANT } from '../lib/fsg/tenant.js';
import { createAppGroup, listAppGroups } from '../lib/groups-app.ts';
import { setFsgForTests, optimismFsg } from '../lib/fsg-runtime.ts';

const key = randomBytes(48).toString('hex');
process.env.OPTIMISM_SESSION_SECRET = key;

const identity = { userId: 'member-a', token: 'verified-provider-token', primaryWalletId: 'wallet-a' };

function cookieHeaderFromWrite(user = identity) {
  const raw = writeSessionCookieValue(user);
  assert.match(raw, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(raw, /HttpOnly; SameSite=Lax/);
  assert.match(raw, /Max-Age=\d+/);
  return raw.split(';')[0];
}

function signedPayload(payload) {
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', key).update(`${SESSION_AUDIENCE}:${b}`).digest('base64url');
  return `${SESSION_COOKIE}=${b}.${sig}`;
}

test('login session cookie shape is signed and readable', () => {
  const header = cookieHeaderFromWrite();
  const session = readSessionFromCookieHeader(header);
  assert.equal(session?.userId, 'member-a');
  assert.equal(session?.token, 'verified-provider-token');
  const [pair] = header.split(';');
  const [, raw] = pair.split('=');
  const [body, sig] = raw.split('.');
  const forged = {
    ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')),
    userId: 'other-member',
  };
  assert.equal(readSessionFromCookieHeader(`${SESSION_COOKIE}=${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${sig}`), null);
});

test('unsigned, malformed and oversized cookies are rejected', () => {
  for (const raw of [
    Buffer.from(JSON.stringify(identity)).toString('base64url'),
    '%E0%A4%A',
    'x'.repeat(13000),
    'abc.bad',
  ]) {
    assert.equal(readSessionFromCookieHeader(`${SESSION_COOKIE}=${raw}`), null);
  }
});

test('expiry and audience are enforced', () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    ...identity,
    sessionVersion: 1,
    audience: SESSION_AUDIENCE,
    issuedAt: now - 100,
    expiresAt: now + 100,
  };
  assert.equal(readSessionFromCookieHeader(signedPayload(payload))?.userId, identity.userId);
  for (const patch of [
    { expiresAt: now - 1 },
    { audience: 'another-project' },
    { issuedAt: now + 120 },
    { expiresAt: now + 86400 * 60 },
    { sessionVersion: 0 },
  ]) {
    assert.equal(readSessionFromCookieHeader(signedPayload({ ...payload, ...patch })), null);
  }
});

test('missing or weak OPTIMISM_SESSION_SECRET never establishes identity', () => {
  const header = cookieHeaderFromWrite();
  for (const value of ['', 'too-short']) {
    process.env.OPTIMISM_SESSION_SECRET = value;
    assert.equal(readSessionFromCookieHeader(header), null);
    assert.throws(() => writeSessionCookieValue(identity), (e) => e.status === 503);
  }
  process.env.OPTIMISM_SESSION_SECRET = key;
});

test('logout clears the optimism_session cookie', () => {
  assert.match(clearSessionCookieValue(), /Max-Age=0/);
});

test('session audience follows child Slyk tenant slug', () => {
  const prev = {
    FSG_SLYK_DOMAIN_SLUG: process.env.FSG_SLYK_DOMAIN_SLUG,
    FSG_PROJECT: process.env.FSG_PROJECT,
  };
  try {
    delete process.env.FSG_SLYK_DOMAIN_SLUG;
    delete process.env.FSG_PROJECT;
    assert.equal(sessionAudience(), 'optimism');
    process.env.FSG_SLYK_DOMAIN_SLUG = 'hope-quest';
    assert.equal(sessionAudience(), 'hope-quest');
    const header = cookieHeaderFromWrite();
    assert.equal(readSessionFromCookieHeader(header)?.userId, identity.userId);
    process.env.FSG_SLYK_DOMAIN_SLUG = 'other-child';
    assert.equal(readSessionFromCookieHeader(header), null);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('application groups persist via optimismFsg memory store without Slyk /groups', async () => {
  process.env.SLYK_API_KEY = process.env.SLYK_API_KEY || 'test-slyk-api-key';
  const fsg = await optimismFsg({ memory: true });
  setFsgForTests(fsg);

  const fetchMock = mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('/users/member-a')) {
      return new Response(JSON.stringify({ data: { id: 'member-a', name: 'Member A', email: 'a@test.io' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/users/member-b')) {
      return new Response(JSON.stringify({ data: { id: 'member-b', name: 'Member B', email: 'b@test.io' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  });

  const created = await createAppGroup({
    name: 'Study circle',
    ownerUserId: 'member-a',
    memberIds: ['member-b'],
    token: 'fake-user-token',
  });
  assert.equal(created.name, 'Study circle');
  assert.deepEqual(created.memberIds, ['member-a', 'member-b']);

  const rows = await fsg.store.queryItems(MAIN_TENANT, 'GROUP');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'GROUP');

  const listed = await listAppGroups();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);

  fetchMock.mock.restore();
  setFsgForTests(null);
});