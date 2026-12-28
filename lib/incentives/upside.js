/**
 * Durable upside participation ledger (FAM securities-style, off-chain until offerings open).
 * 1 reward coin earned → 1 upside unit (par mapping from SHARED-SLYK-ECONOMY).
 * Payouts / conversion stay Requires approval — this module only tracks and displays.
 */

import { ConditionFailed } from '../fsg/store.js';
import { HARD_CAP, TOP_N, FOUNDING_POOL_FRAC } from './economy.js';

function now() {
  return new Date().toISOString();
}

function sanitizeId(raw) {
  return String(raw || '')
    .replace(/[^A-Za-z0-9_.:@-]+/g, '_')
    .slice(0, 128);
}

export function createUpsideLedger({ store, tenant, launcherTenant = null }) {
  if (!store) throw new Error('upside ledger requires store');
  if (!tenant) throw new Error('upside ledger requires tenant');

  async function getBalance(userId) {
    const row = await store.getItem(tenant, 'upside_balance', sanitizeId(userId));
    return {
      userId,
      units: Number(row?.units) || 0,
      hardCap: HARD_CAP,
      shareOfCapPct: HARD_CAP ? ((Number(row?.units) || 0) / HARD_CAP) * 100 : 0,
      topN: TOP_N,
      foundingPoolFrac: FOUNDING_POOL_FRAC,
      status: 'tracked',
      payouts: 'Requires approval',
      conversion: 'Requires approval',
      note: 'Tracked participation proportional to contribution. Not a guaranteed return. Payouts and conversion require approval.',
      updatedAt: row?.updatedAt || null,
    };
  }

  async function credit({
    userId,
    units,
    kind,
    claimId,
    childProject = null,
    meta = {},
  }) {
    const n = Math.floor(Number(units));
    if (!userId || n <= 0) {
      const err = new Error('Invalid upside credit');
      err.status = 400;
      throw err;
    }
    const entryId = sanitizeId(claimId || `${kind}:${userId}:${Date.now()}`);
    try {
      await store.putItem(
        tenant,
        'upside_entry',
        entryId,
        {
          userId,
          units: n,
          kind,
          claimId: claimId || entryId,
          childProject,
          meta,
          createdAt: now(),
        },
        { ifAbsent: true },
      );
    } catch (err) {
      if (err instanceof ConditionFailed || err?.code === 'CONDITION_FAILED') {
        return getBalance(userId);
      }
      throw err;
    }

    const prev = await store.getItem(tenant, 'upside_balance', sanitizeId(userId));
    const nextUnits = (Number(prev?.units) || 0) + n;
    if (nextUnits > HARD_CAP) {
      const err = new Error(`Would exceed ${HARD_CAP} capped upside supply`);
      err.status = 409;
      err.code = 'upside_cap';
      throw err;
    }
    await store.putItem(tenant, 'upside_balance', sanitizeId(userId), {
      userId,
      units: nextUnits,
      lastKind: kind,
      lastChildProject: childProject,
      updatedAt: now(),
      createdAt: prev?.createdAt || now(),
    });

    // Launcher upside includes sub-project participation (dual-write).
    if (childProject && launcherTenant && launcherTenant !== tenant) {
      const launcher = createUpsideLedger({ store, tenant: launcherTenant });
      await launcher.credit({
        userId,
        units: n,
        kind,
        claimId: `child:${childProject}:${entryId}`,
        childProject,
        meta: { ...meta, rolledUpFrom: tenant },
      });
    }

    return getBalance(userId);
  }

  async function listEntries(userId, { limit = 50 } = {}) {
    const all = await store.queryItems(tenant, 'upside_entry');
    return all
      .filter((e) => e.userId === userId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, limit);
  }

  async function summary(userId) {
    const balance = await getBalance(userId);
    const entries = await listEntries(userId, { limit: 20 });
    return {
      ...balance,
      recent: entries,
      display: {
        unitsLabel: `${balance.units} upside units`,
        ofCap: `${balance.shareOfCapPct.toFixed(4)}% of ${HARD_CAP.toLocaleString()} participation hard cap`,
        poolNote: 'Tracked participation only. Revenue-share payouts and conversion require approval — not a promised return.',
      },
    };
  }

  return { getBalance, credit, listEntries, summary, tenant, hardCap: HARD_CAP };
}
