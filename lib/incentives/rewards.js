/**
 * Server-verified, idempotent reward grants.
 * Slyk does not dedupe transfers by externalReference — durable claim rows + txId
 * are the source of truth. Never re-transfer a claim that already has a txId.
 */

import { ConditionFailed } from '../fsg/store.js';
import {
  getMasterWalletId,
  rewardAssetCode,
  slykAdminTransfer,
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
  slykTransfer,
  apiKey,
}) {
  // Always use apikey auth for treasury transfers (never end-user Bearer).
  const transfer =
    slykTransfer ||
    ((path, body) => slykAdminTransfer(path, body, { apiKey }));

  const tx = await transfer('/transactions/transfer', {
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
      if (tx.status === 'pending') await transfer(`/transactions/${tx.id}/approve`, {});
      await transfer(`/transactions/${tx.id}/confirm`, {});
    } catch {
      /* may already be settled */
    }
  }
  return tx;
}

/**
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} opts.tenant
 * @param {string} [opts.launcherTenant]
 * @param {Function} [opts.slykTransfer] - must use apikey for the target tenant
 * @param {Function} [opts.getMasterWallet] - must resolve that tenant's master wallet
 * @param {Function} [opts.assetCodeFn]
 * @param {string} [opts.apiKey] - child/launcher Slyk apikey for admin transfers
 */
export function createRewardGranter(opts) {
  const {
    store,
    tenant,
    launcherTenant = null,
    slykTransfer,
    getMasterWallet = getMasterWalletId,
    assetCodeFn = rewardAssetCode,
    apiKey,
  } = opts;
  if (!store || !tenant) throw new Error('reward granter requires store and tenant');

  const upside = createUpsideLedger({ store, tenant, launcherTenant });

  async function getClaim(claimId) {
    return store.getItem(tenant, 'reward_claim', sanitizeId(claimId));
  }

  async function finalizeSettled(claim, { alreadyClaimed = true } = {}) {
    const userId = claim.userId;
    // Ensure upside exists for this claim (idempotent via claimId).
    let balance;
    try {
      balance = await upside.credit({
        userId,
        units: claim.amount,
        kind: claim.kind,
        claimId: claim.id || claim.claimId,
        childProject: claim.childProject || null,
        meta: claim.meta || {},
      });
    } catch {
      balance = await upside.getBalance(userId);
    }
    if (claim.status !== 'settled') {
      claim = await store.putItem(tenant, 'reward_claim', sanitizeId(claim.id), {
        ...claim,
        status: 'settled',
        settledAt: claim.settledAt || now(),
        updatedAt: now(),
      });
    }
    return { ok: true, alreadyClaimed, claim, upside: balance, transfer: claim.txId ? { id: claim.txId } : null };
  }

  /**
   * Grant reward coins + credit upside once per claimId.
   * claimId must be stable — never random.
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
      return finalizeSettled({ ...existing, id }, { alreadyClaimed: true });
    }
    // Ambiguous prior attempt: transfer already recorded — never send a second transfer.
    if (existing?.txId) {
      return finalizeSettled({ ...existing, id }, { alreadyClaimed: true });
    }

    const asset = assetCode || assetCodeFn();
    let claim = existing;
    if (!claim) {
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
          if (raced?.status === 'settled' || raced?.txId) {
            return finalizeSettled({ ...raced, id }, { alreadyClaimed: true });
          }
          claim = raced;
        } else {
          throw err;
        }
      }
    }

    // Claim the transfer slot so concurrent retries cannot both call Slyk.
    try {
      claim = await store.updateItem(
        tenant,
        'reward_claim',
        id,
        { status: 'transferring', updatedAt: now() },
        { expectStatus: 'pending', expectAbsent: ['txId'] },
      );
    } catch (err) {
      if (err instanceof ConditionFailed || err?.code === 'CONDITION_FAILED') {
        const raced = await getClaim(id);
        if (raced?.status === 'settled' || raced?.txId) {
          return finalizeSettled({ ...raced, id }, { alreadyClaimed: true });
        }
        if (raced?.status === 'transferring') {
          const conflict = new Error('Reward transfer already in progress; retry shortly');
          conflict.status = 409;
          conflict.code = 'transfer_in_progress';
          throw conflict;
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
      const master = await getMasterWallet(apiKey ? { apiKey } : {});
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
        apiKey,
      });

      // Persist txId immediately so a crash cannot cause a second transfer.
      claim = await store.putItem(tenant, 'reward_claim', id, {
        ...claim,
        status: 'transferring',
        txId: tx?.id || null,
        updatedAt: now(),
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

  return { grant, getClaim, upside, transferAndSettle, finalizeSettled };
}
