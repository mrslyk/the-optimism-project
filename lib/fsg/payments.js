import { FsgConfigError } from './config.js';
import { ConditionFailed } from './store.js';
import { assertId, assertTenant, MAIN_TENANT } from './tenant.js';

export const KINDS = ['purchase', 'donation', 'deposit', 'pool'];
// pool + deposit money is held by the platform for the sub-tenant and funds withdrawals.
// purchase + donation: charged on FSG, then transferred (minus platform fee) to the project Express
// account when that account is ready. If not ready, checkout still works and funds stay on platform.
const PLATFORM_HELD = new Set(['pool', 'deposit']);

export async function createStripeClient(config) {
  if (!config.stripe.secretKey) throw new FsgConfigError('STRIPE_SECRET_KEY is not set');
  const { default: Stripe } = await import('stripe');
  return new Stripe(config.stripe.secretKey);
}

const CONNECT_PENDING_PATTERNS = [
  /signed up for Connect/i,
  /platform[- ]profile/i,
  /responsibilities of managing losses/i,
  /connect\b.*\b(pending|under review|approval)/i,
];

/**
 * True only for live Stripe's "Connect approval pending" rejection of accounts.create.
 * Every other Stripe error (auth, validation, rate limit, test-mode) is a real failure.
 */
export function isConnectPendingError(err, { secretKey = '' } = {}) {
  if (!err) return false;
  const live = /^(sk|rk)_live_/.test(secretKey);
  const type = err.type || err.raw?.type;
  const invalid = type === 'StripeInvalidRequestError' || type === 'invalid_request_error';
  const message = String(err.raw?.message || err.message || '');
  return live && invalid && CONNECT_PENDING_PATTERNS.some((re) => re.test(message));
}

export const PROJECT_WEBHOOK_EVENTS = Object.freeze([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'checkout.session.expired',
  'charge.refunded',
  'transfer.reversed',
]);
export const CONNECT_WEBHOOK_EVENTS = Object.freeze(['account.updated']);

function badRequest(message, code = 'bad_request') {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

function stringMeta(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v == null || v === '') continue;
    out[k] = String(v).slice(0, 500);
  }
  return out;
}

