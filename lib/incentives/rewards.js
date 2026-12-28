/**
 * Server-verified, idempotent reward grants.
 * Slyk does not dedupe transfers by externalReference — durable claim rows + txId
 * are the source of truth. Never re-transfer a claim that already has a txId.
 * Reconcile ambiguous/stuck transfers via filter[externalReference]; if lookup fails, do not resend.
 */

import { ConditionFailed } from '../fsg/store.js';
import {
  findTransactionsByExternalReference,
  getMasterWalletId,
  rewardAssetCode,
  slykAdminTransfer,
  slykGet,
} from '../slyk-client.js';
import { REWARD_AMOUNTS } from './economy.js';
import { createUpsideLedger } from './upside.js';

/** Claims stuck in transferring longer than this may be recovered / retried. */
export const TRANSFER_STALE_MS = 90_000;

const COMPLETED_STATUSES = new Set(['completed', 'complete', 'settled', 'confirmed', 'success']);

function now() {
  return new Date().toISOString();
}

function sanitizeId(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_.:@-]+/g, '_')
    .slice(0, 128);
}

export function isTransferComplete(tx) {
  if (!tx) return false;
  return COMPLETED_STATUSES.has(String(tx.status || '').toLowerCase());
}

export function isTransferFailed(tx) {
  if (!tx) return false;
  return ['failed', 'rejected', 'cancelled', 'canceled', 'void'].includes(
    String(tx.status || '').toLowerCase(),
  );
}

function ageMs(claim) {
  const t = Date.parse(
    claim?.transferStartedAt || claim?.updatedAt || claim?.createdAt || '',
  );
  return Number.isFinite(t) ? Date.now() - t : Infinity;
}

/**
 * Create + approve/confirm a transfer. Returns only when status is completed.
 * Sets externalReference = claimId for later reconciliation.
 */
export async function transferAndSettle({
  amount,
  assetCode,
  fromWalletId,
  toWalletId,
  description,
  customData,
  slykTransfer,
  apiKey,
  getTransaction,
  externalReference,
}) {
  const transfer =
    slykTransfer ||
    ((path, body) => slykAdminTransfer(path, body, { apiKey }));

  const claimRef = externalReference || customData?.claimId || null;
  const tx = await transfer('/transactions/transfer', {
    amount: String(amount),
    assetCode,
    code: 'internal',
    originWalletId: fromWalletId,
    destinationWalletId: toWalletId,
    description,
    externalReference: claimRef || undefined,
    customData,
  });

  let current = tx;
  if (current?.status === 'pending' || current?.status === 'processing') {
    try {
      if (current.status === 'pending') {
        await transfer(`/transactions/${current.id}/approve`, {});
      }
      const confirmed = await transfer(`/transactions/${current.id}/confirm`, {});
      if (confirmed && typeof confirmed === 'object') {
        current = { ...current, ...confirmed, id: current.id };
      }
    } catch {
      /* may already be settled — re-fetch below */
    }
  }

  if (!isTransferComplete(current) && typeof getTransaction === 'function' && current?.id) {
    try {
      const fresh = await getTransaction(current.id);
      if (fresh) current = fresh;
    } catch {
      /* keep current */
    }
  }

  if (!isTransferComplete(current)) {
    const err = new Error('Reward transfer not completed');
    err.status = 502;
    err.code = 'transfer_incomplete';
    err.tx = current;
    throw err;
  }
  return current;
}

