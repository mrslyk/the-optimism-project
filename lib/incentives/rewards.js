/**
 * Server-verified, idempotent reward grants.
 * Slyk does not dedupe transfers by externalReference — durable claim rows in the
 * project store are the source of truth before any master→wallet transfer.
 */

import { ConditionFailed } from '../fsg/store.js';
import {
  getMasterWalletId,
  rewardAssetCode,
  slykPost,
} from '../slyk-client.js';
import { REWARD_AMOUNTS } from './economy.js';
import { createUpsideLedger } from './upside.js';

function now() {
  return new Date().toISOString();
}

function sanitizeId(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_.:@-]+/g, '_')
    .slice(0, 128);
}

export async function transferAndSettle({
  amount,
  assetCode,
  fromWalletId,
  toWalletId,
  description,
  customData,
  slykTransfer = slykPost,
}) {
  const tx = await slykTransfer('/transactions/transfer', {
    amount: String(amount),
    assetCode,
    code: 'internal',
    originWalletId: fromWalletId,
    destinationWalletId: toWalletId,
    description,
    customData,
  });
  if (tx?.status === 'pending' || tx?.status === 'processing') {
    try {
      if (tx.status === 'pending') await slykTransfer(`/transactions/${tx.id}/approve`, {});
      await slykTransfer(`/transactions/${tx.id}/confirm`, {});
    } catch {
      /* may already be settled */
    }
  }
  return tx;
}

/**
 * @param {object} opts
 * @param {object} opts.store - FSG store (memory or DynamoDB)
 * @param {string} opts.tenant - tenant scope (main launcher or child slug)
 * @param {string} [opts.launcherTenant] - when set, child upside dual-writes here
 * @param {Function} [opts.slykTransfer]
 * @param {Function} [opts.getMasterWallet]
 * @param {Function} [opts.assetCodeFn]
 */
export function createRewardGranter(opts) {
  const {
    store,
    tenant,
    launcherTenant = null,
    slykTransfer = slykPost,
    getMasterWallet = getMasterWalletId,
    assetCodeFn = rewardAssetCode,
  } = opts;
  if (!store || !tenant) throw new Error('reward granter requires store and tenant');

  const upside = createUpsideLedger({ store, tenant, launcherTenant });

  async function getClaim(claimId) {
    return store.getItem(tenant, 'reward_claim', sanitizeId(claimId));
  }

  /**
   * Grant reward coins + credit upside once per claimId.
   * claimId must be stable (e.g. task:TASKID:user:USERID) — never random.
   */
  async function grant({
    userId,
    walletId,
    kind,
    claimId,
    amount,
    assetCode,
    description,
    childProject = null,
    meta = {},
    skipTransfer = false,
  }) {
    const id = sanitizeId(claimId);
    const n = Math.floor(Number(amount ?? REWARD_AMOUNTS[kind] ?? 0));
    if (!userId || !id || n <= 0) {
      const err = new Error('Invalid reward grant');
      err.status = 400;
      throw err;
    }

    const existing = await getClaim(id);
    if (existing?.status === 'settled') {
      return { ok: true, alreadyClaimed: true, claim: existing, upside: await upside.getBalance(userId) };
    }

    const asset = assetCode || assetCodeFn();
    let claim;
    try {
      claim = await store.putItem(
        tenant,
        'reward_claim',
        id,
        {
          userId,
          walletId: walletId || null,
          kind,
          amount: n,
          assetCode: asset,
          status: 'pending',
          childProject,
          meta,
          createdAt: now(),
        },
        { ifAbsent: true },
      );
    } catch (err) {
      if (err instanceof ConditionFailed || err?.code === 'CONDITION_FAILED') {
        const raced = await getClaim(id);
        if (raced?.status === 'settled') {
          return { ok: true, alreadyClaimed: true, claim: raced, upside: await upside.getBalance(userId) };
        }
        claim = raced;
      } else {
        throw err;
      }
    }

    let tx = null;
    if (!skipTransfer) {
      if (!walletId) {
        const err = new Error('walletId required to transfer reward coins');
        err.status = 400;
        throw err;
      }
      const master = await getMasterWallet();
      if (!master) {
        const err = new Error('Master wallet not configured for reward transfers');
        err.status = 503;
        err.code = 'master_wallet_missing';
        throw err;
      }
      tx = await transferAndSettle({
        amount: n,
        assetCode: asset,
        fromWalletId: master,
        toWalletId: walletId,
        description: description || `Optimism reward: ${kind}`,
        customData: {
          app: 'optimism',
          tenant,
          kind,
          claimId: id,
          userId,
          childProject,
          ...meta,
        },
        slykTransfer,
      });
    }

    const settled = await store.putItem(tenant, 'reward_claim', id, {
      ...claim,
      status: 'settled',
      txId: tx?.id || claim?.txId || null,
      settledAt: now(),
      updatedAt: now(),
    });

    const balance = await upside.credit({
      userId,
      units: n,
      kind,
      claimId: id,
      childProject,
      meta,
    });

    return { ok: true, alreadyClaimed: false, claim: settled, transfer: tx, upside: balance };
  }

  return { grant, getClaim, upside, transferAndSettle };
}
