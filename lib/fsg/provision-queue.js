/**
 * Slyk-only tenant provisioning over the shared fsg-slyk-provision queue.
 *
 * Project Lambdas cannot reach the cluster-internal saas/setting managers, so a launcher
 * enqueues a `slyk_domain` message. The ops-host worker (src/ops-worker.js) authenticates
 * the sender, then processSlykProvisionMessage creates or reuses the child tenant, stores
 * the child's own Slyk API key in the message's runtime secret, and optionally calls the
 * launcher back so it can finish hosting. Managers stay ClusterIP-only.
 */
import { randomUUID } from 'node:crypto';
import { PROVISION_QUEUE_REGION, PROVISION_QUEUE_URL } from './constants.js';
import { validateChildRequest } from './launch-queue.js';
import { projectIdentity } from './resources.js';
import { allowedRuntimeSecretId, slykCredentialStore } from './secrets.js';

export const SLYK_PROVISION_QUEUE_ENV = 'FSG_SLYK_PROVISION_QUEUE_URL';

function jobId() {
  return `pj_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

/**
 * Enqueue a Slyk tenant create for the ops-host worker. Writes a PROVISION_JOB item in the
 * launcher's store when one is provided, and sends to the shared queue unless dry-run.
 */
export async function enqueueSlykProvisionJob({
  store = null,
  sqsClient = null,
  queueUrl = process.env[SLYK_PROVISION_QUEUE_ENV] || process.env.FSG_PROVISION_QUEUE_URL || PROVISION_QUEUE_URL,
  region = PROVISION_QUEUE_REGION,
  childProject,
  parentProject,
  name = null,
  launcher = parentProject,
  resourceSlug = null,
  secretId = null,
  completeUrl = null,
  completeToken = null,
  dryRun = false,
} = {}) {
  if (!childProject) return { ok: false, error: 'childProject required', code: 'child_required' };
  if (!parentProject) return { ok: false, error: 'parentProject required', code: 'parent_required' };
  if (projectIdentity(launcher).key !== projectIdentity(parentProject).key) {
    return { ok: false, error: 'launcher must equal parentProject', code: 'launcher_mismatch' };
  }
  const valid = validateChildRequest({ launcher: parentProject, child: childProject });
  if (!valid.ok) return valid;
  const child = valid.child;
  const runtimeSecretId = allowedRuntimeSecretId({ child, launcher: parentProject, secretId });
  if (!runtimeSecretId) {
    return {
      ok: false,
      code: 'secret_id_not_allowed',
      error: `secretId must be fsg/${child}/runtime or fsg/${parentProject}/${child}/runtime`,
    };
  }

  const id = jobId();
  const createdAt = new Date().toISOString();
  const payload = {
    kind: 'slyk_domain',
    jobId: id,
    childProject: child,
    parentProject,
    launcher: parentProject,
    name: name || child,
    resourceSlug: resourceSlug || child,
    secretId: runtimeSecretId,
    completeUrl: completeUrl || null,
    completeTokenPresent: Boolean(completeToken),
    createdAt,
  };

  if (store?.putItem) {
    await store.putItem(parentProject, 'PROVISION_JOB', id, {
      status: 'queued',
      kind: 'slyk_domain',
      childProject: child,
      parentProject,
      launcher: parentProject,
      name: payload.name,
      resourceSlug: payload.resourceSlug,
      secretId: runtimeSecretId,
      completeUrl: completeUrl || null,
      createdAt,
      gsi1pk: 'PROVISION#queued',
      gsi1sk: `${createdAt}#${child}`,
    }, { ifAbsent: true });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      queued: true,
      pending: true,
      jobId: id,
      childProject: child,
      secretId: runtimeSecretId,
      queueUrl,
      payload,
      code: 'slyk_provision_queued',
    };
  }

  const { SQSClient, SendMessageCommand } = await import('@aws-sdk/client-sqs');
  const sqs = sqsClient || new SQSClient({ region });
  await sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl,
    // The callback token travels only on the encrypted queue, never in the job row.
    MessageBody: JSON.stringify({ ...payload, completeToken: completeToken || null }),
    MessageAttributes: {
      kind: { DataType: 'String', StringValue: 'slyk_domain' },
      childProject: { DataType: 'String', StringValue: child },
      parentProject: { DataType: 'String', StringValue: parentProject },
      jobId: { DataType: 'String', StringValue: id },
    },
  }));

  return {
    ok: true,
    dryRun: false,
    queued: true,
    pending: true,
    jobId: id,
    childProject: child,
    secretId: runtimeSecretId,
    queueUrl,
    code: 'slyk_provision_queued',
  };
}

/**
 * Callback URLs must be https and on an origin registered for the launcher
 * (or an extra origin such as the launcher's provisioned FSG_PUBLIC_URL).
 * Paths are caller-defined — Ballbot /api/fsg-launch-child-complete and
 * AI Agent Upside Hubs /api/hubs/slyk-complete are preserved as-is.
 */
