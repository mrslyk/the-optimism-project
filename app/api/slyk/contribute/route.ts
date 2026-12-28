import { field, readJson } from '@/lib/fsg/optimism-http';
import { optimismFsg, requireAdmin } from '@/lib/fsg-runtime';
import { MAIN_TENANT } from '@/lib/fsg/tenant.js';
import { REWARD_AMOUNTS } from '@/lib/incentives/economy.js';
import { ensureChildParticipant, isChildMember } from '@/lib/incentives/child-user.js';
import { loadChildSlykCreds, optimismIncentives } from '@/lib/incentives/runtime.js';
import { createSlykApiClient } from '@/lib/slyk-client.js';
import { readSession } from '@/lib/session';
import { createHash } from 'node:crypto';

const MAX_PENDING_PER_USER = 3;

function isChildProjectSlug(project: string | null | undefined) {
  const p = String(project || '')
    .trim()
    .toLowerCase();
  if (!p || p === 'optimism' || p === 'optimism-project' || p === MAIN_TENANT) return null;
  return p;
}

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

    const childProject = isChildProjectSlug(field(body.project, 80) || field(body.child, 80));
    const digest = createHash('sha256')
      .update(`${session.userId}|${childProject || 'launcher'}|${topic}|${message}`)
      .digest('hex')
      .slice(0, 32);
    const contributionId = childProject
      ? `contribute:${childProject}:${digest}`
      : `contribute:${digest}`;

    const fsg = await optimismFsg();

    if (childProject) {
      const project = await fsg.store.getItem(MAIN_TENANT, 'child_project', childProject);
      if (!project?.launcherUserId) {
        return Response.json({ error: 'Unknown child project', code: 'child_not_found' }, { status: 404 });
      }
      const creds = await loadChildSlykCreds(fsg, childProject);
      if (!creds?.apiKey) {
        return Response.json(
          { error: 'Child Slyk credentials not ready yet', code: 'child_slyk_credentials_missing' },
          { status: 503 },
        );
      }
      const childApi = createSlykApiClient({ apiKey: creds.apiKey });
      const member = await isChildMember({
        store: fsg.store,
        childProject,
        launcherUserId: session.userId,
        email: session.email,
        slykApi: childApi,
      });
      if (!member) {
        return Response.json(
          { error: 'Join this sub-project before contributing', code: 'child_membership_required' },
          { status: 403 },
        );
      }
      // Ensure a child-tenant user/wallet so approval can pay the child's coin.
      await ensureChildParticipant({
        store: fsg.store,
        childProject,
        slykApi: childApi,
        launcherUserId: session.userId,
        email: session.email || '',
        name: session.name,
      });
    }

    const existing = await fsg.store.getItem(MAIN_TENANT, 'contribution', contributionId);
    if (existing) {
      return Response.json({
        ok: true,
        contributionId,
        status: existing.status || 'pending_approval',
        project: childProject || null,
        reward: null,
        note: 'Contribution already submitted. Rewards are granted only after approval.',
      });
    }

    const all = await fsg.store.queryItems(MAIN_TENANT, 'contribution');
    const pendingCount = (all || []).filter(
      (c: { userId?: string; status?: string; childProject?: string | null }) =>
        c.userId === session.userId
        && (c.status === 'pending_approval' || !c.status)
        && (childProject ? c.childProject === childProject : !c.childProject),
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
        email: session.email || null,
        name: session.name || null,
        topic,
        message,
        status: 'pending_approval',
        amount: REWARD_AMOUNTS.contribute,
        childProject: childProject || null,
        createdAt: new Date().toISOString(),
      },
      { ifAbsent: true },
    );

    return Response.json({
      ok: true,
      contributionId,
      status: 'pending_approval',
      project: childProject || null,
      reward: null,
      note: childProject
        ? 'Submitted for review on this sub-project. Child reward coins are granted after approval; upside rolls up to the launcher.'
        : 'Submitted for review. Reward coins are granted only after approval.',
    });
  } catch (err) {
    const e = err as { status?: number; message?: string; code?: string };
    return Response.json({ error: e.message || String(err), code: e.code }, { status: e.status || 500 });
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

    const childProject = isChildProjectSlug(row.childProject);
    let grantUserId = row.userId;
    let grantWalletId = row.walletId;

    if (childProject) {
      const creds = await loadChildSlykCreds(fsg, childProject);
      if (!creds?.apiKey) {
        return Response.json(
          { error: 'Child Slyk credentials missing; cannot credit child coin', code: 'child_slyk_credentials_missing' },
          { status: 503 },
        );
      }
      const mapId = `${childProject}:${row.userId}`.replace(/[^A-Za-z0-9_.:@-]+/g, '_').slice(0, 128);
      let part = await fsg.store.getItem(childProject, 'child_participant', mapId);
      if ((!part?.userId || !part?.walletId) && row.email) {
        const childApi = createSlykApiClient({ apiKey: creds.apiKey });
        part = await ensureChildParticipant({
          store: fsg.store,
          childProject,
          slykApi: childApi,
          launcherUserId: row.userId,
          email: row.email,
          name: row.name,
        });
      }
      if (part?.userId && part?.walletId) {
        grantUserId = String(part.userId);
        grantWalletId = String(part.walletId);
      } else {
        return Response.json(
          { error: 'Child participant mapping missing; cannot credit child coin', code: 'child_participant_missing' },
          { status: 409 },
        );
      }
    }

    if (!grantWalletId) {
      return Response.json(
        { error: 'Contributor has no wallet; cannot credit reward coins' },
        { status: 409 },
      );
    }

    const incentives = await optimismIncentives(fsg, {
      tenant: childProject || MAIN_TENANT,
      projectSlug: childProject || undefined,
      isLauncher: !childProject,
    });
    const grant = await incentives.granter.grant({
      userId: grantUserId,
      walletId: grantWalletId,
      kind: 'contribute',
      claimId: contributionId,
      amount: row.amount || REWARD_AMOUNTS.contribute,
      description: `Approved contribution: ${row.topic || 'contribution'}`,
      childProject: childProject || null,
      meta: { topic: row.topic, approvedBy: 'admin', launcherUserId: row.userId },
      skipTransfer: false,
    });

    if (!grant.ok && !grant.alreadyClaimed && grant.claim?.status !== 'settled') {
      return Response.json(
        {
          ok: false,
          retryable: true,
          code: grant.code || 'contribute_reward_failed',
          error: grant.error || 'Contribution reward failed',
        },
        { status: 502 },
      );
    }

    await fsg.store.putItem(MAIN_TENANT, 'contribution', contributionId, {
      ...row,
      status: 'approved',
      approvedAt: new Date().toISOString(),
      txId: grant.transfer?.id || grant.claim?.txId || null,
      childUserId: childProject ? grantUserId : null,
      childWalletId: childProject ? grantWalletId : null,
    });

    return Response.json({
      ok: true,
      status: 'approved',
      project: childProject || null,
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
