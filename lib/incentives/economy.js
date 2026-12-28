/**
 * FAM-style economy defaults for Optimism and every child it launches.
 * Allocation percentages match SHARED-SLYK-ECONOMY / FAM upside-hub — do not invent new terms.
 * Reward coins are non-cash. Revenue-share payouts / conversion / SlykRaise stay Requires approval.
 */

import { rewardAssetFor } from '../fsg/slyk.js';
import { rewardAssetCode, rewardAssetSymbol } from '../slyk-client.js';

/** Hard cap of reward coins per Slyk tenant (SHARED-SLYK-ECONOMY). */
export const HARD_CAP = 1_000_000;
/** Top convert slots when offerings open (FAM / SHARED-SLYK-ECONOMY). */
export const TOP_N = 35;
/**
 * Internal draft only (SHARED-SLYK-ECONOMY). Never show to users as a promised
 * revenue percentage — offerings/payouts stay Requires approval.
 */
export const SHARE_POOL_PCT_DRAFT = 20;
/** @deprecated use SHARE_POOL_PCT_DRAFT — not a user-facing promise */
export const SHARE_POOL_PCT = SHARE_POOL_PCT_DRAFT;
/** Founding / early pool fraction of hard cap (FAM upside-hub foundingPoolFrac). */
export const FOUNDING_POOL_FRAC = 0.35;
/** Peg used only for deposit-refund math in the shared economy (1 coin ↔ $1 accounting). */
export const REFUND_PEG_USD = 1;
/**
 * Referral earn % is read from Slyk Growth Tools settings when configured.
 * Do not invent a percentage in UI — Naval/FAM show only the live setting value.
 */
export const DEFAULT_REFERRAL_EARN_PCT = null;

/** Participation reward amounts (non-cash). Stipend-style base 10; FAM utility path. */
export const REWARD_AMOUNTS = Object.freeze({
  complete_task: 10,
  contribute: 25,
  referral_signup: 50,
  launch_subproject: 100,
  attract_user: 25,
});

/**
 * Launcher stays on the funded optimism coin. Children get a custom non-cash code
 * via rewardAssetFor (≤3-char / reserved cash codes get a "coin" suffix).
 */
export function projectRewardAsset(projectSlug, { isLauncher = false } = {}) {
  if (isLauncher) {
    return {
      code: rewardAssetCode(),
      symbol: rewardAssetSymbol(),
      hardCap: HARD_CAP,
    };
  }
  const slug = String(projectSlug || 'child')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 16) || 'child';
  const derived = rewardAssetFor({ tenant: slug, name: projectSlug || slug });
  return {
    code: derived.code,
    symbol: derived.symbol || derived.code.slice(0, 6).toUpperCase(),
    hardCap: HARD_CAP,
  };
}

export function earnCatalog({ isLauncher = true, asset } = {}) {
  const a = asset || projectRewardAsset('optimism', { isLauncher: true });
  const rows = [
    {
      kind: 'complete_task',
      title: 'Complete a task',
      description:
        'Rewards for contribute / invite / launch / attract are paid only after server-verified events — not by marking a task complete.',
      amount: REWARD_AMOUNTS.complete_task,
      amountLabel: `${REWARD_AMOUNTS.complete_task} ${a.symbol}`,
      selfClaimable: false,
    },
    {
      kind: 'contribute',
      title: 'Contribute',
      description: 'Submit a contribution for review. Reward coins are granted only after approval.',
      amount: REWARD_AMOUNTS.contribute,
      amountLabel: `${REWARD_AMOUNTS.contribute} ${a.symbol}`,
      selfClaimable: false,
    },
    {
      kind: 'referral_signup',
      title: 'Refer someone',
      description:
        'Share your invite link. Flat referral coins are credited after your invitee verifies their email. Any Growth Tools percentage comes from live Slyk settings only.',
      amount: REWARD_AMOUNTS.referral_signup,
      amountLabel: `${REWARD_AMOUNTS.referral_signup} ${a.symbol}`,
      selfClaimable: false,
    },
  ];
  if (isLauncher) {
    rows.push(
      {
        kind: 'launch_subproject',
        title: 'Launch a sub-project',
        description:
          'Queue a child project for live provision. Reward after the ops-host worker reports success.',
        amount: REWARD_AMOUNTS.launch_subproject,
        amountLabel: `${REWARD_AMOUNTS.launch_subproject} ${a.symbol}`,
        selfClaimable: false,
      },
      {
        kind: 'attract_user',
        title: 'Attract users to a sub-project',
        description: 'Earn when a verified user joins a sub-project you launched.',
        amount: REWARD_AMOUNTS.attract_user,
        amountLabel: `${REWARD_AMOUNTS.attract_user} ${a.symbol}`,
        selfClaimable: false,
      },
    );
  }
  return rows;
}

export function economyMeta({ projectSlug, isLauncher = true } = {}) {
  const asset = projectRewardAsset(projectSlug || (isLauncher ? 'optimism' : 'child'), { isLauncher });
  return {
    rewardAsset: asset.code,
    rewardSymbol: asset.symbol,
    hardCap: HARD_CAP,
    topN: TOP_N,
    // Draft only — not shown as a user promise.
    sharePoolPctDraft: SHARE_POOL_PCT_DRAFT,
    foundingPoolFrac: FOUNDING_POOL_FRAC,
    refundPegUsd: REFUND_PEG_USD,
    referralEarnPctFromSlykOnly: true,
    rewardCoinsRedeemable: false,
    revenueShare: 'Requires approval',
    slykRaise: 'Requires approval',
    slykRaiseFeeBps: 500,
    note: 'Reward coins are not redeemable for cash. Upside is tracked participation proportional to contribution — not a guaranteed return. Revenue-share payouts and SlykRaise require approval.',
    howToEarn: earnCatalog({ isLauncher, asset }),
  };
}

/**
 * Local catalog only — never create self-claimable Slyk automatic tasks for these.
 * Payments happen via idempotent master-wallet transfers after verified events.
 */
export function defaultTasks({ asset, isLauncher = true } = {}) {
  const a = asset || projectRewardAsset('optimism', { isLauncher: true });
  const tasks = [
    {
      code: 'complete_profile',
      title: 'Complete your profile',
      description: 'Add your name and confirm your account details.',
      amount: REWARD_AMOUNTS.complete_task,
      assetCode: a.code,
      selfClaimable: false,
    },
    {
      code: 'first_contribution',
      title: 'Make a first contribution',
      description: 'Share a source, correction, or community idea. Paid after approval.',
      amount: REWARD_AMOUNTS.contribute,
      assetCode: a.code,
      selfClaimable: false,
    },
    {
      code: 'invite_friend',
      title: 'Invite a friend',
      description: 'Share your referral link so someone new can join. Paid after invitee verification.',
      amount: REWARD_AMOUNTS.referral_signup,
      assetCode: a.code,
      selfClaimable: false,
    },
  ];
  if (isLauncher) {
    tasks.push(
      {
        code: 'launch_subproject',
        title: 'Launch a sub-project',
        description: 'Create a child project with its own rewards and upside. Paid after live provision.',
        amount: REWARD_AMOUNTS.launch_subproject,
        assetCode: a.code,
        selfClaimable: false,
      },
      {
        code: 'attract_subproject_user',
        title: 'Attract a user to a sub-project',
        description: 'Help a sub-project you launched gain a signed-up user.',
        amount: REWARD_AMOUNTS.attract_user,
        assetCode: a.code,
        selfClaimable: false,
      },
    );
  }
  return tasks;
}