export function allowedCallback(completeUrl, callbackOrigins = [], extraOrigins = []) {
  if (!completeUrl) return null;
  let url;
  try {
    url = new URL(completeUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const allowed = new Set([
    ...callbackOrigins,
    ...extraOrigins.map((o) => {
      try { return new URL(o).origin; } catch { return String(o || '').replace(/\/$/, ''); }
    }).filter(Boolean),
  ]);
  return allowed.has(url.origin) ? url.toString() : null;
}

/** Build the kit default completion URL; does not rewrite caller-supplied paths. */
export function defaultChildCompleteUrl(publicUrl) {
  const base = String(publicUrl || '').trim().replace(/\/$/, '');
  return base ? `${base}/fsg-child-complete` : null;
}

/** In-process attempts for a single queue receive before leaving the message for SQS retry. */
export const CALLBACK_MAX_ATTEMPTS = 3;
/** Backoff between in-process attempts (ms). Length may be shorter than maxAttempts - 1. */
export const CALLBACK_RETRY_DELAYS_MS = [200, 400];
const CALLBACK_RETRY_STATUSES = new Set([408, 409, 429]);

/** Network errors, 5xx, 408, 409, and 429 are worth retrying; other 4xx are permanent. */
export function isTransientCallbackFailure({ status = null, networkError = false } = {}) {
  if (networkError) return true;
  if (status == null) return false;
  if (status >= 500) return true;
  return CALLBACK_RETRY_STATUSES.has(status);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST the launcher completion callback with bounded in-process retries for transient
 * failures. Does not change the request body/headers contract. Inject sleepImpl in tests.
 */
export async function postCompletionCallback({
  url,
  body,
  token = null,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  maxAttempts = CALLBACK_MAX_ATTEMPTS,
  delaysMs = CALLBACK_RETRY_DELAYS_MS,
} = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const payload = JSON.stringify(body);
  let last = { ok: false, code: 'callback_failed', error: 'callback not attempted', attempts: 0 };
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, { method: 'POST', headers, body: payload });
      if (res.ok) return { ok: true, status: res.status, attempts: attempt };
      last = {
        ok: false,
        status: res.status,
        code: 'callback_http_error',
        error: `callback returned ${res.status}`,
        attempts: attempt,
      };
      if (!isTransientCallbackFailure({ status: res.status }) || attempt >= maxAttempts) return last;
    } catch (err) {
      last = {
        ok: false,
        code: 'callback_failed',
        error: err?.message || String(err),
        attempts: attempt,
      };
      if (attempt >= maxAttempts) return last;
    }
    const delay = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)] || 0;
    if (delay > 0) await sleepImpl(delay);
  }
  return last;
}

/**
 * Ops-host worker step for a `slyk_domain` message. `launcher` is the authenticated sender
 * (resolved from the SQS SenderId by the worker), never taken from the body. Ownership is
 * judged against the message's child and that launcher; the key reused or minted is the
 * child's own and is written to the message's validated secretId.
 *
 * Returns { ok, retry, code } — retry:false means the message must not be redelivered.
 */
