import { randomBytes } from 'node:crypto';
import { assertFeatureEnabled } from './features.js';
import { MAIN_TENANT } from './tenant.js';
import { verifyChildRollupCredential } from './rollup-auth.js';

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

function forbidden(message = 'forbidden', code = 'forbidden') {
  return json(403, { error: message, code });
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

  /**
   * Trusted internal server events: adapter sets event.internal, or Bearer matches admin token.
   * Per-child upside rollup credentials must NOT authorize grants — only /fsg-upside-rollup.
   */
  const internalOk = (event) => {
    if (event?.internal === true) return true;
    const bearer = readBearer(event.headers || {});
    if (!bearer) return false;
    if (fsg.config.adminToken && bearer === fsg.config.adminToken) return true;
    return false;
  };

  /** Child-scoped rollup token: authorizes only recordLauncherRollup for that childProject. */
  async function rollupCredOk(event, childProject) {
    if (adminOk(event) || event?.internal === true) return true;
    const bearer = readBearer(event.headers || {});
    if (!bearer || !childProject || !fsg.store) return false;
    return verifyChildRollupCredential({
      store: fsg.store,
      launcher: fsg.config.project,
      child: childProject,
      bearer,
    });
  }

  /** Verified Slyk user who launched the child — never an admin placeholder. */
  function launcherParticipant(event, body = {}) {
    if (event.participantId) return event.participantId;
    if (adminOk(event) && body.participantId) return body.participantId;
    return null;
  }

  async function enqueueChild(body, event) {
    if (!fsg.launchQueue) {
      return json(503, {
        error: 'Child launches from Lambda go through the provisioning queue; set FSG_PROVISION_QUEUE_URL',
        code: 'queue_unconfigured',
      });
    }
    const requestedBy = launcherParticipant(event, body);
    if (!requestedBy) {
      return json(400, {
        error: 'verified launcher participantId required (signed-in user or admin body.participantId)',
        code: 'launcher_participant_required',
      });
    }
    const completeToken = randomBytes(24).toString('base64url');
    const completeUrl = body.completeUrl
      || (fsg.config.publicUrl ? `${fsg.config.publicUrl}/fsg-child-complete` : null);
    const result = await fsg.launchQueue.requestChildProvision({
      child: body.child || body.project,
      name: body.name,
      businessName: body.businessName,
      hosting: body.hosting,
      existingStripeAccountId: body.existingStripeAccountId,
      requestedBy,
      completeUrl,
      completeToken,
    });
    if (!result.ok && !result.job) return json(result.status || 400, { error: result.error, code: result.code });
    return json(result.status || 202, { ...result.job, duplicate: Boolean(result.duplicate) });
  }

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
        let stripeEvent;
        try {
          stripeEvent = fsg.payments.verifyWebhook(raw, signature);
        } catch (err) {
          // Project webhook secrets are stored after the first deploy; pick them up once.
          if (!(await fsg.refreshRuntimeSecrets?.())) throw err;
          stripeEvent = fsg.payments.verifyWebhook(raw, signature);
        }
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
          dryRun: body.dryRun === true
            || (body.dryRun !== false && (fsg.config.stripeDryRun ?? fsg.config.dryRun)),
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
        // Explicit body.dryRun wins; otherwise FSG_PROVISION_DRY_RUN (independent of FSG_STRIPE_DRY_RUN).
        const dryRun = body.dryRun === true
          || (body.dryRun !== false && (fsg.config.provisionDryRun ?? fsg.config.dryRun));
        if (body.child && (fsg.launchQueue || fsg.config.onLambda)) {
          return enqueueChild(body, event);
        }
        const requestedBy = body.child ? launcherParticipant(event, body) : null;
        const result = body.child
          ? await fsg.provision.provisionChildProject({
              project: body.project || body.child,
              name: body.name,
              businessName: body.businessName,
              dryRun,
              hosting: body.hosting || {},
              requestedBy,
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
        // Direct (non-queue) child provision: award launch reward on this launcher after success.
        if (result.ok && body.child && requestedBy && fsg.incentives && !dryRun) {
          const launchReward = await fsg.incentives.grantReward({
            action: 'launch_child',
            participantId: requestedBy,
            dedupeKey: `launch:${result.project}`,
            meta: { childProject: result.project },
          });
          result.launchReward = {
            ok: launchReward.ok,
            duplicate: launchReward.duplicate,
            retryable: launchReward.retryable,
            participantId: requestedBy,
            code: launchReward.code,
          };
          if (!launchReward.ok && !launchReward.duplicate) {
            result.ok = false;
            result.failures = [
              ...(result.failures || []),
              { step: 'launch_reward', code: launchReward.code || 'launch_reward_failed', error: launchReward.transfer?.error || launchReward.error || 'launch reward failed' },
            ];
          }
        }
        // Fail closed: never report HTTP 200 success when a required step did not happen.
        return json(result.ok ? 200 : 502, result);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /** Queue a child launch for the ops-host worker; returns 202 with pending job status. */
    async childLaunch(event) {
      if (!adminOk(event) && !event.participantId) return unauthorized();
      try {
        return await enqueueChild(await readJson(event), event);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /**
     * Authenticated completion callback from the ops-host worker after a child is ready.
     * Awards the launcher launch_child reward to the verified requestedBy user.
     */
    async childComplete(event) {
      try {
        const body = await readJson(event);
        const bearer = readBearer(event.headers || {});
        const child = String(body.child || body.childProject || '').trim().toLowerCase();
        if (!child) return json(400, { error: 'child required', code: 'bad_request' });
        if (!fsg.launchQueue) return json(503, { error: 'launch queue not configured', code: 'queue_unconfigured' });

        const job = await fsg.launchQueue.getRawJob(child);
        if (!job) return json(404, { error: 'no launch request for this child', code: 'not_found' });
        const tokenOk = fsg.launchQueue.verifyCompleteToken(job, bearer);
        if (!tokenOk && !adminOk(event) && !internalOk(event)) {
          return unauthorized('completion token or admin required', 'auth_required');
        }
        // Pay only for verified successful jobs — never for failed/rejected.
        if (job.status === 'failed' || job.status === 'rejected') {
          return json(409, { error: `child status is ${job.status}; reward not paid`, code: 'child_not_succeeded' });
        }
        if (!['running', 'succeeded'].includes(job.status)) {
          return json(409, { error: `child status is ${job.status}`, code: 'child_not_ready' });
        }
        const requestedBy = job.requestedBy || body.requestedBy;
        if (!requestedBy || requestedBy === 'admin' || requestedBy === 'admin-token') {
          return json(400, { error: 'job missing verified requestedBy', code: 'launcher_participant_required' });
        }
        if (!fsg.incentives) return json(503, { error: 'incentives not configured', code: 'incentives_unconfigured' });
        const launchReward = await fsg.incentives.grantReward({
          action: 'launch_child',
          participantId: requestedBy,
          dedupeKey: `launch:${child}`,
          meta: { childProject: child, via: 'child_complete' },
        });
        if (!launchReward.ok && !launchReward.duplicate) {
          return json(502, {
            ok: false,
            retryable: true,
            code: launchReward.code || 'launch_reward_failed',
            error: launchReward.transfer?.error || launchReward.error || 'launch reward failed',
            launchReward,
          });
        }
        await fsg.launchQueue.markLaunchRewardGranted(child).catch(() => null);
        return json(200, {
          ok: true,
          child,
          requestedBy,
          launchReward: {
            ok: true,
            duplicate: Boolean(launchReward.duplicate),
            participantId: requestedBy,
          },
        });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /** Authenticated child→launcher upside rollup (idempotent). Bound per-child credential. */
    async upsideRollup(event) {
      try {
        if (!fsg.incentives) return json(503, { error: 'incentives not configured', code: 'incentives_unconfigured' });
        const body = await readJson(event);
        if (!body.participantId || !body.dedupeKey || !body.childProject) {
          return json(400, { error: 'participantId, dedupeKey, and childProject required', code: 'bad_request' });
        }
        const units = Number(body.units);
        if (!Number.isFinite(units) || units <= 0) {
          return json(400, { error: 'units must be a positive number', code: 'bad_request' });
        }
        if (!(await rollupCredOk(event, body.childProject))) {
          return unauthorized('admin or child rollup credential required', 'auth_required');
        }
        const result = await fsg.incentives.recordLauncherRollup({
          participantId: body.participantId,
          units,
          action: body.action || 'task',
          dedupeKey: body.dedupeKey,
          childProject: body.childProject,
        });
        return json(200, result);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    async childStatus(event) {
      if (!adminOk(event)) return unauthorized();
      if (!fsg.launchQueue) return json(503, { error: 'launch queue not configured', code: 'queue_unconfigured' });
      try {
        const child = event.query?.child || event.queryStringParameters?.child;
        const result = await fsg.launchQueue.getChildStatus({ child });
        return json(result.status || (result.ok ? 200 : 400), result.ok ? result.job : { error: result.error, code: result.code });
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /** Signed-in JSON: reward balance, how to earn, upside. */
    async rewards(event) {
      try {
        if (!event.participantId) return unauthorized('signed-in participant required', 'auth_required');
        if (!fsg.incentives) return json(503, { error: 'incentives not configured', code: 'incentives_unconfigured' });
        const dash = await fsg.incentives.dashboard({ participantId: event.participantId });
        return json(200, dash);
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /** Visible UI for signed-in users (HTML). */
    async incentivesPage(event) {
      try {
        if (!event.participantId) {
          return {
            statusCode: 401,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: '<!doctype html><html><body><p>Sign in to see your rewards and upside.</p></body></html>',
          };
        }
        if (!fsg.incentives) return json(503, { error: 'incentives not configured', code: 'incentives_unconfigured' });
        const dash = await fsg.incentives.dashboard({ participantId: event.participantId });
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: fsg.incentives.renderIncentivesHtml(dash),
        };
      } catch (e) {
        return json(e.status || 500, { error: e.message, code: e.code });
      }
    },

    /**
     * Server-verified grant — admin or trusted internal events only.
     * Ordinary signed-in users cannot choose action/dedupeKey or pass dryRun.
     * dryRun is admin-only and never records a granted reward.
     */
    async rewardGrant(event) {
      if (!adminOk(event) && !internalOk(event)) {
        if (event.participantId) {
          return forbidden('reward grants are server-verified; users cannot self-grant', 'grant_forbidden');
        }
        return unauthorized('admin or internal event required', 'auth_required');
      }
      try {
        if (!fsg.incentives) return json(503, { error: 'incentives not configured', code: 'incentives_unconfigured' });
        const body = await readJson(event);
        const participantId = body.participantId || event.participantId;
        if (!participantId) {
          return json(400, { error: 'participantId required', code: 'participant_required' });
        }
        const dryRun = adminOk(event) && body.dryRun === true;
        const result = await fsg.incentives.grantReward({
          action: body.action,
          participantId,
          dedupeKey: body.dedupeKey || body.externalReference || body.eventId,
          meta: body.meta || {},
          dryRun,
        });
        if (dryRun) return json(200, result);
        return json(result.ok || result.duplicate ? 200 : 502, result);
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
    ['POST', /fsg-child-launch$/, 'childLaunch'],
    ['GET', /fsg-child-status$/, 'childStatus'],
    ['POST', /fsg-child-complete$/, 'childComplete'],
    ['POST', /fsg-upside-rollup$/, 'upsideRollup'],
    ['GET', /fsg-rewards$/, 'rewards'],
    ['GET', /fsg-incentives$/, 'incentivesPage'],
    ['POST', /fsg-reward-grant$/, 'rewardGrant'],
    ['POST', /fsg-slyk-raise$/, 'slykRaise'],
    ['POST', /fsg-revenue-share$/, 'revenueShare'],
  ];
  for (const [m, re, name] of table) {
    if (m === method && re.test(path)) return handlers[name](event);
  }
  return Promise.resolve(json(404, { error: 'not found' }));
}
