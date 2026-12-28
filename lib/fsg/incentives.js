/**
 * FAM-style rewards + upside for every launcher and child project.
 *
 * Reward coins are custom Slyk assets (non-cash). Upside is a durable ledger of
 * participation units proportional to contribution — not a payout promise.
 * Revenue-share conversion and SlykRaise stay gated ("Requires approval").
 *
 * Slyk does not deduplicate transfers by externalReference, so every grant is
 * recorded durably before any Slyk call, and ambiguous transfers are reconciled
 * via GET /transactions?filter[externalReference]=… before retry.
 */
import { ConditionFailed } from './store.js';
import { projectIdentity } from './resources.js';
import { rewardAssetFor, createSlykPublicApi } from './slyk.js';
import { SLYK_OWNER_EMAIL } from './constants.js';

/**
 * Default action catalog (FAM-style: share tasks, contribute, refer, launch).
 * Amounts are in the project's reward asset; upsideUnits track participation.
 */
export const DEFAULT_INCENTIVE_ACTIONS = Object.freeze({
  task: Object.freeze({
    key: 'task',
    label: 'Complete a task',
    how: 'Finish a startup-society or share task in this project.',
    amount: 10,
    upsideUnits: 10,
  }),
  contribute: Object.freeze({
    key: 'contribute',
    label: 'Contribute',
    how: 'Ship a verified contribution the project accepts.',
    amount: 25,
    upsideUnits: 25,
  }),
  refer: Object.freeze({
    key: 'refer',
    label: 'Refer someone',
    how: 'Bring a new signed-up user who joins this project.',
    amount: 50,
    upsideUnits: 50,
  }),
  launch_child: Object.freeze({
    key: 'launch_child',
    label: 'Launch a sub-project',
    how: 'Launch a child project from this launcher (launcher tenants only).',
    amount: 100,
    upsideUnits: 100,
  }),
  attract_user: Object.freeze({
    key: 'attract_user',
    label: 'Attract a user to a sub-project',
    how: 'A user you brought joins activity on a child launched from this launcher.',
    amount: 20,
    upsideUnits: 20,
  }),
});

const RETRYABLE_STATUSES = new Set(['pending', 'failed', 'transfer_sent']);

function now() {
  return new Date().toISOString();
}