export async function processSlykProvisionMessage({
  message,
  launcher,
  slyk,
  secrets,
  callbackOrigins = [],
  extraOrigins = [],
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  dryRun = false,
  /**
   * Optional live Stripe/mailer values to write into the child runtime secret
   * BEFORE the launcher ready callback (hosting finishes inside that callback).
   */
  platformSeed = null,
} = {}) {
  let body;
  try {
    body = typeof message === 'string' ? JSON.parse(message) : (message?.Body ? JSON.parse(message.Body) : message);
  } catch {
    return { ok: false, retry: false, code: 'bad_message', error: 'message body is not JSON' };
  }
  if (!body || body.kind !== 'slyk_domain') {
    return { ok: false, retry: false, code: 'bad_message', error: 'unsupported message kind' };
  }
  if (!launcher) return { ok: false, retry: false, code: 'sender_not_authorized', error: 'unauthenticated sender' };
  const parent = projectIdentity(launcher).key;
  const claimedParent = body.parentProject || body.launcher;
  if (!claimedParent || projectIdentity(claimedParent).key !== parent
    || (body.launcher && projectIdentity(body.launcher).key !== parent)) {
    return { ok: false, retry: false, code: 'launcher_mismatch', error: `message parent ${claimedParent || '(none)'} is not the sender ${parent}` };
  }
  const valid = validateChildRequest({ launcher: parent, child: body.childProject });
  if (!valid.ok) return { ...valid, retry: false };
  const child = valid.child;
  const secretId = allowedRuntimeSecretId({ child, launcher: parent, secretId: body.secretId });
  if (!secretId) {
    return { ok: false, retry: false, code: 'secret_id_not_allowed', error: `secretId ${body.secretId} is outside fsg/${child}/ and fsg/${parent}/${child}/` };
  }
  if (!slyk?.ensureDomain) return { ok: false, retry: true, code: 'slyk_missing', error: 'slyk client required on ops-host' };
  if (!secrets) return { ok: false, retry: true, code: 'secrets_missing', error: 'secrets client required on ops-host' };

  const domain = await slyk.ensureDomain({
    project: child,
    slug: child,
    name: body.name || child,
    isChild: true,
    parent,
    dryRun,
    credentials: slykCredentialStore(secrets, child, { runtimeSecretId: secretId, tenant: child }),
  });
  if (!domain?.ok) {
    const ownership = domain?.code === 'slyk_domain_taken';
    return {
      ok: false,
      retry: !ownership,
      ownershipConflict: ownership,
      code: domain?.code || 'slyk_failed',
      error: domain?.error || 'slyk tenant provisioning failed',
      jobId: body.jobId,
      childProject: child,
      secretId,
    };
  }
  if (!dryRun && !domain.apiKeyPresent) {
    return { ok: false, retry: true, code: 'api_key_missing', error: 'tenant ready but no child API key stored', childProject: child, secretId };
  }

  // Seed Stripe/mailer into the child runtime before telling the launcher the child is ready.
  // Launchers finish hosting inside the ready callback; a 4xx on incomplete setup would
  // delete the message and leave hosting unfinished if we seeded afterwards.
  let platformSecrets = null;
  if (!dryRun && platformSeed && (platformSeed.stripeSecretKey || platformSeed.mailerUrl || platformSeed.mailerToken)) {
    const { seedRuntimePlatformSecrets } = await import('./secrets.js');
    const seeded = await seedRuntimePlatformSecrets(secrets, {
      project: child,
      secretId,
      stripeSecretKey: platformSeed.stripeSecretKey || '',
      mailerUrl: platformSeed.mailerUrl || '',
      mailerToken: platformSeed.mailerToken || '',
      dryRun: false,
    });
    platformSecrets = {
      ok: seeded.ok,
      added: seeded.added || [],
      code: seeded.code || null,
      error: seeded.error || null,
    };
    if (!seeded.ok) {
      return {
        ok: false,
        retry: true,
        code: seeded.code || 'platform_secrets_seed_failed',
        error: seeded.error || 'failed to seed Stripe/mailer into child runtime before ready callback',
        jobId: body.jobId,
        childProject: child,
        secretId,
        apiKeyStored: Boolean(domain.apiKeyPresent),
        platformSecrets,
      };
    }
  }

  // Prefer caller-supplied completeUrl (Ballbot / AI Agent Upside paths). Never rewrite the path.
  const completeUrl = body.completeUrl || null;
  let complete = {
    ok: false,
    skipped: true,
    code: 'callback_url_missing',
    error: 'slyk_domain message has no completeUrl; launcher must supply one',
  };
  let callbackMissing = false;
  if (completeUrl) {
    const target = allowedCallback(completeUrl, callbackOrigins, extraOrigins);
    if (!target) {
      // Retain for retry once the origin is registered — do not treat as success.
      complete = {
        ok: false,
        skipped: false,
        code: 'callback_origin_not_registered',
        error: `completeUrl origin is not registered for launcher ${parent}`,
        completeUrl,
      };
    } else if (dryRun) {
      complete = { ok: true, skipped: true, code: 'callback_dry_run', note: 'dry-run' };
    } else {
      // Same payload contract as before; only the transport gains bounded retries.
      complete = await postCompletionCallback({
        url: target,
        token: body.completeToken || null,
        body: {
          jobId: body.jobId,
          child,
          parent,
          secretId,
          slykSlug: domain.domain?.slug || child,
          status: 'ready',
        },
        fetchImpl,
        sleepImpl,
      });
    }
  } else {
    // Tenant/key are ready, but missing callback is visible — not silent success.
    callbackMissing = true;
    complete = {
      ok: true,
      skipped: true,
      code: 'callback_url_missing',
      error: 'slyk_domain message has no completeUrl; launcher must supply one to finish hosting',
    };
  }

  const base = {
    dryRun,
    jobId: body.jobId,
    childProject: child,
    parentProject: parent,
    secretId,
    tenant: domain.domain?.slug || child,
    reused: Boolean(domain.reused),
    apiKeyStored: Boolean(domain.apiKeyPresent),
    platformSecrets,
    complete,
    callbackMissing,
  };

  // Failed / undelivered callbacks must not look like success — otherwise the worker
  // deletes the message and the launcher never finishes the child.
  if (!complete.ok) {
    const transient = complete.code === 'callback_origin_not_registered'
      || isTransientCallbackFailure({
        status: complete.status,
        networkError: complete.code === 'callback_failed',
      });
    return {
      ok: false,
      retry: transient,
      code: complete.code,
      error: complete.error,
      ...base,
      completeSkipped: false,
      warning: complete.error || null,
    };
  }

  return {
    ok: true,
    ...base,
    completeSkipped: false,
    warning: callbackMissing ? complete.error : null,
  };
}
