import { assertFeatureEnabled } from './features.js';
import { MAIN_TENANT } from './tenant.js';

function json(status, body, headers = {}) {
  return {
    statusCode: status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function unauthorized(message = 'unauthorized', code = 'unauthorized') {
  return json(401, { error: message, code });
}

function readBearer(headers = {}) {
  const raw = headers.authorization || headers.Authorization || '';
  const m = String(raw).match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function readJson(event) {
  if (event?.body == null || event.body === '') return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (typeof raw === 'object') return raw;
  return JSON.parse(String(raw));
}

/**
 * Standard FSG HTTP handlers for AWS Lambda (API Gateway / Function URL) or any
 * adapter that passes `{ method, headers, body, query, isBase64Encoded, participantId?, admin? }`.
 * Preserve existing checkout body shape used by FAM and other working projects.
 *
 * Auth contract: the host adapter must set `event.participantId` (signed-in user) and/or
 * `event.admin === true` after verifying the session. Body fields alone are never trusted
 * for payout identity.
 */
export function createHandlers(fsg) {
  const adminOk = (event) => {
    if (event?.admin === true) return true;
    const token = fsg.config.adminToken;
    if (!token) return false;
    return readBearer(event.headers || {}) === token;
  };

  return {
    async checkout(event) {
      try {
        const body = await readJson(event);
        const result = await fsg.payments.createCheckout({
          tenant: body.tenant || MAIN_TENANT,
          kind: body.kind,
          amountCents: body.amountCents,
          currency: body.currency,
          name: body.name,
          description: body.description,
          customerEmail: body.email || body.customerEmail,
          participantId: body.participantId,
          successUrl: body.successUrl,
          cancelUrl: body.cancelUrl,
          metadata: body.metadata || {},
        });
        return json(200, { url: result.url, id: result.id });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async stripeWebhook(event) {
      try {
        const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
        const signature = event.headers?.['stripe-signature'] || event.headers?.['Stripe-Signature'];
        const stripeEvent = fsg.payments.verifyWebhook(raw, signature);
        const result = await fsg.payments.handleEvent(stripeEvent);
        return json(200, { received: true, ...result });
      } catch (e) {
        return json(e.status || 400, { error: e.message, code: e.code });
      }
    },

    async payoutOnboarding(event) {
      try {
        if (!adminOk(event) && !event.participantId) {
          return unauthorized('signed-in participant or admin required', 'auth_required');
        }
        const body = await readJson(event);
        const tenant = body.tenant || MAIN_TENANT;
        // Participant onboarding: identity from trusted adapter only.
        // Tenant-owner onboarding (no participant): admin only.
        let participantId = null;
        if (event.participantId) {
          participantId = event.participantId;
          if (body.participantId && body.participantId !== event.participantId) {
            return unauthorized('participant mismatch', 'auth_required');
          }
        } else if (!adminOk(event)) {
          return unauthorized('admin required for tenant-owner onboarding', 'auth_required');
        }
        // Email is intentionally not required — avoids Slyk/Stripe invite mail until the user opens the link.
        const account = await fsg.payments.ensureAccount({
          tenant,
          participantId,
          email: body.email,
          personKey: body.personKey,
          existingStripeAccountId: body.existingStripeAccountId,
          dryRun: false,
        });
        const url = await fsg.payments.onboardingLink({
          accountId: account.stripeAccountId,
          refreshUrl: body.refreshUrl,
          returnUrl: body.returnUrl,
        });
        return json(200, { url, accountId: account.stripeAccountId });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async withdrawalRequest(event) {
      try {
        const body = await readJson(event);
        // Participant id must come from the authenticated session adapter only — never from the body.
        const participantId = event.participantId;
        if (!participantId) return unauthorized('signed-in participant required', 'auth_required');
        const item = await fsg.withdrawals.request({
          tenant: body.tenant,
          participantId,
          amountCents: body.amountCents,
          currency: body.currency,
          note: body.note,
        });
        return json(200, item);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async withdrawals(event) {
      if (!adminOk(event)) return unauthorized();
      try {
        const status = event.query?.status || event.queryStringParameters?.status || 'requested';
        const items = await fsg.withdrawals.list({ status });
        return json(200, { items });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async withdrawalDecide(event) {
      if (!adminOk(event)) return unauthorized();
      try {
        const body = await readJson(event);
        if (body.action === 'approve') {
          const item = await fsg.withdrawals.approve({
            tenant: body.tenant,
            withdrawalId: body.withdrawalId,
            approvedBy: body.approvedBy || 'admin',
            allowOverdraft: Boolean(body.allowOverdraft),
          });
          return json(200, item);
        }
        if (body.action === 'reject') {
          const item = await fsg.withdrawals.reject({
            tenant: body.tenant,
            withdrawalId: body.withdrawalId,
            rejectedBy: body.rejectedBy || 'admin',
            reason: body.reason,
          });
          return json(200, item);
        }
        return json(400, { error: 'action must be approve or reject' });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async contact(event) {
      try {
        const body = await readJson(event);
        // Prefer fsg-mailer /api/contact; fall back to authenticated consent upsert.
        const result = body.message != null || body.formName
          ? await fsg.email.contact({
              email: body.email,
              name: body.name,
              message: body.message,
              company: body.company,
              phone: body.phone,
              fields: body.fields,
              formName: body.formName,
              page: body.page,
              captchaToken: body.captchaToken,
              website: body.website || '',
              origin: body.origin || event.headers?.origin || event.headers?.Origin,
            })
          : await fsg.email.upsertContact({
              email: body.email,
              tenant: body.tenant || MAIN_TENANT,
              role: body.role || 'participant',
              attributes: body.attributes || {},
              name: body.name,
              list: body.list,
            });
        return json(200, result || { ok: true });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async projectAccount(event) {
      if (!adminOk(event)) return unauthorized();
      try {
        const body = await readJson(event);
        const result = await fsg.payments.ensureProjectAccount({
          email: body.email,
          country: body.country,
          businessName: body.businessName,
          existingStripeAccountId: body.existingStripeAccountId,
          dryRun: body.dryRun !== false && fsg.config.dryRun,
        });
        return json(200, result);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async provision(event) {
      if (!adminOk(event)) return unauthorized();
      try {
        const body = await readJson(event);
        // Explicit body.dryRun wins; otherwise follow config (safe dry-run default).
        // dryRun:false + FSG_PROVISION_DRY_RUN=0 → real create/reuse.
        const dryRun = body.dryRun === true
          || (body.dryRun !== false && fsg.config.dryRun);
        const result = body.child
          ? await fsg.provision.provisionChildProject({
              project: body.project || body.child,
              name: body.name,
              businessName: body.businessName,
              existingStripeAccountId: body.existingStripeAccountId,
              personKey: body.personKey,
              dryRun,
            })
          : await fsg.provision.provisionProject({
              project: body.project,
              launcher: body.launcher,
              name: body.name,
              businessName: body.businessName,
              stripeEmail: body.email,
              existingStripeAccountId: body.existingStripeAccountId,
              dryRun,
            });
        // Fail closed: never report HTTP 200 success when a required step did not happen.
        return json(result.ok ? 200 : 502, result);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    // Explicitly blocked surfaces — keep the route so adopters discover the gate.
    async slykRaise() {
      try {
        assertFeatureEnabled('slykRaise');
        return json(501, { error: 'not implemented' });
      } catch (e) {
        return json(e.status || 403, { error: e.message, code: e.code, status: e.featureStatus || 'Requires approval' });
      }
    },

    async revenueShare() {
      try {
        assertFeatureEnabled('revenueShare');
        return json(501, { error: 'not implemented' });
      } catch (e) {
        return json(e.status || 403, { error: e.message, code: e.code, status: e.featureStatus || 'Requires approval' });
      }
    },
  };
}

/** Map API Gateway / Lambda Function URL events onto createHandlers methods. */
export function routeLambda(handlers, event) {
  const path = event.rawPath || event.path || event.requestContext?.http?.path || '';
  const method = (event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
  const table = [
    ['POST', /fsg-checkout$/, 'checkout'],
    ['POST', /fsg-stripe-webhook$/, 'stripeWebhook'],
    ['POST', /fsg-payout-onboarding$/, 'payoutOnboarding'],
    ['POST', /fsg-withdrawal-request$/, 'withdrawalRequest'],
    ['GET', /fsg-withdrawals$/, 'withdrawals'],
    ['POST', /fsg-withdrawal-decide$/, 'withdrawalDecide'],
    ['POST', /fsg-contact$/, 'contact'],
    ['POST', /fsg-project-account$/, 'projectAccount'],
    ['POST', /fsg-provision$/, 'provision'],
    ['POST', /fsg-slyk-raise$/, 'slykRaise'],
    ['POST', /fsg-revenue-share$/, 'revenueShare'],
  ];
  for (const [m, re, name] of table) {
    if (m === method && re.test(path)) return handlers[name](event);
  }
  return Promise.resolve(json(404, { error: 'not found' }));
}
