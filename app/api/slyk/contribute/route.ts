import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg, requireAdmin } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { optimismIncentives } from '@/lib/incentives/runtime.js';
import { readSession } from '@/lib/session';
import { createHash } from 'node:crypto';

const MAX_PENDING_PER_USER = 3;

/** Signed-in contribution — stored for review; no coins until approved. */
export async function POST(req: Request) {
  const session = readSession(req);
  if (!session) {
    return Response.json({ error: 'Sign in to continue' }, { status: 401 });
  }

  try {
    const body = await readJson(req);
    const topic = field(body.topic, 120) || 'contribution';
    const message = field(body.message, 5000);
    if (!message || message.length < 20) {
      return Response.json({ error: 'Contribution message required (at least 20 characters)' }, { status: 400 });
    }

    const digest = createHash('sha256')
      .update(`${session.userId}|${topic}|${message}`)
      .digest('hex')
      .slice(0, 32);
    const contributionId = `contribute:${digest}`;

    const fsg = await optimismFsg();
    const existing = await fsg.store.getItem(MAIN_TENANT, 'contribution', contributionId);
    if (existing) {
      return Response.json({
        ok: true,
        contributionId,
        status: existing.status || 'pending_approval',
        reward: null,
        note: 'Contribution already submitted. Rewards are granted only after approval.',
      });
    }

    const all = await fsg.store.queryItems(MAIN_TENANT, 'contribution');
    const pendingCount = (all || []).filter(
      (c: { userId?: string; status?: string }) =>
        c.userId === session.userId && (c.status === 'pending_approval' || !c.status),
    ).length;
    if (pendingCount >= MAX_PENDING_PER_USER) {
      return Response.json(
        {
          error: `You already have ${MAX_PENDING_PER_USER} contributions awaiting review.`,
          code: 'contribution_limit',
        },
        { status: 429 },
      );
    }

    await fsg.store.putItem(
      MAIN_TENANT,
      'contribution',
      contributionId,
      {
        userId: session.userId,
        walletId: session.primaryWalletId || null,
        topic,
        message,
        status: 'pending_approval',
        amount: REWARD_AMOUNTS.contribute,
        createdAt: new Date().toISOString(),
      },
      { ifAbsent: true },
    );

    return Response.json({
      ok: true,
      contributionId,
      status: 'pending_approval',
      reward: null,
      note: 'Submitted for review. Reward coins are granted only after approval.',
    });
  } catch (err) {
    const e = err as { status?: number; message?: string; code?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}

/** Admin: approve a contribution and grant the reward (idempotent). */
export async function PATCH(req: Request) {
  try {
    const fsg = await requireAdmin(req);
    const body = await readJson(req);
    const contributionId = String(body.contributionId || '').trim();
    if (!contributionId) {
      return Response.json({ error: 'contributionId required' }, { status: 400 });
    }
    const row = await fsg.store.getItem(MAIN_TENANT, 'contribution', contributionId);
    if (!row) {
      return Response.json({ error: 'Contribution not found' }, { status: 404 });
    }
    if (row.status === 'approved') {
      return Response.json({ ok: true, status: 'approved', alreadyApproved: true });
    }
    if (row.status === 'rejected') {
      return Response.json({ error: 'Contribution was rejected' }, { status: 409 });
    }

    const incentives = await optimismIncentives(fsg, { tenant: MAIN_TENANT, isLauncher: true });
    if (!row.walletId) {
      return Response.json(
        { error: 'Contributor has no wallet; cannot credit reward coins' },
        { status: 409 },
      );
    }
    const grant = await incentives.granter.grant({
      userId: row.userId,
      walletId: row.walletId,
      kind: 'contribute',
      claimId: contributionId,
      amount: row.amount || REWARD_AMOUNTS.contribute,
      description: `Approved contribution: ${row.topic || 'contribution'}`,
      meta: { topic: row.topic, approvedBy: 'admin' },
      skipTransfer: false,
    });

    await fsg.store.putItem(MAIN_TENANT, 'contribution', contributionId, {
      ...row,
      status: 'approved',
      approvedAt: new Date().toISOString(),
      txId: grant.transfer?.id || grant.claim?.txId || null,
    });

    return Response.json({
      ok: true,
      status: 'approved',
      reward: {
        amount: grant.claim?.amount,
        alreadyClaimed: Boolean(grant.alreadyClaimed),
      },
      upside: grant.upside,
    });
  } catch (err) {
    const e = err as { status?: number; message?: string };
    return Response.json({ error: e.message || String(err) }, { status: e.status || 500 });
  }
}