/**
 * @param {object} opts
 * @param {object} opts.store
 * @param {string} opts.tenant
 * @param {string} [opts.launcherTenant]
 * @param {Function} [opts.slykTransfer]
 * @param {Function} [opts.getMasterWallet]
 * @param {Function} [opts.assetCodeFn]
 * @param {string} [opts.apiKey]
 * @param {Function} [opts.findTransferByExternalReference]
 * @param {Function} [opts.getTransaction]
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
    findTransferByExternalReference,
    getTransaction,
  } = opts;
  if (!store || !tenant) throw new Error('reward granter requires store and tenant');

  const upside = createUpsideLedger({ store, tenant, launcherTenant });

  async function getClaim(claimId) {
    return store.getItem(tenant, 'reward_claim', sanitizeId(claimId));
  }

  async function defaultGetTransaction(txId) {
    if (!txId) return null;
    return slykGet(`/transactions/${encodeURIComponent(txId)}`, {}, { apiKey, authMode: 'apikey' });
  }

  async function defaultFindByExternalReference(claimId) {
    const rows = await findTransactionsByExternalReference(claimId, { apiKey });
    // Only exact matches are returned by the helper; prefer a completed row.
    if (!rows.length) return null;
    return rows.find((r) => isTransferComplete(r)) || rows[0];
  }

  const resolveTx = getTransaction || defaultGetTransaction;
  const findByRef = findTransferByExternalReference || defaultFindByExternalReference;

  async function finalizeSettled(claim, { alreadyClaimed = true, transfer = null } = {}) {
    const userId = claim.userId;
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
    return {
      ok: true,
      alreadyClaimed,
      claim,
      upside: balance,
      transfer: transfer || (claim.txId ? { id: claim.txId } : null),
    };
  }

  async function tryCompleteExistingTx(claim, tx) {
    if (!tx?.id) return null;
    let current = tx;
    if (!isTransferComplete(current) && !isTransferFailed(current)) {
      const transfer =
        slykTransfer ||
        ((path, body) => slykAdminTransfer(path, body, { apiKey }));
      try {
        if (current.status === 'pending') await transfer(`/transactions/${current.id}/approve`, {});
        if (current.status === 'pending' || current.status === 'processing') {
          const confirmed = await transfer(`/transactions/${current.id}/confirm`, {});
          if (confirmed && typeof confirmed === 'object') {
            current = { ...current, ...confirmed, id: current.id };
          }
        }
      } catch {
        /* re-fetch */
      }
      try {
        const fresh = await resolveTx(current.id);
        if (fresh) current = fresh;
      } catch {
        /* keep */
      }
    }
    if (isTransferComplete(current)) {
      const updated = await store.putItem(tenant, 'reward_claim', sanitizeId(claim.id), {
        ...claim,
        txId: current.id,
        status: 'settled',
        settledAt: now(),
        updatedAt: now(),
      });
      return finalizeSettled(updated, { alreadyClaimed: true, transfer: current });
    }
    if (isTransferFailed(current)) {
      // Failed on Slyk — clear txId and reopen for a careful retry after stale window.
      await store.putItem(tenant, 'reward_claim', sanitizeId(claim.id), {
        ...claim,
        status: 'pending',
        txId: null,
        lastError: `slyk_tx_${current.status}`,
        failedTxId: current.id,
        updatedAt: now(),
      });
      return null;
    }
    // Still in flight — do not resend.
    const err = new Error('Reward transfer already in progress; retry shortly');
    err.status = 409;
    err.code = 'transfer_in_progress';
    err.tx = current;
    throw err;
  }

  /**
   * Reconcile a transferring claim that has no local txId (crash / pre-save failure)
   * via Slyk externalReference. If the lookup itself fails, do not create a new transfer.
   */
  async function reconcileTransferring(claim) {
    const id = sanitizeId(claim.id);
    if (claim.txId) {
      let tx = null;
      try {
        tx = await resolveTx(claim.txId);
      } catch {
        const err = new Error('Could not verify existing reward transfer; not resending');
        err.status = 503;
        err.code = 'transfer_lookup_failed';
        throw err;
      }
      return tryCompleteExistingTx(claim, tx || { id: claim.txId, status: 'unknown' });
    }

    let found = null;
    try {
      found = await findByRef(id);
    } catch (err) {
      const wrapped = new Error('Could not reconcile reward transfer; not resending');
      wrapped.status = 503;
      wrapped.code = 'external_ref_lookup_failed';
      wrapped.cause = err;
      throw wrapped;
    }

    if (found?.id) {
      const withTx = await store.putItem(tenant, 'reward_claim', id, {
        ...claim,
        txId: found.id,
        status: 'transferring',
        updatedAt: now(),
      });
      return tryCompleteExistingTx(withTx, found);
    }

    // No Slyk transfer found. If stale, reopen as pending so a new attempt can proceed.
    if (ageMs(claim) >= TRANSFER_STALE_MS) {
      await store.updateItem(
        tenant,
        'reward_claim',
        id,
        { status: 'pending', lastError: 'stale_transferring_reopened', updatedAt: now() },
        { expectStatus: 'transferring', expectAbsent: ['txId'] },
      );
      return null; // caller retries grant path
    }

    const conflict = new Error('Reward transfer already in progress; retry shortly');
    conflict.status = 409;
    conflict.code = 'transfer_in_progress';
    throw conflict;
  }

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

    let existing = await getClaim(id);
    if (existing?.status === 'settled') {
      return finalizeSettled({ ...existing, id }, { alreadyClaimed: true });
    }

    // Have a txId but not settled — reconcile completion; never send a second transfer.
    if (existing?.txId) {
      const reconciled = await tryCompleteExistingTx({ ...existing, id }, { id: existing.txId });
      if (reconciled) return reconciled;
      existing = await getClaim(id);
    }

    if (existing?.status === 'transferring') {
      const reconciled = await reconcileTransferring({ ...existing, id });
      if (reconciled) return reconciled;
      existing = await getClaim(id);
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
          if (raced?.status === 'settled') {
            return finalizeSettled({ ...raced, id }, { alreadyClaimed: true });
          }
          if (raced?.txId) {
            const reconciled = await tryCompleteExistingTx({ ...raced, id }, { id: raced.txId });
            if (reconciled) return reconciled;
          }
          if (raced?.status === 'transferring') {
            const reconciled = await reconcileTransferring({ ...raced, id });
            if (reconciled) return reconciled;
          }
          claim = await getClaim(id);
        } else {
          throw err;
        }
      }
    }

    if (skipTransfer) {
      // Upside-only path (no Slyk movement) — still durable.
      const settled = await store.putItem(tenant, 'reward_claim', id, {
        ...claim,
        status: 'settled',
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
      return { ok: true, alreadyClaimed: false, claim: settled, transfer: null, upside: balance };
    }

    // Resolve destinations BEFORE taking the transferring slot so failures stay retryable.
    if (!walletId) {
      const err = new Error('walletId required to transfer reward coins');
      err.status = 400;
      throw err;
    }
    let master;
    try {
      master = await getMasterWallet(apiKey ? { apiKey } : {});
    } catch (err) {
      const wrapped = new Error(err.message || 'Master wallet lookup failed');
      wrapped.status = 503;
      wrapped.code = 'master_wallet_lookup_failed';
      throw wrapped;
    }
    if (!master) {
      const err = new Error('Master wallet not configured for reward transfers');
      err.status = 503;
      err.code = 'master_wallet_missing';
      throw err;
    }

    // Always reconcile by externalReference before any new transfer — even from pending.
    // A lost HTTP response may have created a Slyk transfer without a local txId.
    let priorByRef = null;
    try {
      priorByRef = await findByRef(id);
    } catch (err) {
      const wrapped = new Error('Could not reconcile reward transfer; not resending');
      wrapped.status = 503;
      wrapped.code = 'external_ref_lookup_failed';
      wrapped.cause = err;
      throw wrapped;
    }
    if (priorByRef?.id) {
      if (isTransferFailed(priorByRef)) {
        // Prior attempt failed on Slyk — remember it and send a new transfer (Slyk does not dedupe).
        claim = await store.putItem(tenant, 'reward_claim', id, {
          ...claim,
          status: 'pending',
          txId: null,
          failedTxId: priorByRef.id,
          lastError: `slyk_tx_${priorByRef.status}`,
          walletId,
          updatedAt: now(),
        });
      } else {
        claim = await store.putItem(tenant, 'reward_claim', id, {
          ...claim,
          status: 'transferring',
          txId: priorByRef.id,
          walletId,
          transferStartedAt: claim.transferStartedAt || now(),
          updatedAt: now(),
        });
        const reconciled = await tryCompleteExistingTx({ ...claim, id }, priorByRef);
        if (reconciled) return reconciled;
        const conflict = new Error('Reward transfer already in progress; retry shortly');
        conflict.status = 409;
        conflict.code = 'transfer_in_progress';
        throw conflict;
      }
    }

    try {
      claim = await store.updateItem(
        tenant,
        'reward_claim',
        id,
        {
          status: 'transferring',
          walletId,
          transferStartedAt: now(),
          updatedAt: now(),
        },
        { expectStatus: 'pending', expectAbsent: ['txId'] },
      );
    } catch (err) {
      if (err instanceof ConditionFailed || err?.code === 'CONDITION_FAILED') {
        const raced = await getClaim(id);
        if (raced?.status === 'settled') {
          return finalizeSettled({ ...raced, id }, { alreadyClaimed: true });
        }
        if (raced?.txId || raced?.status === 'transferring') {
          const reconciled = raced.txId
            ? await tryCompleteExistingTx({ ...raced, id }, { id: raced.txId })
            : await reconcileTransferring({ ...raced, id });
          if (reconciled) return reconciled;
          // Stale reopen → fall through with fresh pending claim
          claim = await getClaim(id);
          if (claim?.status !== 'pending') {
            const conflict = new Error('Reward transfer already in progress; retry shortly');
            conflict.status = 409;
            conflict.code = 'transfer_in_progress';
            throw conflict;
          }
          // Re-check externalReference after stale reopen before sending.
          let again = null;
          try {
            again = await findByRef(id);
          } catch (lookupErr) {
            const wrapped = new Error('Could not reconcile reward transfer; not resending');
            wrapped.status = 503;
            wrapped.code = 'external_ref_lookup_failed';
            wrapped.cause = lookupErr;
            throw wrapped;
          }
          if (again?.id) {
            if (isTransferFailed(again)) {
              claim = await store.putItem(tenant, 'reward_claim', id, {
                ...claim,
                status: 'pending',
                txId: null,
                failedTxId: again.id,
                lastError: `slyk_tx_${again.status}`,
                updatedAt: now(),
              });
            } else {
              const reconciledAgain = await tryCompleteExistingTx(
                { ...claim, id, txId: again.id },
                again,
              );
              if (reconciledAgain) return reconciledAgain;
              const conflict = new Error('Reward transfer already in progress; retry shortly');
              conflict.status = 409;
              conflict.code = 'transfer_in_progress';
              throw conflict;
            }
          }
        } else {
          claim = raced;
        }
      } else {
        throw err;
      }
    }

    let tx = null;
    try {
      tx = await transferAndSettle({
        amount: n,
        assetCode: asset,
        fromWalletId: master,
        toWalletId: walletId,
        description: description || `Optimism reward: ${kind}`,
        externalReference: id,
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
        getTransaction: resolveTx,
      });
    } catch (err) {
      // Persist txId if Slyk created a transfer but completion failed — never lose the pointer.
      if (err?.tx?.id) {
        await store.putItem(tenant, 'reward_claim', id, {
          ...claim,
          status: 'transferring',
          txId: err.tx.id,
          lastError: err.code || err.message,
          updatedAt: now(),
        });
        throw err;
      }
      // Response may have been lost after Slyk accepted the transfer — reconcile before reopening.
      let found = null;
      try {
        found = await findByRef(id);
      } catch (lookupErr) {
        await store.putItem(tenant, 'reward_claim', id, {
          ...claim,
          status: 'transferring',
          lastError: 'transfer_response_lost_lookup_failed',
          updatedAt: now(),
        });
        const wrapped = new Error('Could not reconcile reward transfer; not resending');
        wrapped.status = 503;
        wrapped.code = 'external_ref_lookup_failed';
        wrapped.cause = lookupErr;
        throw wrapped;
      }
      if (found?.id) {
        await store.putItem(tenant, 'reward_claim', id, {
          ...claim,
          status: 'transferring',
          txId: found.id,
          lastError: err.code || err.message || 'transfer_response_lost',
          updatedAt: now(),
        });
        const reconciled = await tryCompleteExistingTx({ ...claim, id, txId: found.id }, found);
        if (reconciled) return reconciled;
        throw err;
      }
      // Confirmed no Slyk transfer — safe to reopen pending for a later attempt.
      try {
        await store.updateItem(
          tenant,
          'reward_claim',
          id,
          {
            status: 'pending',
            lastError: err.code || err.message || 'transfer_failed',
            updatedAt: now(),
          },
          { expectStatus: 'transferring', expectAbsent: ['txId'] },
        );
      } catch {
        /* another writer may have progressed the claim */
      }
      throw err;
    }

    claim = await store.putItem(tenant, 'reward_claim', id, {
      ...claim,
      status: 'settled',
      txId: tx.id,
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

    return { ok: true, alreadyClaimed: false, claim, transfer: tx, upside: balance };
  }

  return {
    grant,
    getClaim,
    upside,
    transferAndSettle,
    finalizeSettled,
    reconcileTransferring,
  };
}
