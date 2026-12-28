/**
 * Queue referral/attract rewards until the referred user is email-verified,
 * then credit Slyk via apikey master transfer (idempotent claims).
 */

import { MAIN_TENANT } from '../fsg/tenant.js';
import { createSlykApiClient } from '../slyk-client.js';
import { REWARD_AMOUNTS } from './economy.js';
import { createRewardGranter } from './rewards.js';

function now() {
  return new Date().toISOString();
}

export async function queuePendingReward(store, {
  kind,
  claimId,
  beneficiaryUserId,
  beneficiaryWalletId = null,
  referredUserId,
  childProject = null,
  meta = {},
  amount,
}) {
  try {
    await store.putItem(
      MAIN_TENANT,
      'pending_reward',
      claimId,
      {
        kind,
        claimId,
        beneficiaryUserId,
        beneficiaryWalletId,
        referredUserId,
        childProject,
        amount: amount ?? REWARD_AMOUNTS[kind],
        meta,
        status: 'pending_verification',
        createdAt: now(),
      },
      { ifAbsent: true },
    );
  } catch (err) {
    if (err?.code !== 'CONDITION_FAILED' && err?.name !== 'ConditionFailed') throw err;
  }
  return { ok: true, claimId, status: 'pending_verification' };
}

/**
 * Settle pending rewards whose referred user is now verified.
 */
export async function settlePendingRewardsForUser(fsg, { referredUserId, referredVerified }) {
  if (!referredVerified || !referredUserId) {
    return { settled: [], skipped: 'not_verified' };
  }
  const pending = await fsg.store.queryItems(MAIN_TENANT, 'pending_reward');
  const mine = (pending || []).filter(
    (p) => p.referredUserId === referredUserId && p.status === 'pending_verification',
  );
  if (!mine.length) return { settled: [] };

  const apiKey = fsg.config?.slyk?.apiKey || process.env.SLYK_API_KEY || null;
  const api = apiKey ? createSlykApiClient({ apiKey }) : null;
  const granter = createRewardGranter({
    store: fsg.store,
    tenant: MAIN_TENANT,
    apiKey,
    slykTransfer: api ? (path, body) => api.transfer(path, body) : undefined,
    getMasterWallet: api ? () => api.getMasterWalletId() : undefined,
  });

  const settled = [];
  for (const row of mine) {
    let walletId = row.beneficiaryWalletId;
    if (!walletId && api) {
      try {
        const user = await api.getUser(row.beneficiaryUserId);
        walletId = user?.primaryWalletId || null;
      } catch {
        walletId = null;
      }
    }
    if (!walletId) {
      // Keep queued until we can resolve a wallet for a real Slyk credit.
      continue;
    }
    let grant;
    try {
      grant = await granter.grant({
        userId: row.beneficiaryUserId,
        walletId,
        kind: row.kind,
        claimId: row.claimId,
        amount: row.amount,
        description: `Verified ${row.kind}`,
        childProject: row.childProject,
        meta: { ...row.meta, referredUserId, verified: true },
        skipTransfer: false,
      });
    } catch {
      // Leave pending — never mark settled when the transfer/grant throws.
      continue;
    }
    const granted =
      Boolean(grant?.ok)
      || Boolean(grant?.alreadyClaimed)
      || grant?.claim?.status === 'settled';
    // Never mark pending referral/attract rows settled if the grant failed.
    if (!granted) {
      continue;
    }
    await fsg.store.putItem(MAIN_TENANT, 'pending_reward', row.claimId || row.id, {
      ...row,
      status: 'settled',
      settledAt: now(),
      txId: grant.transfer?.id || grant.claim?.txId || null,
    });
    settled.push({ claimId: row.claimId, kind: row.kind, alreadyClaimed: grant.alreadyClaimed });
  }
  return { settled };
}
