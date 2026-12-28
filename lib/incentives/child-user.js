/**
 * Resolve or create a participant on a child Slyk tenant by verified email.
 * Never sends invite/confirmation emails — provision already disables notifications,
 * and we create users as verified with a random password (not emailed).
 *
 * Child actions (task views that touch the child tenant, attract, etc.) require
 * membership: launcher of that child, an existing child_participant row, or an
 * existing user already on the child Slyk tenant. Task completion must not mint
 * membership for arbitrary slugs.
 */

import { createHash, randomBytes } from 'node:crypto';
import { MAIN_TENANT } from '../fsg/tenant.js';

function now() {
  return new Date().toISOString();
}

function sanitizeId(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_.:@-]+/g, '_')
    .slice(0, 128);
}

function mapKey(childProject, launcherUserId) {
  return sanitizeId(`${childProject}:${launcherUserId}`);
}

/**
 * True when the Optimism user is allowed to act on this child project.
 */
export async function isChildMember({ store, childProject, launcherUserId, email, slykApi } = {}) {
  if (!store || !childProject || !launcherUserId) return false;
  const child = sanitizeId(childProject);
  const project = await store.getItem(MAIN_TENANT, 'child_project', child);
  if (project?.launcherUserId && String(project.launcherUserId) === String(launcherUserId)) {
    return true;
  }
  const cached = await store.getItem(child, 'child_participant', mapKey(child, launcherUserId));
  if (cached?.userId) return true;

  const normalizedEmail = String(email || '')
    .trim()
    .toLowerCase();
  if (normalizedEmail && slykApi?.listUsers) {
    try {
      const listed = await slykApi.listUsers({ email: normalizedEmail, page: 1, size: 5 });
      const hit = (listed || []).find(
        (u) => String(u.email || '').trim().toLowerCase() === normalizedEmail,
      );
      if (hit?.id) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} opts.childProject
 * @param {object} opts.slykApi - createSlykApiClient for the child
 * @param {string} opts.launcherUserId - Optimism (launcher) user id
 * @param {string} opts.email - verified email
 * @param {string} [opts.name]
 */
export async function ensureChildParticipant({
  store,
  childProject,
  slykApi,
  launcherUserId,
  email,
  name,
}) {
  if (!store || !childProject || !slykApi) {
    throw new Error('ensureChildParticipant requires store, childProject, slykApi');
  }
  const normalizedEmail = String(email || '')
    .trim()
    .toLowerCase();
  if (!normalizedEmail || !normalizedEmail.includes('@')) {
    const err = new Error('Verified email required for child project rewards');
    err.status = 400;
    err.code = 'email_required';
    throw err;
  }
  if (!launcherUserId) {
    const err = new Error('launcherUserId required');
    err.status = 400;
    throw err;
  }

  const id = mapKey(childProject, launcherUserId);
  const cached = await store.getItem(childProject, 'child_participant', id);
  if (cached?.userId && cached?.walletId) {
    return {
      userId: String(cached.userId),
      walletId: String(cached.walletId),
      email: cached.email || normalizedEmail,
      reused: true,
    };
  }

  let user = null;
  const listed = await slykApi.listUsers({ email: normalizedEmail, page: 1, size: 5 });
  user = (listed || []).find(
    (u) => String(u.email || '').trim().toLowerCase() === normalizedEmail,
  ) || null;

  if (!user) {
    // Create verified user on child tenant — no invite/confirmation email.
    const password = randomBytes(24).toString('base64url');
    user = await slykApi.createUser({
      name: (name && String(name).trim().slice(0, 120)) || normalizedEmail.split('@')[0],
      email: normalizedEmail,
      password,
      verified: true,
    });
  }

  const userId = user?.id ? String(user.id) : null;
  let walletId = user?.primaryWalletId ? String(user.primaryWalletId) : null;
  if (userId && !walletId) {
    const fresh = await slykApi.getUser(userId);
    walletId = fresh?.primaryWalletId ? String(fresh.primaryWalletId) : null;
  }
  if (!userId || !walletId) {
    const err = new Error('Child Slyk user or wallet missing after ensure');
    err.status = 502;
    err.code = 'child_user_incomplete';
    throw err;
  }

  await store.putItem(childProject, 'child_participant', id, {
    launcherUserId,
    childProject,
    email: normalizedEmail,
    userId,
    walletId,
    emailHash: createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 16),
    updatedAt: now(),
    createdAt: cached?.createdAt || now(),
  });

  return { userId, walletId, email: normalizedEmail, reused: Boolean(cached) };
}