export function createPayments({ config, store, stripe }) {
  const project = config.project;
  const launcher = config.launcher || project;
  const getStripe = () => {
    if (!stripe) throw new FsgConfigError('STRIPE_SECRET_KEY is not set');
    return stripe;
  };

  async function ownerRecord(tenant, participantId) {
    return participantId
      ? store.getItem(tenant, 'PARTICIPANT', participantId)
      : store.getItem(tenant, 'TENANT', 'profile');
  }

  async function projectProfile() {
    const stored = await store.getItem(MAIN_TENANT, 'PROJECT', 'profile');
    if (stored?.stripeAccountId) return stored;
    if (config.stripe.projectAccountId) {
      return {
        stripeAccountId: config.stripe.projectAccountId,
        payoutsEnabled: config.stripe.chargeMode === 'standalone' ? true : Boolean(stored?.payoutsEnabled),
        provider: config.stripe.provider,
        source: 'env',
      };
    }
    return stored;
  }

  function checkoutMetadata({ tenant, kind, participantId, metadata, projectAccountId, platformFeeCents, transferCents }) {
    return stringMeta({
      ...metadata,
      fsg_project: project,
      fsg_tenant: tenant,
      fsg_subproject: tenant,
      fsg_launcher: launcher,
      fsg_kind: kind,
      fsg_participant: participantId,
      fsg_project_account: projectAccountId,
      fsg_platform_account: config.stripe.platformAccountId,
      fsg_charge_mode: config.stripe.chargeMode,
      fsg_platform_fee_bps: config.stripe.platformFeeBps,
      fsg_platform_fee_cents: platformFeeCents,
      fsg_transfer_cents: transferCents,
    });
  }

  async function findPersonAccount(personKey) {
    if (!personKey) return null;
    const hits = await store.queryIndex(`PERSON#${personKey}`, { limit: 5 });
    return hits.find((h) => h.stripeAccountId) || null;
  }

  /**
   * Recover a marketplace transfer created for a checkout session even when the
   * local row never got transferId (Lambda crash between Stripe create and DDB write).
   * transfer_group is set to the session id on create.
   */
  async function findMarketplaceTransfer(sessionId) {
    if (!sessionId) return null;
    const listed = await getStripe().transfers.list({
      transfer_group: sessionId,
      limit: 20,
    });
    const hits = (listed.data || []).filter((t) => {
      if (!t) return false;
      if (t.transfer_group === sessionId) return true;
      return t.metadata?.fsg_session === sessionId && t.metadata?.fsg_project === project;
    });
    if (!hits.length) return null;
    // Prefer a transfer that still has reversible balance.
    const open = hits.find((t) => !t.reversed && Number(t.amount_reversed || 0) < Number(t.amount || 0));
    return open || hits[0];
  }

  async function resolvePaymentTransferId(payment) {
    if (payment?.transferId) return payment.transferId;
    const found = await findMarketplaceTransfer(payment?.id);
    return found?.id || null;
  }

  /**
   * Reverse the marketplace transfer for a payment, recovering transferId from
   * Stripe by transfer_group when the local row never stored it.
   */
  async function reversePaymentTransfer(payment, {
    tenant = MAIN_TENANT,
    amountCents,
    reason = 'refund',
    idempotencySuffix = 'full',
  } = {}) {
    const sessionId = payment?.id;
    if (!sessionId) return { skipped: true, reason: 'no_session' };
    const transferId = await resolvePaymentTransferId(payment);
    if (!transferId) return { skipped: true, reason: 'no_transfer' };

    // Persist recovered id so later passes don't re-list forever.
    if (!payment.transferId) {
      try {
        await store.updateItem(tenant, 'PAYMENT', sessionId, { transferId });
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
      }
    }

    try {
      const reversal = await getStripe().transfers.createReversal(transferId, {
        ...(amountCents ? { amount: amountCents } : {}),
        metadata: stringMeta({
          fsg_project: project,
          fsg_tenant: tenant,
          fsg_session: sessionId,
          fsg_reversal_reason: reason,
        }),
      }, {
        idempotencyKey: `fsg-rev-${project}-${sessionId}-${idempotencySuffix}`,
      });
      try {
        await store.updateItem(tenant, 'PAYMENT', sessionId, {
          transferId,
          transferReversalId: reversal.id,
          transferReversed: true,
          transferReversalAt: new Date().toISOString(),
          settling: false,
        });
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
      }
      return { id: reversal.id, transferId, recovered: !payment.transferId };
    } catch (e) {
      return {
        error: e.message || String(e),
        transferId,
        recovered: !payment.transferId,
      };
    }
  }

  /**
   * After a marketplace charge succeeds, transfer (amount − platform fee) to the project Express
   * account when it can receive payouts. If not ready, leave funds on the platform — do not fail.
   */
  async function transferProjectShare({
    tenant,
    sessionId,
    amountCents,
    currency = 'usd',
    projectAccountId,
    platformFeeCents = 0,
    paymentIntent = null,
    kind,
  }) {
    if (!projectAccountId || PLATFORM_HELD.has(kind) || config.stripe.chargeMode !== 'marketplace') {
      return { transferred: false, reason: 'not_applicable', routedTo: PLATFORM_HELD.has(kind) ? 'platform' : (config.stripe.chargeMode === 'standalone' ? 'standalone' : 'platform') };
    }

    const profile = await projectProfile();
    const acctReady = Boolean(
      projectAccountId
      && profile?.payoutsEnabled
      && (!profile.stripeAccountId || profile.stripeAccountId === projectAccountId),
    );
    if (!acctReady) {
      return { transferred: false, reason: 'account_not_ready', routedTo: 'platform', transferPending: true };
    }

    const transferCents = Math.max(0, amountCents - platformFeeCents);
    if (transferCents <= 0) {
      return { transferred: false, reason: 'nothing_to_transfer', routedTo: 'platform', transferCents: 0 };
    }

    const transfer = await getStripe().transfers.create({
      amount: transferCents,
      currency,
      destination: projectAccountId,
      transfer_group: sessionId,
      metadata: stringMeta({
        fsg_project: project,
        fsg_tenant: tenant,
        fsg_launcher: launcher,
        fsg_session: sessionId,
        fsg_kind: kind,
        fsg_project_account: projectAccountId,
        fsg_payment_intent: paymentIntent,
        fsg_platform_fee_cents: platformFeeCents,
      }),
    }, {
      idempotencyKey: `fsg-mkt-${project}-${sessionId}`,
    });

    return {
      transferred: true,
      transferId: transfer.id,
      transferCents,
      routedTo: 'project',
      projectAccountId,
    };
  }

  return {
    async getProjectAccount() {
      return projectProfile();
    },

    /**
     * Provision (or return) the Stripe Express account for this FSG project under SlykPay.
     * Does not send Slyk invites or notification emails. Pass email only when KYC requires it.
     * Set dryRun:true to plan without calling Stripe (default when FSG_STRIPE_DRY_RUN != 0).
     */
    async ensureProjectAccount({
      email,
      country = 'US',
      businessName,
      dryRun = config.dryRun,
      existingStripeAccountId = '',
    } = {}) {
      if (config.stripe.chargeMode === 'standalone') {
        const id = config.stripe.projectAccountId;
        if (!id) throw new FsgConfigError('FSG_STRIPE_PROJECT_ACCOUNT is required for standalone Stripe providers');
        const attrs = {
          stripeAccountId: id,
          payoutsEnabled: true,
          provider: config.stripe.provider,
          chargeMode: 'standalone',
          gsi1pk: `ACCT#${id}`,
          gsi1sk: 'PROJECT#profile',
        };
        return store.putItem(MAIN_TENANT, 'PROJECT', 'profile', attrs);
      }

      const existing = await store.getItem(MAIN_TENANT, 'PROJECT', 'profile');
      if (existing?.stripeAccountId) return existing;

      const reuseId = existingStripeAccountId || config.stripe.projectAccountId;
      if (reuseId) {
        return store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
          stripeAccountId: reuseId,
          payoutsEnabled: Boolean(existing?.payoutsEnabled),
          provider: 'slykpay',
          chargeMode: 'marketplace',
          gsi1pk: `ACCT#${reuseId}`,
          gsi1sk: 'PROJECT#profile',
        });
      }

      const plan = {
        type: 'express',
        country,
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
        business_profile: businessName ? { name: businessName } : undefined,
        metadata: stringMeta({
          fsg_project: project,
          fsg_launcher: launcher,
          fsg_role: 'project',
          fsg_platform_account: config.stripe.platformAccountId,
        }),
        // Omit email unless the caller supplies it — avoids Stripe/Slyk invite mail during setup.
        ...(email ? { email } : {}),
      };

      if (dryRun) {
        return {
          dryRun: true,
          planned: plan,
          note: 'Accounts v2 is not enabled on live SlykPay; Connect platform setup is required before live provisioning.',
          connectSetupUrl: `https://dashboard.stripe.com/${config.stripe.platformAccountId}/settings/connect/platform-setup`,
        };
      }

      const account = await getStripe().accounts.create(plan);
      return store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
        email: email || null,
        stripeAccountId: account.id,
        payoutsEnabled: Boolean(account.payouts_enabled),
        detailsSubmitted: Boolean(account.details_submitted),
        provider: 'slykpay',
        chargeMode: 'marketplace',
        gsi1pk: `ACCT#${account.id}`,
        gsi1sk: 'PROJECT#profile',
      });
    },

    async createCheckout({
      tenant = MAIN_TENANT,
      kind,
      amountCents,
      currency = 'usd',
      name,
      description,
      customerEmail,
      participantId,
      successUrl,
      cancelUrl,
      metadata = {},
    }) {
      assertTenant(tenant);
      if (!KINDS.includes(kind)) throw badRequest(`kind must be one of ${KINDS.join(', ')}`);
      if (!Number.isInteger(amountCents) || amountCents < 50) throw badRequest('amountCents must be an integer >= 50');
      if (amountCents > config.stripe.maxCheckoutCents) throw badRequest('amount exceeds FSG_MAX_CHECKOUT_CENTS');
      if (!name) throw badRequest('name is required');
      if (!successUrl || !cancelUrl) throw badRequest('successUrl and cancelUrl are required');
      if (participantId) assertId(participantId, 'participant id');

      const projectAcct = await projectProfile();
      const projectAccountId = projectAcct?.stripeAccountId || config.stripe.projectAccountId || null;
      const marketplace = config.stripe.chargeMode === 'marketplace' && !PLATFORM_HELD.has(kind);
      // Platform fee applies only when we intend to transfer a share to the project Express account.
      const platformFeeCents = marketplace
        ? Math.floor((amountCents * (config.stripe.platformFeeBps || 0)) / 10_000)
        : 0;
      const transferCents = marketplace ? Math.max(0, amountCents - platformFeeCents) : 0;
      // Checkout always charges the platform (marketplace) or the standalone account key — never destination charges.
      // If the project Express account is not ready yet, live checkout is preserved; transfer happens later.

      const meta = checkoutMetadata({
        tenant,
        kind,
        participantId,
        metadata,
        projectAccountId,
        platformFeeCents,
        transferCents,
      });

      const session = await getStripe().checkout.sessions.create({
        mode: 'payment',
        submit_type: kind === 'donation' ? 'donate' : 'pay',
        line_items: [{
          quantity: 1,
          price_data: {
            currency,
            unit_amount: amountCents,
            product_data: { name, ...(description ? { description } : {}) },
          },
        }],
        success_url: successUrl,
        cancel_url: cancelUrl,
        customer_email: customerEmail || undefined,
        metadata: meta,
        payment_intent_data: { metadata: meta },
      });

      let routedTo = 'platform';
      if (PLATFORM_HELD.has(kind)) routedTo = 'platform';
      else if (config.stripe.chargeMode === 'standalone') routedTo = 'standalone';
      else routedTo = 'platform'; // marketplace: funds land on platform until transfer

      await store.putItem(tenant, 'PAYMENT', session.id, {
        status: 'open',
        kind,
        amountCents,
        currency,
        participantId: participantId || null,
        launcher,
        projectAccountId,
        routedTo,
        // Marketplace project shares stay pending until Express is ready (even if none exists yet).
        transferPending: marketplace,
        platformFeeCents,
        transferCents,
        chargeMode: config.stripe.chargeMode,
        gsi1pk: `PAY#${session.id}`,
        gsi1sk: tenant,
      });

      return { id: session.id, url: session.url };
    },

    /**
     * Create or return a participant / sub-tenant Express account for payouts.
     * Never triggers Slyk setup or invite emails. Email is optional and only used for Stripe KYC.
     * Person reuse: pass personKey and/or existingStripeAccountId so one Express account can
     * receive across several projects. Join-only Slyk users do not need Stripe.
     */
    async ensureAccount({
      tenant = MAIN_TENANT,
      participantId = null,
      email,
      country = 'US',
      dryRun = config.dryRun,
      personKey = '',
      existingStripeAccountId = '',
    }) {
      assertTenant(tenant);
      if (participantId) assertId(participantId, 'participant id');
      const existing = await ownerRecord(tenant, participantId);
      if (existing?.stripeAccountId) return existing;

      const person = personKey || (email ? String(email).trim().toLowerCase() : '');
      if (existingStripeAccountId) {
        const attrs = {
          ...(existing || {}),
          email: email || existing?.email || null,
          stripeAccountId: existingStripeAccountId,
          payoutsEnabled: Boolean(existing?.payoutsEnabled),
          personKey: person || null,
          reused: true,
          gsi1pk: person ? `PERSON#${person}` : `ACCT#${existingStripeAccountId}`,
          gsi1sk: participantId ? `PARTICIPANT#${participantId}` : 'TENANT#profile',
        };
        return participantId
          ? store.putItem(tenant, 'PARTICIPANT', participantId, attrs)
          : store.putItem(tenant, 'TENANT', 'profile', attrs);
      }

      if (person) {
        const reused = await findPersonAccount(person);
        if (reused?.stripeAccountId) {
          const attrs = {
            ...(existing || {}),
            email: email || existing?.email || reused.email || null,
            stripeAccountId: reused.stripeAccountId,
            payoutsEnabled: Boolean(reused.payoutsEnabled),
            personKey: person,
            reused: true,
            gsi1pk: `PERSON#${person}`,
            gsi1sk: participantId ? `PARTICIPANT#${participantId}` : 'TENANT#profile',
          };
          return participantId
            ? store.putItem(tenant, 'PARTICIPANT', participantId, attrs)
            : store.putItem(tenant, 'TENANT', 'profile', attrs);
        }
      }

      const plan = {
        type: 'express',
        country,
        capabilities: { transfers: { requested: true } },
        metadata: stringMeta({
          fsg_project: project,
          fsg_tenant: tenant,
          fsg_subproject: tenant,
          fsg_launcher: launcher,
          fsg_participant: participantId,
          fsg_person: person,
          fsg_role: participantId ? 'participant' : 'tenant',
        }),
        ...(email ? { email } : {}),
      };

      if (dryRun) {
        return { dryRun: true, planned: plan, existing: existing || null };
      }

      const account = await getStripe().accounts.create(plan);

      const attrs = {
        ...(existing || {}),
        email: email || existing?.email || null,
        stripeAccountId: account.id,
        payoutsEnabled: Boolean(account.payouts_enabled),
        personKey: person || null,
        gsi1pk: person ? `PERSON#${person}` : `ACCT#${account.id}`,
        gsi1sk: participantId ? `PARTICIPANT#${participantId}` : 'TENANT#profile',
      };
      return participantId
        ? store.putItem(tenant, 'PARTICIPANT', participantId, attrs)
        : store.putItem(tenant, 'TENANT', 'profile', attrs);
    },

    async onboardingLink({ accountId, refreshUrl, returnUrl }) {
      assertId(accountId, 'account id');
      const link = await getStripe().accountLinks.create({
        account: accountId,
        refresh_url: refreshUrl,
        return_url: returnUrl,
        type: 'account_onboarding',
      });
      return link.url;
    },

    async dashboardLink(accountId) {
      assertId(accountId, 'account id');
      const link = await getStripe().accounts.createLoginLink(accountId);
      return link.url;
    },

    /**
     * Refund a marketplace charge safely: reverse any project transfer first, then refund the
     * platform PaymentIntent. FSG pays Stripe fees and remains liable for refunds/losses.
     */
    async refundPayment({
      tenant = MAIN_TENANT,
      sessionId,
      amountCents,
      reason = 'requested_by_customer',
      reverseTransfer = true,
    }) {
      assertTenant(tenant);
      if (!sessionId) throw badRequest('sessionId is required');
      const pay = await store.getItem(tenant, 'PAYMENT', sessionId);
      if (!pay) {
        const err = new Error('payment not found');
        err.status = 404;
        err.code = 'not_found';
        throw err;
      }

      let transferReversal = null;
      if (reverseTransfer) {
        // Recover transferId from Stripe transfer_group when a prior settle crash omitted it.
        transferReversal = await reversePaymentTransfer(pay, {
          tenant,
          amountCents,
          reason: 'refund',
          idempotencySuffix: amountCents || 'full',
        });
        if (transferReversal?.skipped) transferReversal = null;
      }

      const paymentIntent = pay.paymentIntent;
      if (!paymentIntent) throw badRequest('payment has no paymentIntent yet', 'not_paid');

      const refund = await getStripe().refunds.create({
        payment_intent: paymentIntent,
        ...(amountCents ? { amount: amountCents } : {}),
        reason,
        metadata: stringMeta({
          fsg_project: project,
          fsg_tenant: tenant,
          fsg_session: sessionId,
          fsg_launcher: launcher,
        }),
      }, {
        idempotencyKey: `fsg-refund-${project}-${sessionId}-${amountCents || 'full'}`,
      });

      await store.updateItem(tenant, 'PAYMENT', sessionId, {
        status: 'refunded',
        refundId: refund.id,
        refundedAt: new Date().toISOString(),
        transferReversalId: transferReversal?.id || null,
      });

      return {
        refundId: refund.id,
        status: refund.status,
        amountCents: refund.amount,
        transferReversal,
      };
    },

    verifyWebhook(rawBody, signature, { connect = false } = {}) {
      const preferred = connect
        ? (config.stripe.connectWebhookSecret || config.stripe.webhookSecret)
        : (config.stripe.webhookSecret || config.stripe.connectWebhookSecret);
      const fallback = connect
        ? config.stripe.webhookSecret
        : config.stripe.connectWebhookSecret;
      if (!preferred && !fallback) {
        throw new FsgConfigError(
          connect
            ? 'STRIPE_CONNECT_WEBHOOK_SECRET (or STRIPE_WEBHOOK_SECRET) is not set'
            : 'STRIPE_WEBHOOK_SECRET is not set',
        );
      }
      const stripe = getStripe();
      try {
        return stripe.webhooks.constructEvent(rawBody, signature, preferred);
      } catch (firstErr) {
        if (!fallback || fallback === preferred) throw firstErr;
        return stripe.webhooks.constructEvent(rawBody, signature, fallback);
      }
    },

    /**
     * Retrieve the project Express account from Stripe and persist payoutsEnabled.
     * Optionally create the Express account when missing (scheduled settle path).
     */
    async syncProjectAccountFromStripe({ createIfMissing = false } = {}) {
      let profile = await projectProfile();
      let accountId = profile?.stripeAccountId || config.stripe.projectAccountId || null;

      if (!accountId && createIfMissing && config.stripe.chargeMode === 'marketplace') {
        const ensured = await this.ensureProjectAccount({
          dryRun: false,
          businessName: 'The Optimism Project',
        });
        accountId = ensured?.stripeAccountId || null;
        profile = ensured;
      }
      if (!accountId) return { accountId: null, payoutsEnabled: false, skipped: 'no_project_account' };

      const acct = await getStripe().accounts.retrieve(accountId);
      const patch = {
        stripeAccountId: accountId,
        payoutsEnabled: Boolean(acct.payouts_enabled),
        detailsSubmitted: Boolean(acct.details_submitted),
        provider: profile?.provider || 'slykpay',
        chargeMode: profile?.chargeMode || config.stripe.chargeMode,
        gsi1pk: `ACCT#${accountId}`,
        gsi1sk: 'PROJECT#profile',
      };
      try {
        await store.updateItem(MAIN_TENANT, 'PROJECT', 'profile', patch);
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
        await store.putItem(MAIN_TENANT, 'PROJECT', 'profile', patch);
      }
      return {
        accountId,
        payoutsEnabled: Boolean(acct.payouts_enabled),
        detailsSubmitted: Boolean(acct.details_submitted),
      };
    },

    /**
     * Ensure project + Connect Stripe webhook endpoints for a deployed public URL.
     * Used by kit provision after hosting is ready. Never deletes shared Slyk webhooks.
     */
    async ensureProjectWebhooks({
      baseUrl,
      dryRun = config.provisionDryRun,
      knownSecrets = {},
      saveSecrets,
    } = {}) {
      if (!baseUrl) return { ok: false, code: 'webhook_url_unknown', error: 'deployment URL required' };
      const url = `${baseUrl.replace(/\/$/, '')}/fsg-stripe-webhook`;
      const wanted = [
        { key: 'STRIPE_WEBHOOK_SECRET', connect: false, events: PROJECT_WEBHOOK_EVENTS },
        { key: 'STRIPE_CONNECT_WEBHOOK_SECRET', connect: true, events: CONNECT_WEBHOOK_EVENTS },
      ];
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          url,
          planned: wanted.map((w) => ({ connect: w.connect, events: w.events })),
        };
      }

      const listed = await getStripe().webhookEndpoints.list({ limit: 100 });
      const existing = listed.data || [];
      const created = {};
      const present = [];
      for (const w of wanted) {
        const hit = existing.find(
          (e) => e.url === url && Boolean(e.connect) === w.connect && e.status !== 'disabled',
        );
        if (hit) {
          if (!knownSecrets[w.key]) {
            return {
              ok: false,
              code: 'webhook_secret_unknown',
              error: `endpoint ${hit.id} exists but its signing secret is not stored; roll it in the Stripe dashboard and store it as ${w.key}`,
            };
          }
          present.push(hit.id);
          continue;
        }
        const endpoint = await getStripe().webhookEndpoints.create({
          url,
          enabled_events: [...w.events],
          connect: w.connect,
          description: `fsg-kit ${project}${w.connect ? ' connect' : ''}`,
          metadata: stringMeta({ fsg_project: project, fsg_launcher: launcher }),
        });
        created[w.key] = endpoint.secret;
        if (saveSecrets) {
          const saved = await saveSecrets({ [w.key]: endpoint.secret });
          if (!saved?.ok) {
            return { ok: false, code: 'webhook_secret_not_saved', error: `could not store ${w.key}` };
          }
        }
      }
      return { ok: true, dryRun: false, url, present, created: Object.keys(created) };
    },

    /**
     * Create the Connect webhook (account.updated) if it was deferred at deploy time.
     * Saves STRIPE_CONNECT_WEBHOOK_SECRET into the runtime secret when created.
     * Safe no-op when Connect is still unapproved or the endpoint already exists.
     */
    async ensureConnectWebhook({
      cloudFrontDomain = process.env.FSG_CLOUDFRONT_DOMAIN || process.env.CLOUDFRONT_DOMAIN || '',
      saveSecret,
    } = {}) {
      const host = String(cloudFrontDomain || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
      if (!host) return { skipped: true, reason: 'no_cloudfront_domain' };
      if (process.env.STRIPE_CONNECT_WEBHOOK_SECRET) {
        return { skipped: true, reason: 'secret_already_present' };
      }

      const url = `https://${host}/api/stripe-connect-webhook`;
      const stripeClient = getStripe();
      const listed = await stripeClient.webhookEndpoints.list({ limit: 100 });
      const existing = (listed.data || []).find((w) => w.url === url);
      if (existing) {
        return { existed: true, id: existing.id, url, note: 'signing secret only returned on create' };
      }

      try {
        const created = await stripeClient.webhookEndpoints.create({
          url,
          enabled_events: ['account.updated'],
          connect: true,
          description: 'optimism-project connect webhook (additive)',
        });
        if (created.secret) {
          const saver = saveSecret || (async (secret) => {
            const { mergeRuntimeSecretKeys } = await import('../runtime-secret-write.js');
            await mergeRuntimeSecretKeys({ STRIPE_CONNECT_WEBHOOK_SECRET: secret });
          });
          await saver(created.secret);
        }
        return {
          created: true,
          id: created.id,
          url,
          secretSaved: Boolean(created.secret),
        };
      } catch (err) {
        const msg = String(err?.message || err || '');
        if (/connect/i.test(msg) && /not (yet )?approved|not enabled|must be enabled|does not have access|signed up for connect/i.test(msg)) {
          return { deferred: true, reason: 'connect_not_approved', url };
        }
        throw err;
      }
    },

    /**
     * Settle paid marketplace payments still held on the platform once the
     * project Express account is payouts-ready. Syncs readiness from Stripe first
     * so a missed/deferred Connect webhook does not block settlement.
     */
    async settlePendingTransfers(projectAccountId) {
      let destination = projectAccountId || null;
      let payoutsEnabled = false;
      if (destination) {
        const profile = await projectProfile();
        payoutsEnabled = Boolean(profile?.payoutsEnabled);
        if (!payoutsEnabled) {
          const sync = await this.syncProjectAccountFromStripe({ createIfMissing: false });
          destination = sync.accountId || destination;
          payoutsEnabled = Boolean(sync.payoutsEnabled);
        }
      } else {
        const sync = await this.syncProjectAccountFromStripe({ createIfMissing: false });
        destination = sync.accountId;
        payoutsEnabled = Boolean(sync.payoutsEnabled);
        if (!destination) return { settled: [], skipped: 'no_project_account' };
      }
      if (!destination) return { settled: [], skipped: 'no_project_account' };
      if (!payoutsEnabled) {
        return { settled: [], skipped: 'account_not_ready', accountId: destination };
      }
      const settled = await settlePendingProjectTransfers(destination);
      return { settled, accountId: destination };
    },

    /**
     * Scheduled path: ensure Connect webhook, sync/create Express account from Stripe,
     * then settle pending transfers — no redeploy required.
     */
    async runPeriodicSettlement() {
      const connect = await this.ensureConnectWebhook();
      const sync = await this.syncProjectAccountFromStripe({ createIfMissing: true });
      // Recover/reverse transfers whose transferId never landed in DDB (settle crash).
      const reconciled = await reconcileInterruptedTransfers();
      let settled = [];
      if (sync.accountId && sync.payoutsEnabled) {
        settled = await settlePendingProjectTransfers(sync.accountId);
      }
      return {
        connect,
        sync,
        reconciled,
        settled,
        accountId: sync.accountId || null,
        skipped: sync.payoutsEnabled ? undefined : (sync.skipped || 'account_not_ready'),
      };
    },

    /** Test/admin hook: recover orphaned Stripe transfers and reverse refunded/disputed ones. */
    async reconcileInterruptedTransfers() {
      return reconcileInterruptedTransfers();
    },

    // Projects share the SlykPay platform webhook until each has its own endpoint; ignore other projects.
    // Never delete or recreate shared Slyk webhook endpoints from this kit.
    async handleEvent(event) {
      if (await store.getItem(MAIN_TENANT, 'EVENT', event.id)) return { duplicate: true };
      const result = await applyEvent(event);
      try {
        await store.putItem(MAIN_TENANT, 'EVENT', event.id, { eventType: event.type, result: result.action }, { ifAbsent: true });
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
      }
      // Opportunistic settle after money-movement events so pending transfers
      // clear after Connect approval even when account.updated was missed.
      if (
        result?.action === 'payment_recorded'
        || result?.action === 'project_account_updated'
      ) {
        try {
          const profile = await projectProfile();
          if (profile?.stripeAccountId && profile?.payoutsEnabled) {
            const extra = await settlePendingProjectTransfers(profile.stripeAccountId);
            if (extra.length) result.settledExtra = extra;
          }
        } catch {
          // Settlement retries on the next periodic tick / webhook.
        }
      }
      return result;
    },
  };

  /**
   * Recover orphaned Stripe transfers (settle crash before transferId write) and
   * reverse any still on Express for refunded/disputed payments.
   */
  async function reconcileInterruptedTransfers() {
    const payments = await store.queryItems(MAIN_TENANT, 'PAYMENT');
    const out = [];
    for (const payment of payments) {
      if (PLATFORM_HELD.has(payment.kind)) continue;
      const needsReverse =
        payment.settlementBlocked === true
        || payment.status === 'refunded'
        || payment.status === 'partially_refunded'
        || payment.status === 'disputed';
      if (needsReverse) {
        if (payment.transferReversed && payment.transferId) continue;
        const rev = await reversePaymentTransfer(payment, {
          tenant: payment.tenant || MAIN_TENANT,
          reason: payment.status === 'disputed' ? 'dispute_reconcile' : 'refund_reconcile',
          idempotencySuffix: 'reconcile',
        });
        if (!rev.skipped) out.push({ action: 'reversed', sessionId: payment.id, ...rev });
        continue;
      }

      // Paid row stuck settling / missing transferId after a crash — adopt Stripe transfer.
      if (payment.status === 'paid' && !payment.transferId && (payment.settling || payment.transferPending)) {
        const found = await findMarketplaceTransfer(payment.id);
        if (!found) continue;
        const reversible = !found.reversed && Number(found.amount_reversed || 0) < Number(found.amount || 0);
        if (!reversible) {
          try {
            await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
              transferId: found.id,
              transferReversed: true,
              settling: false,
            });
          } catch (e) {
            if (!(e instanceof ConditionFailed)) throw e;
          }
          out.push({ action: 'adopted_reversed', sessionId: payment.id, transferId: found.id });
          continue;
        }
        try {
          await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
            settling: false,
            transferPending: false,
            transferId: found.id,
            transferCents: found.amount,
            projectAccountId: payment.projectAccountId || found.destination || null,
            routedTo: 'project',
          }, {
            expectStatus: 'paid',
            expectNotTrue: ['settlementBlocked'],
          });
          out.push({ action: 'adopted', sessionId: payment.id, transferId: found.id });
        } catch (e) {
          if (!(e instanceof ConditionFailed)) throw e;
          // Became refunded/disputed while adopting — reverse the recovered transfer.
          const rev = await reversePaymentTransfer(
            { ...payment, transferId: found.id },
            { reason: 'reconcile_race', idempotencySuffix: 'reconcile-race' },
          );
          out.push({ action: 'adopted_then_reversed', sessionId: payment.id, ...rev });
        }
      }
    }
    return out;
  }

  /**
   * Claim → transfer → commit with conditional writes so a concurrent refund/dispute
   * either blocks the claim or forces a transfer reversal after a lost commit race.
   */
  async function settleOnePayment(payment, destination) {
    const tenant = payment.tenant || MAIN_TENANT;

    // Adopt an orphaned Stripe transfer from a prior crash before creating another.
    if (!payment.transferId) {
      const existing = await findMarketplaceTransfer(payment.id);
      if (existing) {
        const reversible = !existing.reversed && Number(existing.amount_reversed || 0) < Number(existing.amount || 0);
        if (reversible) {
          try {
            await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
              settling: false,
              transferPending: false,
              transferId: existing.id,
              transferCents: existing.amount,
              projectAccountId: destination,
              routedTo: 'project',
            }, {
              expectStatus: 'paid',
              expectAbsent: ['transferId'],
              expectNotTrue: ['settlementBlocked'],
            });
            return { settled: true, sessionId: payment.id, transferId: existing.id, recovered: true };
          } catch (e) {
            if (!(e instanceof ConditionFailed)) throw e;
            const rev = await reversePaymentTransfer(
              { ...payment, transferId: existing.id },
              { reason: 'settle_recover_race', idempotencySuffix: 'recover-race' },
            );
            return { reversed: true, sessionId: payment.id, transferId: existing.id, ...rev };
          }
        }
      }
    }

    try {
      await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
        settling: true,
        settlingAt: new Date().toISOString(),
      }, {
        expectStatus: 'paid',
        expectAbsent: ['transferId'],
        expectNotTrue: ['settlementBlocked'],
      });
    } catch (e) {
      if (e instanceof ConditionFailed) return { skipped: 'race_or_blocked', sessionId: payment.id };
      throw e;
    }

    const amountCents = Number(payment.amountCents || 0);
    const platformFeeCents = Number(payment.platformFeeCents || 0);
    if (amountCents - platformFeeCents <= 0) {
      try {
        await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
          settling: false,
          transferPending: false,
          projectAccountId: destination,
          routedTo: 'platform',
          transferCents: 0,
        }, { expectStatus: 'paid', expectNotTrue: ['settlementBlocked'] });
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
      }
      return { skipped: 'nothing_to_transfer', sessionId: payment.id };
    }

    let transferResult;
    try {
      transferResult = await transferProjectShare({
        tenant,
        sessionId: payment.id,
        amountCents,
        currency: payment.currency || 'usd',
        projectAccountId: destination,
        platformFeeCents,
        paymentIntent: payment.paymentIntent || null,
        kind: payment.kind || 'donation',
      });
    } catch (err) {
      try {
        await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, { settling: false }, {
          expectStatus: 'paid',
        });
      } catch {
        // ignore — payment may already be refunded/disputed
      }
      throw err;
    }

    if (!transferResult.transferred) {
      try {
        await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
          settling: false,
          ...(transferResult.reason === 'nothing_to_transfer'
            ? {
                transferPending: false,
                projectAccountId: destination,
                routedTo: 'platform',
                transferCents: 0,
              }
            : {}),
        }, { expectStatus: 'paid' });
      } catch (e) {
        if (!(e instanceof ConditionFailed)) throw e;
      }
      return { skipped: transferResult.reason || 'not_transferred', sessionId: payment.id };
    }

    try {
      await store.updateItem(MAIN_TENANT, 'PAYMENT', payment.id, {
        settling: false,
        transferPending: false,
        transferId: transferResult.transferId,
        transferCents: transferResult.transferCents,
        projectAccountId: destination,
        routedTo: 'project',
      }, {
        expectStatus: 'paid',
        expectNotTrue: ['settlementBlocked'],
      });
      return { settled: true, sessionId: payment.id, transferId: transferResult.transferId };
    } catch (e) {
      if (!(e instanceof ConditionFailed)) throw e;
      // Refund/dispute won the race — reverse the transfer we just created.
      const rev = await reversePaymentTransfer(
        { ...payment, transferId: transferResult.transferId },
        { reason: 'refund_or_dispute_race', idempotencySuffix: 'race' },
      );
      return {
        reversed: true,
        sessionId: payment.id,
        transferId: transferResult.transferId,
        reason: 'refund_or_dispute_race',
        ...rev,
      };
    }
  }

  /**
   * When the project Express account becomes payouts-ready, transfer any paid
   * marketplace payments still sitting on the platform (transferPending or
   * never assigned a project account at checkout time). Idempotent via
   * Stripe transfer idempotency keys keyed by session id.
   * Must be defined before the returned methods that close over it.
   */
  async function settlePendingProjectTransfers(projectAccountId) {
    const payments = await store.queryItems(MAIN_TENANT, 'PAYMENT');
    const settled = [];
    for (const payment of payments) {
      if (payment.status !== 'paid') continue;
      if (payment.transferId) continue;
      if (payment.settlementBlocked) continue;
      if (payment.disputeId) continue;
      if (Number(payment.refundedCents || 0) > 0) continue;
      if (PLATFORM_HELD.has(payment.kind)) continue;
      if (config.stripe.chargeMode !== 'marketplace') continue;
      const pending =
        payment.transferPending === true
        || payment.routedTo === 'platform'
        || !payment.projectAccountId
        || payment.settling === true;
      if (!pending) continue;

      const destination = projectAccountId || payment.projectAccountId;
      if (!destination) continue;

      const outcome = await settleOnePayment(payment, destination);
      if (outcome.settled) {
        settled.push({ sessionId: outcome.sessionId, transferId: outcome.transferId });
      }
    }
    return settled;
  }

  async function applyEvent(event) {
    const obj = event.data?.object || {};
    const m = obj.metadata || {};
    // account.updated may identify the project via Stripe account id when metadata is sparse.
    if (event.type !== 'account.updated' && m.fsg_project !== project) return { action: 'ignored' };
    if (event.type === 'account.updated' && m.fsg_project && m.fsg_project !== project) {
      return { action: 'ignored' };
    }
    const tenant = m.fsg_tenant || m.fsg_subproject || MAIN_TENANT;

    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        if (obj.payment_status !== 'paid') return { action: 'awaiting_payment' };
        const kind = m.fsg_kind || 'purchase';
        const amountCents = obj.amount_total;
        const projectAccountId = m.fsg_project_account || null;
        const platformFeeCents = Number(m.fsg_platform_fee_cents || 0);
        const paymentIntent = obj.payment_intent || null;

        const transferResult = await transferProjectShare({
          tenant,
          sessionId: obj.id,
          amountCents,
          currency: obj.currency || 'usd',
          projectAccountId,
          platformFeeCents,
          paymentIntent,
          kind,
        });

        const patch = {
          status: 'paid',
          paidAt: new Date((event.created || Date.now() / 1000) * 1000).toISOString(),
          amountCents,
          paymentIntent,
          customerEmail: obj.customer_details?.email || obj.customer_email || null,
          launcher: m.fsg_launcher || launcher,
          projectAccountId,
          platformFeeCents,
          transferCents: transferResult.transferCents ?? Number(m.fsg_transfer_cents || 0),
          transferId: transferResult.transferId || null,
          transferPending: Boolean(transferResult.transferPending),
          routedTo: transferResult.routedTo || 'platform',
        };
        try {
          await store.updateItem(tenant, 'PAYMENT', obj.id, patch);
        } catch (e) {
          if (!(e instanceof ConditionFailed)) throw e;
          await store.putItem(tenant, 'PAYMENT', obj.id, {
            ...patch,
            kind,
            currency: obj.currency,
            participantId: m.fsg_participant || null,
            gsi1pk: `PAY#${obj.id}`,
            gsi1sk: tenant,
          });
        }
        return {
          action: 'payment_recorded',
          tenant,
          sessionId: obj.id,
          transfer: transferResult,
        };
      }
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired': {
        try {
          await store.updateItem(tenant, 'PAYMENT', obj.id, { status: event.type.endsWith('expired') ? 'expired' : 'failed' });
        } catch (e) {
          if (!(e instanceof ConditionFailed)) throw e;
        }
        return { action: 'payment_closed', tenant, sessionId: obj.id };
      }
      case 'account.updated': {
        const role = m.fsg_role || (m.fsg_participant ? 'participant' : null);
        const patch = {
          payoutsEnabled: Boolean(obj.payouts_enabled),
          detailsSubmitted: Boolean(obj.details_submitted),
          stripeAccountId: obj.id,
        };
        const existingProject = await projectProfile();
        const isProjectAccount =
          role === 'project'
          || m.fsg_project === project
          || (existingProject?.stripeAccountId && existingProject.stripeAccountId === obj.id)
          || (!m.fsg_participant && !m.fsg_tenant && !role && existingProject?.stripeAccountId === obj.id);
        if (isProjectAccount) {
          try {
            await store.updateItem(MAIN_TENANT, 'PROJECT', 'profile', patch);
          } catch (e) {
            if (!(e instanceof ConditionFailed)) throw e;
            await store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
              ...patch,
              provider: 'slykpay',
              chargeMode: 'marketplace',
              gsi1pk: `ACCT#${obj.id}`,
              gsi1sk: 'PROJECT#profile',
            });
          }
          let settled = [];
          if (obj.payouts_enabled) {
            settled = await settlePendingProjectTransfers(obj.id);
          }
          return { action: 'project_account_updated', accountId: obj.id, settled };
        }
        if (!m.fsg_project && !m.fsg_participant && !m.fsg_tenant && !existingProject?.stripeAccountId) {
          // First project Express bind via Connect webhook with sparse metadata.
          try {
            await store.updateItem(MAIN_TENANT, 'PROJECT', 'profile', patch);
          } catch (e) {
            if (!(e instanceof ConditionFailed)) throw e;
            await store.putItem(MAIN_TENANT, 'PROJECT', 'profile', {
              ...patch,
              provider: 'slykpay',
              chargeMode: 'marketplace',
              gsi1pk: `ACCT#${obj.id}`,
              gsi1sk: 'PROJECT#profile',
            });
          }
          let settled = [];
          if (obj.payouts_enabled) {
            settled = await settlePendingProjectTransfers(obj.id);
          }
          return { action: 'project_account_updated', accountId: obj.id, settled };
        }
        const participantId = m.fsg_participant || null;
        if (participantId) await store.updateItem(tenant, 'PARTICIPANT', participantId, patch);
        else await store.updateItem(tenant, 'TENANT', 'profile', patch);
        return { action: 'account_updated', tenant, accountId: obj.id };
      }
      case 'charge.refunded':
      case 'charge.dispute.created': {
        const paymentIntent = typeof obj.payment_intent === 'string'
          ? obj.payment_intent
          : obj.payment_intent?.id || null;
        let sessionId = m.fsg_session || null;
        let pay = sessionId ? await store.getItem(tenant, 'PAYMENT', sessionId) : null;
        if (!pay && paymentIntent) {
          const payments = await store.queryItems(tenant, 'PAYMENT');
          pay = payments.find((p) => p.paymentIntent === paymentIntent) || null;
          sessionId = pay?.id || sessionId;
        }
        if (!pay && tenant !== MAIN_TENANT) {
          const mainPayments = await store.queryItems(MAIN_TENANT, 'PAYMENT');
          pay = mainPayments.find((p) => p.paymentIntent === paymentIntent) || null;
          sessionId = pay?.id || sessionId;
        }
        if (!pay && !sessionId) {
          return {
            action: event.type === 'charge.dispute.created' ? 'dispute_unmatched' : 'refund_unmatched',
            chargeId: obj.id,
          };
        }
        const id = sessionId || pay.id;
        const payTenant = pay?.gsi1sk || tenant || MAIN_TENANT;
        const amountCents = Number(pay?.amountCents) || Number(obj.amount) || 0;
        const refundedCents = event.type === 'charge.dispute.created'
          ? amountCents
          : Number(obj.amount_refunded != null ? obj.amount_refunded : obj.amount) || amountCents;
        const full = refundedCents >= amountCents;
        const patch = event.type === 'charge.dispute.created'
          ? {
              status: 'disputed',
              refundedCents: amountCents,
              disputedAt: new Date().toISOString(),
              disputeId: obj.id,
              transferPending: false,
              settlementBlocked: true,
              settling: false,
            }
          : {
              status: full ? 'refunded' : 'partially_refunded',
              refundedCents,
              refundedAt: new Date().toISOString(),
              chargeId: obj.id,
              transferPending: false,
              settlementBlocked: true,
              settling: false,
            };

        // Block settlement first so a concurrent settle claim/commit loses the race.
        try {
          await store.updateItem(payTenant, 'PAYMENT', id, patch);
        } catch (e) {
          if (!(e instanceof ConditionFailed)) throw e;
        }

        // Reverse any marketplace transfer — recover by transfer_group if transferId was never stored.
        const fresh = await store.getItem(payTenant, 'PAYMENT', id) || pay || { id };
        let transferReversal = await reversePaymentTransfer(
          { ...fresh, id },
          {
            tenant: payTenant,
            reason: event.type === 'charge.dispute.created' ? 'dispute' : 'refund',
            idempotencySuffix: 'webhook',
          },
        );
        if (transferReversal?.skipped) transferReversal = null;

        return {
          action: event.type === 'charge.dispute.created' ? 'charge_disputed' : 'charge_refunded',
          tenant: payTenant,
          sessionId: id,
          refundedCents,
          transferReversal,
        };
      }
      case 'transfer.reversed': {
        if (m.fsg_withdrawal) {
          await store.updateItem(tenant, 'WITHDRAWAL', m.fsg_withdrawal, { status: 'reversed', gsi1pk: 'WD#reversed' });
          return { action: 'withdrawal_reversed', tenant, withdrawalId: m.fsg_withdrawal };
        }
        if (m.fsg_session) {
          try {
            await store.updateItem(tenant, 'PAYMENT', m.fsg_session, {
              transferReversed: true,
              transferReversalAt: new Date().toISOString(),
            });
          } catch (e) {
            if (!(e instanceof ConditionFailed)) throw e;
          }
          return { action: 'transfer_reversed', tenant, sessionId: m.fsg_session, transferId: obj.id };
        }
        return { action: 'ignored' };
      }
      default:
        return { action: 'unhandled' };
    }
  }
}
