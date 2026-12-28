/**
 * Resolve whether a Slyk user has a verified email.
 * Prefer token/validate payload; fall back to apikey GET /users/:id.
 */

import { slykGet } from '../slyk-client.js';

export function coerceVerified(value) {
  return value === true || value === 'true' || value === 'True' || value === 1 || value === '1';
}

export async function resolveUserVerified(user, userId) {
  if (coerceVerified(user?.verified) || coerceVerified(user?.emailVerified)) {
    return true;
  }
  if (user?.emailConfirmedAt || user?.confirmedAt) return true;
  if (!userId) return false;
  try {
    const remote = await slykGet(`/users/${encodeURIComponent(userId)}`, {}, { authMode: 'apikey' });
    if (
      coerceVerified(remote?.verified) ||
      coerceVerified(remote?.emailVerified) ||
      remote?.emailConfirmedAt ||
      remote?.confirmedAt
    ) {
      return true;
    }
  } catch {
    /* keep unverified */
  }
  return false;
}
