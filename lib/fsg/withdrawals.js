import { randomUUID } from 'node:crypto';
import { FsgConfigError } from './config.js';
import { assertCashCurrency } from './features.js';
import { assertId, assertTenant } from './tenant.js';

function conflict(message, code) {
  const err = new Error(message);
  err.status = 409;
  err.code = code;
  return err;
}

// Withdrawals are paid from the platform balance by Stripe transfer to the participant's
// connected account. A sub-tenant can only pay out what was routed to the platform on its behalf.
export function createWithdrawals({ config, store, stripe, hooks = {} }) {
  const project = config.project;
  const getStripe = () => {
    if (!stripe) throw new FsgConfigError('STRIPE_SECRET_KEY is not set');
    return stripe;
  };

  async function poolBalance(tenant) {
    assertTenant(tenant);
    const [payments, withdrawals] = await Promise.all([
      store.queryItems(tenant, 'PAYMENT'),
      store.queryItems(tenant, 'WITHDRAWAL'),
    ]);
    const funded = payments
      .filter((p) => p.status === 'paid' && p.routedTo === 'platform')
      .reduce((sum, p) => sum + (p.amountCents || 0), 0);
    const committed = withdrawals
      .filter((w) => w.status === 'approved' || w.status === 'paid')
      .reduce((sum, w) => sum + (w.amountCents || 0), 0);
    return funded - committed;
  }

  async function setStatus(tenant, id, status, patch, expectStatus) {
    return store.updateItem(tenant, 'WITHDRAWAL', id, { ...patch, status, gsi1pk: `WD#${status}` }, { expectStatus });
  }

  return {
    poolBalance,

    async request({ tenant, participantId, amountCents, currency = 'usd', note }) {
      assertTenant(tenant);
      assertId(participantId, 'participant id');
      if (!Number.isInteger(amountCents) || amountCents < 100) {
        const err = new Error('amountCents must be an integer >= 100');
        err.status = 400;
        throw err;
      }
      // Reward coins are never redeemable for cash — withdrawals are USD (or other cash) from the pool only.
      currency = assertCashCurrency(currency);
      const participant = await store.getItem(tenant, 'PARTICIPANT', participantId);
      if (!participant?.stripeAccountId) throw conflict('participant has not started payout onboarding', 'onboarding_required');
      if (!participant.payoutsEnabled) throw conflict('participant payouts are not enabled yet', 'payouts_not_enabled');

      const id = `wd_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const createdAt = new Date().toISOString();
      const item = await store.putItem(tenant, 'WITHDRAWAL', id, {
        status: 'requested',
        participantId,
        amountCents,
        currency,
        destination: participant.stripeAccountId,
        note: note || null,
        createdAt,
        gsi1pk: 'WD#requested',
        gsi1sk: `${createdAt}#${tenant}`,
      }, { ifAbsent: true });

      if (hooks.hold) {
        try {
          await hooks.hold(item);
        } catch (e) {
          await setStatus(tenant, id, 'rejected', { reason: `hold failed: ${e.message}` }, 'requested');
          throw e;
        }
      }
      return item;
    },

    async approve({ tenant, withdrawalId, approvedBy, allowOverdraft = false }) {
      assertTenant(tenant);
      assertId(withdrawalId, 'withdrawal id');
      const w = await store.getItem(tenant, 'WITHDRAWAL', withdrawalId);
      if (!w) {
        const err = new Error('withdrawal not found');
        err.status = 404;
        throw err;
      }
      if (w.status !== 'requested') throw conflict(`withdrawal is ${w.status}`, 'not_requested');
      if (!allowOverdraft) {
        const balance = await poolBalance(tenant);
        if (balance < w.amountCents) throw conflict(`pool balance ${balance} < ${w.amountCents}`, 'insufficient_pool');
      }

      await setStatus(tenant, withdrawalId, 'approved', { approvedBy: approvedBy || null, approvedAt: new Date().toISOString() }, 'requested');

      let transfer;
      try {
        transfer = await getStripe().transfers.create(
          {
            amount: w.amountCents,
            currency: w.currency,
            destination: w.destination,
            transfer_group: withdrawalId,
            metadata: {
              fsg_project: project,
              fsg_tenant: tenant,
              fsg_subproject: tenant,
              fsg_launcher: config.launcher || project,
              fsg_withdrawal: withdrawalId,
              fsg_participant: w.participantId,
            },
          },
          { idempotencyKey: `fsg-${project}-${withdrawalId}` },
        );
      } catch (e) {
        await setStatus(tenant, withdrawalId, 'failed', { error: String(e.message).slice(0, 500) }, 'approved');
        if (hooks.release) await hooks.release(w);
        throw e;
      }
      return setStatus(tenant, withdrawalId, 'paid', { transferId: transfer.id, paidAt: new Date().toISOString() }, 'approved');
    },

    async reject({ tenant, withdrawalId, rejectedBy, reason }) {
      assertTenant(tenant);
      assertId(withdrawalId, 'withdrawal id');
      const w = await setStatus(tenant, withdrawalId, 'rejected', { rejectedBy: rejectedBy || null, reason: reason || null }, 'requested');
      if (hooks.release) await hooks.release(w);
      return w;
    },

    async list({ status = 'requested', limit = 100 } = {}) {
      return store.queryIndex(`WD#${status}`, { limit });
    },
  };
}