function grantId({ action, participantId, dedupeKey }) {
  return `rg_${action}_${participantId}_${dedupeKey}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 180);
}

function txFailed(status) {
  return ['failed', 'rejected'].includes(String(status || '').toLowerCase());
}

export function createIncentives({
  config,
  store,
  slyk,
  fetchImpl = globalThis.fetch,
  /** In-process or remote helper with recordLauncherRollup(...). Wired by createFsg / tests. */
  launcherRollup = null,
}) {
  const project = () => projectIdentity(config.project).key;
  const launcher = () => projectIdentity(config.launcher || config.project).key;
  const asset = () => rewardAssetFor({
    tenant: config.slyk.domainSlug || projectIdentity(config.project).tenant,
    name: projectIdentity(config.project).name,
    code: config.slyk.rewardAssetCode,
    assetName: config.slyk.rewardAssetName,
  });

  function publicApi() {
    if (slyk?.transferReward && slyk?.walletIdForUser && slyk?.findTransferByExternalReference) {
      return slyk;
    }
    return createSlykPublicApi({
      apiKey: config.slyk.apiKey,
      baseUrl: config.slyk.baseUrl,
      fetchImpl,
      ownerEmail: config.slyk.ownerEmail || SLYK_OWNER_EMAIL,
      originWalletId: config.slyk.rewardOriginWalletId || '',
    });
  }

  async function ensureCatalog() {
    const tenant = project();
    const code = asset().code;
    const name = asset().name;
    const existing = await store.getItem(tenant, 'INCENTIVE_CATALOG', 'main');
    if (existing) {
      // When an explicit funded coin is configured, keep the catalog in sync (cmv≠cmvcoin).
      if (config.slyk.rewardAssetCode && existing.rewardAssetCode !== code) {
        return store.updateItem(tenant, 'INCENTIVE_CATALOG', 'main', {
          rewardAssetCode: code,
          rewardAssetName: name,
        });
      }
      return existing;
    }
    return store.putItem(tenant, 'INCENTIVE_CATALOG', 'main', {
      actions: DEFAULT_INCENTIVE_ACTIONS,
      rewardAssetCode: code,
      rewardAssetName: name,
      redeemableForCash: false,
      revenueShare: 'Requires approval',
      slykRaise: 'Requires approval',
      note: 'Reward coins are non-cash. Upside is participation tracking, not a guaranteed return.',
    }, { ifAbsent: true }).catch(async (err) => {
      if (err instanceof ConditionFailed) return store.getItem(tenant, 'INCENTIVE_CATALOG', 'main');
      throw err;
    });
  }

  async function catalog() {
    return (await ensureCatalog()) || { actions: DEFAULT_INCENTIVE_ACTIONS };
  }

  async function actionDef(action) {
    const cat = await catalog();
    const def = cat.actions?.[action] || DEFAULT_INCENTIVE_ACTIONS[action];
    if (!def) {
      const err = new Error(`unknown incentive action: ${action}`);
      err.status = 400;
      err.code = 'unknown_action';
      throw err;
    }
    return def;
  }

  async function getBalance({ participantId }) {
    const tenant = project();
    const grants = (await store.queryItems(tenant, 'REWARD_GRANT'))
      .filter((g) => g.participantId === participantId && g.status === 'granted');
    const rewardBalance = grants.reduce((sum, g) => sum + Number(g.amount || 0), 0);
    const upside = await store.getItem(tenant, 'UPSIDE', participantId);
    const pool = await store.getItem(tenant, 'UPSIDE_POOL', 'main');
    const poolUnits = Number(pool?.units || 0);
    const units = Number(upside?.units || 0);
    const shareOfRecordedBps = poolUnits > 0 ? Math.floor((units * 10_000) / poolUnits) : 0;
    return {
      participantId,
      project: tenant,
      launcher: launcher(),
      rewardAssetCode: asset().code,
      rewardBalance,
      rewardGrants: grants.length,
      upsideUnits: units,
      recordedPoolUnits: poolUnits,
      shareOfRecordedBps,
      redeemableForCash: false,
      note: 'Upside is recorded participation, not a cash claim. Payouts require approval.',
    };
  }

  async function recordUpside({
    participantId,
    units,
    action,
    dedupeKey,
    sourceProject = project(),
    meta = {},
  }) {
    const tenant = project();
    const eventId = `ue_${action}_${participantId}_${dedupeKey}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 180);
    try {
      await store.putItem(tenant, 'UPSIDE_EVENT', eventId, {
        participantId,
        units,
        action,
        sourceProject,
        meta,
        createdAt: now(),
      }, { ifAbsent: true });
    } catch (err) {
      if (err instanceof ConditionFailed) {
        return { ok: true, duplicate: true, eventId, units: 0 };
      }
      throw err;
    }

    const cur = await store.getItem(tenant, 'UPSIDE', participantId);
    const nextUnits = Number(cur?.units || 0) + units;
    const pool = await store.getItem(tenant, 'UPSIDE_POOL', 'main');
    const poolUnits = Number(pool?.units || 0) + units;
    await store.putItem(tenant, 'UPSIDE_POOL', 'main', {
      units: poolUnits,
      updatedAt: now(),
    });
    const shareOfRecordedBps = poolUnits > 0 ? Math.floor((nextUnits * 10_000) / poolUnits) : 0;
    await store.putItem(tenant, 'UPSIDE', participantId, {
      participantId,
      units: nextUnits,
      shareOfRecordedBps,
      updatedAt: now(),
    });

    return { ok: true, duplicate: false, eventId, units, totalUnits: nextUnits, shareOfRecordedBps };
  }

  /**
   * Credit upside on the launcher for activity that happened on a child.
   * Call from the launcher project context (in-process or via /fsg-upside-rollup).
   */
  async function recordLauncherRollup({
    participantId,
    units,
    action,
    dedupeKey,
    childProject,
  }) {
    return recordUpside({
      participantId,
      units,
      action: `child_${action}`,
      dedupeKey: `${childProject}:${dedupeKey}`,
      sourceProject: childProject,
      meta: { childProject, rolledUp: true },
    });
  }

  async function remoteLauncherRollup(args) {
    const url = config.launcherRollupUrl;
    const token = config.upsideRollupToken;
    if (!url || !token || !fetchImpl) {
      return {
        ok: false,
        code: 'launcher_rollup_unconfigured',
        error: 'FSG_LAUNCHER_URL and FSG_UPSIDE_ROLLUP_TOKEN required for child→launcher rollup',
      };
    }
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(args),
      });
      const text = typeof res.text === 'function' ? await res.text() : '';
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      if (!res.ok) {
        return {
          ok: false,
          code: 'launcher_rollup_failed',
          status: res.status,
          error: `rollup returned ${res.status}`,
          data,
        };
      }
      return { ok: true, ...(data || {}) };
    } catch (err) {
      return { ok: false, code: 'launcher_rollup_failed', error: err?.message || String(err) };
    }
  }

  function resolveRollup(override) {
    if (override !== undefined) return override;
    return launcherRollup;
  }

  async function rollupChildUpside(args, override) {
    if (launcher() === project()) return null;
    const target = resolveRollup(override);
    if (target?.recordLauncherRollup) return target.recordLauncherRollup(args);
    if (config.launcherRollupUrl) return remoteLauncherRollup(args);
    return {
      ok: false,
      code: 'launcher_rollup_unconfigured',
      error: 'no launcher rollup wired for this child',
    };
  }

  async function transferReward({
    participantId,
    amount,
    assetCode,
    externalReference,
    dryRun = false,
  }) {
    if (dryRun) {
      return { ok: true, dryRun: true, externalReference, amount, assetCode };
    }
    if (!config.slyk.apiKey && !slyk?.transferReward) {
      return { ok: false, code: 'slyk_api_key_missing', error: 'project Slyk API key required to transfer rewards' };
    }
    const api = publicApi();
    try {
      if (api.ensureRewardAssetCode) {
        const ensured = await api.ensureRewardAssetCode(assetCode);
        if (!ensured.ok) return ensured;
      }
      const destinationWalletId = await api.walletIdForUser(participantId);
      if (!destinationWalletId) {
        return {
          ok: false,
          code: 'destination_wallet_missing',
          error: `no Slyk wallet for user ${participantId}`,
        };
      }
      // Must be the domain master wallet (provision stores masterWalletId as this secret).
      const originWalletId = config.slyk.rewardOriginWalletId || await api.originWalletId();
      if (!originWalletId) {
        return {
          ok: false,
          code: 'origin_wallet_missing',
          error: 'master wallet (FSG_SLYK_REWARD_ORIGIN_WALLET_ID / masterWalletId) required for rewards',
        };
      }
      return api.transferReward({
        amount,
        assetCode,
        originWalletId,
        destinationWalletId,
        externalReference,
        description: `fsg-kit reward ${externalReference}`,
      });
    } catch (err) {
      return {
        ok: false,
        code: 'reward_transfer_failed',
        error: err?.message || String(err),
      };
    }
  }

  async function reconcileExistingTransfer(externalReference) {
    const api = publicApi();
    if (!api.findTransferByExternalReference) {
      return { ok: false, code: 'reconcile_unavailable', error: 'Slyk reconcile helper missing' };
    }
    return api.findTransferByExternalReference(externalReference);
  }

  async function finalizeGranted({
    tenant,
    id,
    grant,
    participantId,
    action,
    dedupeKey,
    def,
    meta,
    transfer,
    reconciled = false,
    rollupOverride,
  }) {
    const upside = grant.upsideEventId
      ? { ok: true, duplicate: true, eventId: grant.upsideEventId, units: 0 }
      : await recordUpside({
        participantId,
        units: def.upsideUnits,
        action,
        dedupeKey,
        sourceProject: tenant,
        meta,
      });

    let rolled = null;
    if (!grant.launcherRollupDone) {
      rolled = await rollupChildUpside({
        participantId,
        units: def.upsideUnits,
        action,
        dedupeKey,
        childProject: tenant,
      }, rollupOverride);
    }

    // Only mark rollup done on success; failures stay retryable without repaying.
    const rollupDone = Boolean(
      grant.launcherRollupDone
      || rolled == null
      || rolled.ok
      || rolled.duplicate,
    );
    const saved = await store.updateItem(tenant, 'REWARD_GRANT', id, {
      status: 'granted',
      transferred: true,
      dryRun: false,
      reconciled: Boolean(reconciled),
      upsideEventId: upside.eventId || grant.upsideEventId,
      transferId: transfer?.id || grant.transferId || null,
      launcherRollupDone: rollupDone,
      rollupError: rollupDone ? null : (rolled?.error || rolled?.code || 'rollup_pending'),
      grantedAt: grant.grantedAt || now(),
      error: null,
      code: null,
    });

    return {
      ok: true,
      duplicate: Boolean(reconciled || grant.status === 'granted'),
      reconciled: Boolean(reconciled),
      grant: saved,
      transfer: { ok: true, transfer },
      upside,
      launcherRollup: rolled,
      rollupPending: !rollupDone,
      redeemableForCash: false,
      note: 'Reward coins are non-cash. Upside tracking is live; payouts require approval.',
    };
  }

  async function retryLauncherRollupOnly({
    grant,
    tenant,
    id,
    def,
    rollupOverride,
  }) {
    const rolled = await rollupChildUpside({
      participantId: grant.participantId,
      units: def.upsideUnits,
      action: grant.action,
      dedupeKey: grant.dedupeKey,
      childProject: tenant,
    }, rollupOverride);
    if (rolled?.ok || rolled?.duplicate) {
      const saved = await store.updateItem(tenant, 'REWARD_GRANT', id, {
        launcherRollupDone: true,
        rollupError: null,
      });
      return {
        ok: true,
        duplicate: true,
        rollupRetried: true,
        grant: saved,
        launcherRollup: rolled,
        redeemableForCash: false,
        note: 'Reward already paid; launcher upside rollup completed.',
      };
    }
    return {
      ok: true,
      duplicate: true,
      rollupPending: true,
      grant,
      launcherRollup: rolled,
      redeemableForCash: false,
      note: 'Reward already paid; launcher upside rollup still pending.',
    };
  }

  /**
   * Server-verified grant. Idempotent on (action, participantId, dedupeKey).
   * Pending/failed/transfer_sent rows are retryable after reconciling Slyk.
   * dryRun never persists a granted reward.
   */
  async function grantReward({
    action,
    participantId,
    dedupeKey,
    meta = {},
    dryRun = false,
    rollupToLauncher = undefined,
  } = {}) {
    if (!participantId) {
      const err = new Error('participantId required');
      err.status = 401;
      err.code = 'auth_required';
      throw err;
    }
    if (!dedupeKey) {
      const err = new Error('dedupeKey required for idempotent rewards');
      err.status = 400;
      err.code = 'dedupe_required';
      throw err;
    }
    const def = await actionDef(action);
    const tenant = project();
    const id = grantId({ action, participantId, dedupeKey });
    const assetCode = asset().code;

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        planned: true,
        grant: {
          id,
          status: 'dry_run',
          action,
          participantId,
          dedupeKey,
          amount: def.amount,
          upsideUnits: def.upsideUnits,
          assetCode,
        },
        note: 'Dry run only — no durable grant and no Slyk transfer.',
      };
    }

    let grant = await store.getItem(tenant, 'REWARD_GRANT', id);
    if (!grant) {
      try {
        grant = await store.putItem(tenant, 'REWARD_GRANT', id, {
          status: 'pending',
          action,
          participantId,
          dedupeKey,
          amount: def.amount,
          upsideUnits: def.upsideUnits,
          assetCode,
          externalReference: id,
          meta,
          project: tenant,
          launcher: launcher(),
          createdAt: now(),
        }, { ifAbsent: true });
      } catch (err) {
        if (!(err instanceof ConditionFailed)) throw err;
        grant = await store.getItem(tenant, 'REWARD_GRANT', id);
      }
    }

    if (!grant) {
      return { ok: false, code: 'grant_missing', error: 'could not create or load reward grant' };
    }

    if (grant.status === 'granted') {
      if (!grant.launcherRollupDone && launcher() !== project()) {
        return retryLauncherRollupOnly({
          grant,
          tenant,
          id,
          def,
          rollupOverride: rollupToLauncher,
        });
      }
      return {
        ok: true,
        duplicate: true,
        grant,
        redeemableForCash: false,
        note: 'Reward coins are non-cash. Upside tracking is live; payouts require approval.',
      };
    }

    if (!RETRYABLE_STATUSES.has(grant.status)) {
      return {
        ok: false,
        grant,
        code: 'grant_not_retryable',
        error: `grant status ${grant.status} cannot be retried`,
      };
    }

    // Always reconcile before sending another transfer. Lookup failures must not look like "no tx".
    const reconciled = await reconcileExistingTransfer(id);
    if (!reconciled.ok) {
      await store.updateItem(tenant, 'REWARD_GRANT', id, {
        code: reconciled.code || 'reconcile_failed',
        error: reconciled.error || 'Slyk transfer lookup failed; grant left unresolved',
      });
      return {
        ok: false,
        retryable: true,
        code: reconciled.code || 'reconcile_failed',
        error: reconciled.error || 'cannot reconcile prior transfer; not resending',
        grant: await store.getItem(tenant, 'REWARD_GRANT', id),
      };
    }

    if (reconciled.transfer && !txFailed(reconciled.transfer.status)) {
      return finalizeGranted({
        tenant,
        id,
        grant,
        participantId,
        action,
        dedupeKey,
        def,
        meta,
        transfer: reconciled.transfer,
        reconciled: true,
        rollupOverride: rollupToLauncher,
      });
    }

    if (grant.status === 'transfer_sent') {
      // Definitive empty reconcile after transfer_sent: mark failed and stop this call.
      // A later invocation may retry the transfer once — never flip+resend in the same call.
      await store.updateItem(tenant, 'REWARD_GRANT', id, {
        status: 'failed',
        code: 'transfer_unconfirmed',
        error: 'transfer_sent with no matching Slyk transaction after successful lookup',
      });
      return {
        ok: false,
        retryable: true,
        code: 'transfer_unconfirmed',
        error: 'Prior transfer unconfirmed; marked failed for a later safe retry',
        grant: await store.getItem(tenant, 'REWARD_GRANT', id),
      };
    }

    // pending or failed with definitive empty reconcile — safe to (re)send once.
    try {
      await store.updateItem(tenant, 'REWARD_GRANT', id, {
        status: 'transfer_sent',
        transferAttemptedAt: now(),
      }, { expectStatus: grant.status });
    } catch (err) {
      if (err instanceof ConditionFailed) {
        const raced = await store.getItem(tenant, 'REWARD_GRANT', id);
        if (raced?.status === 'granted') {
          if (!raced.launcherRollupDone && launcher() !== project()) {
            return retryLauncherRollupOnly({
              grant: raced, tenant, id, def, rollupOverride: rollupToLauncher,
            });
          }
          return { ok: true, duplicate: true, grant: raced };
        }
        return {
          ok: false,
          retryable: true,
          code: 'grant_race',
          error: 'grant state changed during transfer',
          grant: raced,
        };
      }
      throw err;
    }

    const transfer = await transferReward({
      participantId,
      amount: def.amount,
      assetCode,
      externalReference: id,
      dryRun: false,
    });

    if (!transfer.ok) {
      const after = await reconcileExistingTransfer(id);
      if (!after.ok) {
        // Leave transfer_sent unresolved — do not mark failed or resend.
        await store.updateItem(tenant, 'REWARD_GRANT', id, {
          code: after.code || 'reconcile_failed',
          error: after.error || 'transfer failed and reconcile unavailable',
        });
        return {
          ok: false,
          retryable: true,
          code: after.code || 'reconcile_failed',
          error: after.error || 'transfer result ambiguous',
          grant: await store.getItem(tenant, 'REWARD_GRANT', id),
          transfer,
        };
      }
      if (after.transfer && !txFailed(after.transfer.status)) {
        return finalizeGranted({
          tenant,
          id,
          grant: await store.getItem(tenant, 'REWARD_GRANT', id),
          participantId,
          action,
          dedupeKey,
          def,
          meta,
          transfer: after.transfer,
          reconciled: true,
          rollupOverride: rollupToLauncher,
        });
      }
      await store.updateItem(tenant, 'REWARD_GRANT', id, {
        status: 'failed',
        error: transfer.error,
        code: transfer.code,
      });
      return {
        ok: false,
        retryable: true,
        grant: await store.getItem(tenant, 'REWARD_GRANT', id),
        transfer,
      };
    }

    return finalizeGranted({
      tenant,
      id,
      grant: await store.getItem(tenant, 'REWARD_GRANT', id),
      participantId,
      action,
      dedupeKey,
      def,
      meta,
      transfer: transfer.transfer || transfer,
      reconciled: false,
      rollupOverride: rollupToLauncher,
    });
  }

  function howToEarn(cat) {
    return Object.values(cat.actions || DEFAULT_INCENTIVE_ACTIONS).map((a) => ({
      action: a.key,
      label: a.label,
      how: a.how,
      rewardAmount: a.amount,
      upsideUnits: a.upsideUnits,
      assetCode: asset().code,
    }));
  }

  async function dashboard({ participantId }) {
    const cat = await catalog();
    const balance = await getBalance({ participantId });
    const recent = (await store.queryItems(project(), 'REWARD_GRANT'))
      .filter((g) => g.participantId === participantId)
      .sort((a, b) => String(b.grantedAt || b.createdAt).localeCompare(String(a.grantedAt || a.createdAt)))
      .slice(0, 20);
    return {
      project: project(),
      launcher: launcher(),
      participantId,
      reward: {
        assetCode: asset().code,
        assetName: asset().name,
        balance: balance.rewardBalance,
        redeemableForCash: false,
      },
      upside: {
        units: balance.upsideUnits,
        recordedPoolUnits: balance.recordedPoolUnits,
        shareOfRecordedBps: balance.shareOfRecordedBps,
        includesChildActivity: launcher() === project(),
        note: 'Participation ledger only — not a guaranteed return or cash claim.',
      },
      howToEarn: howToEarn(cat),
      recent,
      gates: {
        revenueShare: 'Requires approval',
        slykRaise: 'Requires approval',
      },
    };
  }

  /** Minimal signed-in HTML surface so incentives are visible without a separate frontend. */
  function renderIncentivesHtml(dash) {
    const earnRows = dash.howToEarn.map((a) => (
      `<tr><td>${escapeHtml(a.label)}</td><td>${a.rewardAmount} ${escapeHtml(a.assetCode)}</td><td>${a.upsideUnits} units</td><td>${escapeHtml(a.how)}</td></tr>`
    )).join('');
    const recentRows = (dash.recent || []).map((g) => (
      `<tr><td>${escapeHtml(g.action)}</td><td>${g.amount}</td><td>${escapeHtml(g.status)}</td><td>${escapeHtml(g.grantedAt || g.createdAt || '')}</td></tr>`
    )).join('') || '<tr><td colspan="4">No rewards yet — complete a task to start.</td></tr>';
    const sharePct = ((dash.upside.shareOfRecordedBps || 0) / 100).toFixed(2);
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(dash.project)} incentives</title>
  <style>
    :root { --ink:#1a1f16; --paper:#f3efe6; --accent:#2f6b4f; --muted:#5c6458; }
    body { margin:0; font-family:"Source Serif 4",Georgia,serif; background:
      radial-gradient(circle at 10% 0%, #dfe9df 0%, transparent 40%),
      linear-gradient(160deg, #f7f3ea, #e7efe8 55%, #f3efe6); color:var(--ink); }
    main { max-width:720px; margin:0 auto; padding:2.5rem 1.25rem 4rem; }
    h1 { font-size:clamp(1.8rem,4vw,2.6rem); margin:0 0 .35rem; letter-spacing:-.02em; }
    .sub { color:var(--muted); margin:0 0 1.75rem; }
    section { margin:1.75rem 0; }
    h2 { font-size:1.15rem; margin:0 0 .75rem; color:var(--accent); }
    .stat { font-size:2rem; font-weight:600; }
    .note { font-size:.92rem; color:var(--muted); }
    table { width:100%; border-collapse:collapse; font-size:.95rem; }
    th, td { text-align:left; padding:.55rem .4rem; border-bottom:1px solid #d5d8ce; vertical-align:top; }
    th { color:var(--muted); font-weight:600; font-size:.8rem; text-transform:uppercase; letter-spacing:.04em; }
  </style>
</head>
<body>
<main>
  <h1>${escapeHtml(dash.project)}</h1>
  <p class="sub">Your rewards and upside in this ${dash.launcher === dash.project ? 'launcher' : 'project'}.</p>
  <section>
    <h2>Reward balance</h2>
    <div class="stat">${dash.reward.balance} ${escapeHtml(dash.reward.assetCode)}</div>
    <p class="note">Non-cash reward coin. Not redeemable for cash.</p>
  </section>
  <section>
    <h2>Your upside</h2>
    <div class="stat">${dash.upside.units} units</div>
    <p class="note">${sharePct}% of ${dash.upside.recordedPoolUnits} recorded units in this ${dash.launcher === dash.project ? 'launcher' : 'project'}. ${escapeHtml(dash.upside.note)}</p>
  </section>
  <section>
    <h2>How to earn more</h2>
    <table>
      <thead><tr><th>Action</th><th>Reward</th><th>Upside</th><th>How</th></tr></thead>
      <tbody>${earnRows}</tbody>
    </table>
  </section>
  <section>
    <h2>Recent rewards</h2>
    <table>
      <thead><tr><th>Action</th><th>Amount</th><th>Status</th><th>When</th></tr></thead>
      <tbody>${recentRows}</tbody>
    </table>
  </section>
  <p class="note">Revenue share and SlykRaise: Requires approval. No guaranteed returns.</p>
</main>
</body>
</html>`;
  }

  return {
    ensureCatalog,
    catalog,
    getBalance,
    grantReward,
    recordUpside,
    recordLauncherRollup,
    dashboard,
    renderIncentivesHtml,
    DEFAULT_INCENTIVE_ACTIONS,
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
