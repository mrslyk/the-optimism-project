import { PROVISION_QUEUE_NAME } from './constants.js';
import { childArtifactKey, validateChildRequest } from './launch-queue.js';
import { createProvision } from './provision.js';
import {
  allowedCallback,
  defaultChildCompleteUrl,
  postCompletionCallback,
  processSlykProvisionMessage,
  isTransientCallbackFailure,
} from './provision-queue.js';
import { withSlykPortForwards } from './port-forward.js';
import { projectIdentity } from './resources.js';
import { createSecrets } from './secrets.js';
import { createSlyk } from './slyk.js';
import {
  normalizePublicUrl,
  resolveLauncherPublicUrl,
  seedChildRollupCredentials,
} from './rollup-auth.js';
import { createAwsStore } from './store.js';
import { buildProjectConfig } from './project-config.js';

/**
 * Ops-host worker for the shared fsg-slyk-provision queue. Runs on the existing Slyk ops
 * host (outbound long polling only — nothing inbound) and reaches the ClusterIP managers
 * through loopback kubectl port-forwards for the duration of each job.
 *
 * Message kinds:
 *   child_launch  full child flow (AWS, Slyk, Stripe, hosting) via provisionChildProject
 *   slyk_domain   Slyk tenant + child API key into the message's runtime secret; the
 *                 launcher finishes hosting after the callback
 *
 * Authorization: the launcher is identified from the SQS SenderId system attribute (the
 * sending role's unique id), mapped through the LAUNCHER registry — never from the body.
 *
 *   success                → job succeeded, message deleted
 *   authorization/ownership → job rejected, message deleted (never retried)
 *   anything else          → job failed, message left for retry (DLQ after maxReceiveCount)
 */
export function createOpsWorker({
  config,
  jobs,
  sqsClient,
  provisionFactory,
  slykFactory,
  secretsFactory,
  storeFactory,
  portForward = withSlykPortForwards,
  fetchImpl = globalThis.fetch,
  sleepImpl,
  logger = console,
}) {
  const queueUrl = config.queue.url;

  async function sqs() {
    if (sqsClient) return sqsClient;
    const { SQSClient } = await import('@aws-sdk/client-sqs');
    sqsClient = new SQSClient({ region: config.queue.region });
    return sqsClient;
  }

  async function deleteMessage(msg) {
    const { DeleteMessageCommand } = await import('@aws-sdk/client-sqs');
    await (await sqs()).send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: msg.ReceiptHandle }));
  }

  async function markJob(launcher, child, patch) {
    try {
      return await jobs.updateJob(launcher, child, patch);
    } catch {
      return jobs.putJob({ launcher, child, createdAt: new Date().toISOString(), ...patch });
    }
  }

  // The worker's own Slyk key, domain and project never reach a child's provisioning.
  function childRunConfig(urls) {
    return {
      ...config,
      project: '',
      launcher: '',
      slyk: { ...config.slyk, ...urls, apiKey: '', ownerPassword: '', domainSlug: '', rewardAssetCode: '', rewardAssetName: '', openExistingSignup: false },
    };
  }

  function makeProvision(urls) {
    const runConfig = { ...childRunConfig(urls), project: config.project, launcher: config.launcher };
    return provisionFactory ? provisionFactory(runConfig) : createProvision({ config: runConfig });
  }

  function makeSecrets(urls, project) {
    const runConfig = {
      ...childRunConfig(urls),
      project: project || config.project,
      launcher: project || config.launcher || config.project,
    };
    return secretsFactory ? secretsFactory(runConfig) : createSecrets({ config: runConfig });
  }

  /** Load launcher FSG_PUBLIC_URL (or fall back to registered callback origin). */
  async function launcherPublicUrl(launcher, urls, callbackOrigins = []) {
    try {
      const secrets = makeSecrets(urls, launcher);
      const runtime = await secrets.loadRuntimeSecrets({ project: launcher });
      return resolveLauncherPublicUrl({
        publicUrl: runtime.values?.FSG_PUBLIC_URL || '',
        callbackOrigins,
      });
    } catch {
      return resolveLauncherPublicUrl({ callbackOrigins });
    }
  }

  async function seedRollupForChild({ launcher, child, secretId, callbackOrigins, urls }) {
    const publicUrl = await launcherPublicUrl(launcher, urls, callbackOrigins);
    const launcherPc = buildProjectConfig(config, launcher, { launcher });
    let launcherStore = null;
    if (storeFactory) {
      launcherStore = await storeFactory(launcherPc);
    } else {
      try {
        launcherStore = await createAwsStore(launcherPc);
      } catch (err) {
        return { ok: false, code: 'rollup_store_unavailable', error: err.message };
      }
    }
    const secrets = makeSecrets(urls, child);
    return seedChildRollupCredentials({
      launcherStore,
      secrets,
      launcher,
      child,
      secretId,
      launcherPublicUrl: publicUrl,
      callbackOrigins,
      dryRun: config.provisionDryRun,
    });
  }

  /**
   * Resolve completion callback URL without rewriting caller paths.
   * Existing launchers (Ballbot /api/fsg-launch-child-complete, AI Agent Upside
   * /api/hubs/slyk-complete) keep their slyk_domain completeUrl as-is.
   */
  function resolveCompleteUrl({ body, job, publicUrl }) {
    return body.completeUrl || job?.completeUrl || defaultChildCompleteUrl(publicUrl) || null;
  }

  async function handleSlykDomain(msg, body, launcher, registered) {
    const child = String(body.childProject || '').trim().toLowerCase();
    const claim = child ? await jobs.claimChild(child, launcher) : { ok: true };
    if (!claim.ok) {
      await markJob(launcher, child, { kind: 'slyk_domain', status: 'rejected', code: 'child_claimed_by_other_launcher' });
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'child_claimed_by_other_launcher', child };
    }
    const job = child ? await jobs.getJob(launcher, child) : null;
    if (child) {
      await markJob(launcher, child, {
        kind: 'slyk_domain',
        status: 'running',
        jobId: body.jobId || null,
        attempts: (job?.attempts || 0) + 1,
        receiveCount: Number(msg.Attributes?.ApproximateReceiveCount || 1),
        startedAt: new Date().toISOString(),
      });
    }

    let result;
    try {
      result = await portForward(async (urls) => {
        const runConfig = childRunConfig(urls);
        const origins = registered.callbackOrigins || [];
        const publicUrl = await launcherPublicUrl(launcher, urls, origins);
        const secrets = secretsFactory ? secretsFactory(runConfig) : createSecrets({ config: runConfig });
        // Stripe/mailer are seeded inside processSlykProvisionMessage BEFORE the ready callback.
        const processed = await processSlykProvisionMessage({
          message: body,
          launcher,
          slyk: slykFactory ? slykFactory(runConfig) : createSlyk({ config: runConfig }),
          secrets,
          callbackOrigins: origins,
          extraOrigins: publicUrl ? [publicUrl] : [],
          fetchImpl,
          sleepImpl,
          dryRun: config.provisionDryRun,
          platformSeed: config.provisionDryRun ? null : {
            stripeSecretKey: config.stripe.secretKey,
            mailerUrl: config.mailer.url,
            mailerToken: config.mailer.token,
          },
        });
        // Seed rollup whenever the child tenant/key is ready — both callback success and undelivered.
        if (child && processed.apiKeyStored && !config.provisionDryRun
          && (processed.ok || String(processed.code || '').startsWith('callback_'))) {
          const rollup = await seedRollupForChild({
            launcher,
            child,
            secretId: processed.secretId,
            callbackOrigins: origins,
            urls,
          });
          processed.upsideRollup = rollup;
          if (!rollup.ok) {
            return {
              ...processed,
              ok: false,
              retry: true,
              code: rollup.code || 'upside_rollup_failed',
              error: rollup.error || 'rollup credential seed failed',
            };
          }
        }
        return processed;
      });
    } catch (err) {
      result = { ok: false, retry: true, code: err.code || 'worker_error', error: err.message };
    }

    const summary = {
      tenant: result.tenant || null,
      secretId: result.secretId || null,
      code: result.ok ? null : result.code,
      complete: result.complete || null,
      completeCode: result.complete?.code || result.code || null,
      upsideRollup: result.upsideRollup || null,
      failures: result.ok ? [] : [{ step: 'slyk_domain', code: result.code, error: result.error }],
      warning: result.warning || null,
      finishedAt: new Date().toISOString(),
    };
    if (result.ok) {
      const callbackMissing = Boolean(result.callbackMissing);
      if (child) {
        await markJob(launcher, child, {
          status: 'succeeded',
          apiKeyStored: result.apiKeyStored,
          callbackMissing,
          ...summary,
        });
      }
      await deleteMessage(msg);
      return {
        outcome: callbackMissing ? 'succeeded_callback_missing' : 'succeeded',
        kind: 'slyk_domain',
        child,
        code: callbackMissing ? 'callback_url_missing' : undefined,
        warning: result.warning || null,
      };
    }
    if (!result.retry) {
      if (child) await markJob(launcher, child, { status: 'rejected', ...summary });
      await deleteMessage(msg);
      return { outcome: 'rejected', kind: 'slyk_domain', code: result.code, child };
    }
    // Undelivered callbacks (including unregistered origins) stay on the queue for retry.
    if (child) {
      await markJob(launcher, child, {
        status: result.code === 'callback_origin_not_registered' || String(result.code || '').startsWith('callback_')
          ? 'succeeded'
          : 'failed',
        apiKeyStored: result.apiKeyStored,
        launchRewardCallback: 'pending',
        ...summary,
      });
    }
    return { outcome: 'retry', kind: 'slyk_domain', code: result.code, child };
  }

  async function handleMessage(msg) {
    // A dry-run worker must never consume, reject or settle real launch requests.
    if (config.provisionDryRun) return { outcome: 'dry_run_skipped' };
    let body;
    try {
      body = JSON.parse(msg.Body || '{}');
    } catch {
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'bad_message' };
    }

    const roleId = String(msg.Attributes?.SenderId || '').split(':')[0];
    const registered = await jobs.getLauncherByRoleId(roleId);
    if (!registered) {
      logger.warn?.(`[fsg-worker] rejected message from unregistered sender ${roleId || '(none)'}`);
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'sender_not_authorized' };
    }
    const launcher = projectIdentity(registered.launcher).key;
    if (projectIdentity(body.launcher || body.parentProject).key !== launcher) {
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'launcher_mismatch', launcher };
    }
    if (body.kind === 'slyk_domain') return handleSlykDomain(msg, body, launcher, registered);

    const valid = validateChildRequest({ launcher, child: body.child, hosting: body.hosting || {} });
    if (!valid.ok) {
      if (body.child) await markJob(launcher, String(body.child).toLowerCase(), { status: 'rejected', code: valid.code, failures: [{ step: 'validate', code: valid.code, error: valid.error }] });
      await deleteMessage(msg);
      return { outcome: 'rejected', code: valid.code };
    }
    const child = valid.child;

    const job = await jobs.getJob(launcher, child);
    if (job?.requestId && body.requestId && job.requestId !== body.requestId) {
      await deleteMessage(msg);
      return { outcome: 'stale', child };
    }
    // Re-drive launch-reward callback when provision already succeeded but settle failed.
    if (job?.status === 'succeeded') {
      const requestedByRetry = body.requestedBy && body.requestedBy !== 'admin' && body.requestedBy !== 'admin-token'
        ? body.requestedBy
        : (job.requestedBy || null);
      const publicUrlRetry = await launcherPublicUrl(launcher, null, registered.callbackOrigins || []);
      const completeUrlRetry = resolveCompleteUrl({ body, job, publicUrl: publicUrlRetry });
      const needsRewardCallback = Boolean(
        requestedByRetry
        && !job.launchRewardGranted
        && job.launchRewardCallback !== 'ok',
      );
      if (!needsRewardCallback) {
        await deleteMessage(msg);
        return { outcome: 'duplicate', child };
      }
      if (!completeUrlRetry) {
        await markJob(launcher, child, {
          launchRewardCallback: 'pending',
          completeCode: 'callback_url_unresolved',
          warning: 'FSG_PUBLIC_URL / completeUrl unavailable; retaining for retry',
        });
        return { outcome: 'retry', child, code: 'callback_url_unresolved' };
      }
      const target = allowedCallback(
        completeUrlRetry,
        registered.callbackOrigins || [],
        publicUrlRetry ? [publicUrlRetry] : [],
      );
      if (!target) {
        await markJob(launcher, child, {
          launchRewardCallback: 'pending',
          warning: `completeUrl origin is not registered for launcher ${launcher}`,
          completeCode: 'callback_origin_not_registered',
        });
        return { outcome: 'retry', child, code: 'callback_origin_not_registered' };
      }
      const complete = await postCompletionCallback({
        url: target,
        token: body.completeToken || null,
        body: {
          child,
          parent: launcher,
          launcher,
          requestedBy: requestedByRetry,
          status: 'ready',
          tenant: job.tenant || null,
          httpsUrl: job.httpsUrl || null,
        },
        fetchImpl,
        sleepImpl,
      });
      if (complete.ok) {
        await markJob(launcher, child, { launchRewardCallback: 'ok', completeCode: null, warning: null });
        await deleteMessage(msg);
        return { outcome: 'succeeded', child, httpsUrl: job.httpsUrl || null };
      }
      const transient = complete.code === 'callback_origin_not_registered'
        || isTransientCallbackFailure({
          status: complete.status,
          networkError: complete.code === 'callback_failed',
        });
      await markJob(launcher, child, {
        launchRewardCallback: 'failed',
        completeCode: complete.code || 'launch_reward_callback_failed',
        warning: complete.error,
      });
      if (!transient) {
        await deleteMessage(msg);
        return { outcome: 'succeeded_callback_failed', code: complete.code, child };
      }
      return { outcome: 'retry', child, code: complete.code };
    }

    const claim = await jobs.claimChild(child, launcher);
    if (!claim.ok) {
      await markJob(launcher, child, { status: 'rejected', code: 'child_claimed_by_other_launcher', failures: [{ step: 'claim', code: 'child_claimed_by_other_launcher', error: 'child slug belongs to another launcher' }] });
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'child_claimed_by_other_launcher' };
    }

    await markJob(launcher, child, {
      status: 'running',
      attempts: (job?.attempts || 0) + 1,
      receiveCount: Number(msg.Attributes?.ApproximateReceiveCount || 1),
      startedAt: new Date().toISOString(),
    });

    const requestedBy = body.requestedBy && body.requestedBy !== 'admin' && body.requestedBy !== 'admin-token'
      ? body.requestedBy
      : (job?.requestedBy || null);

    let result;
    try {
      result = await portForward(async (urls) => {
        const provision = makeProvision(urls);
        return provision.provisionChildProject({
          project: child,
          launcher,
          name: body.name || undefined,
          businessName: body.businessName || undefined,
          requestedBy,
          callbackOrigins: registered.callbackOrigins || [],
          dryRun: config.provisionDryRun,
          hosting: {
            mode: valid.hosting.mode,
            // Pass through launcher handler (Optimism uses run.sh). Kit default is index.handler.
            ...(valid.hosting.handler ? { handler: valid.hosting.handler } : {}),
            code: registered.artifactBucket && valid.hosting.mode !== 'static'
              ? { s3Bucket: registered.artifactBucket, s3Key: childArtifactKey(child, valid.hosting.artifactKey) }
              : null,
          },
        });
      });
    } catch (err) {
      result = { ok: false, failures: [{ step: 'worker', code: err.code || 'worker_error', error: err.message }], ownershipConflict: false };
    }

    const summary = {
      httpsUrl: result.httpsUrl || null,
      tenant: result.tenant || null,
      stripe: result.stripe?.pending ? 'connect_pending' : (result.stripe?.stripeAccountId ? 'ready' : null),
      failures: result.failures || [],
      requestedBy: requestedBy || null,
      finishedAt: new Date().toISOString(),
    };

    // Mark succeeded before the launch-reward callback so /fsg-child-complete can settle.
    // Launch rewards are awarded on the launcher (API key + store), never with the worker key.
    if (result.ok) {
      await markJob(launcher, child, {
        status: 'succeeded',
        code: null,
        completeUrl: body.completeUrl || job?.completeUrl || null,
        ...summary,
      });

      const publicUrl = result.publicUrl
        || result.httpsUrl
        || await launcherPublicUrl(launcher, null);
      const completeUrl = resolveCompleteUrl({ body, job, publicUrl });

      let complete = { ok: true, skipped: true, code: 'callback_not_requested' };
      if (requestedBy && completeUrl) {
        const target = allowedCallback(
          completeUrl,
          registered.callbackOrigins || [],
          publicUrl ? [publicUrl] : [],
        );
        if (!target) {
          complete = {
            ok: false,
            skipped: false,
            code: 'callback_origin_not_registered',
            error: `completeUrl origin is not registered for launcher ${launcher}`,
          };
        } else {
          complete = await postCompletionCallback({
            url: target,
            token: body.completeToken || null,
            body: {
              child,
              parent: launcher,
              launcher,
              requestedBy,
              status: 'ready',
              tenant: result.tenant || null,
              httpsUrl: result.httpsUrl || null,
            },
            fetchImpl,
            sleepImpl,
          });
        }
      } else if (requestedBy && !completeUrl) {
        complete = {
          ok: false,
          skipped: false,
          code: 'callback_url_unresolved',
          error: 'completeUrl / FSG_PUBLIC_URL unavailable; retaining for retry',
        };
      }

      if (complete.ok) {
        if (!complete.skipped) {
          await markJob(launcher, child, { launchRewardCallback: 'ok', completeCode: null, warning: null });
        }
        await deleteMessage(msg);
        return { outcome: 'succeeded', child, httpsUrl: summary.httpsUrl };
      }

      // Provision succeeded; retain/retry undelivered callbacks (grant is idempotent).
      const transient = complete.code === 'callback_origin_not_registered'
        || complete.code === 'callback_url_unresolved'
        || isTransientCallbackFailure({
          status: complete.status,
          networkError: complete.code === 'callback_failed',
        });
      await markJob(launcher, child, {
        launchRewardCallback: 'pending',
        completeCode: complete.code || 'launch_reward_callback_failed',
        warning: complete.error,
        completeUrl: completeUrl || null,
      });
      if (!transient) {
        await deleteMessage(msg);
        return { outcome: 'succeeded_callback_failed', code: complete.code, child };
      }
      return { outcome: 'retry', child, code: complete.code };
    }
    if (result.ownershipConflict) {
      await markJob(launcher, child, { status: 'rejected', code: 'ownership_conflict', ...summary });
      await deleteMessage(msg);
      return { outcome: 'rejected', code: 'ownership_conflict', child };
    }
    await markJob(launcher, child, { status: 'failed', code: 'provision_incomplete', ...summary });
    return { outcome: 'retry', child, failures: summary.failures };
  }

  async function pollOnce() {
    if (!queueUrl) throw new Error(`FSG_PROVISION_QUEUE_URL (${PROVISION_QUEUE_NAME}) is not set`);
    if (config.provisionDryRun) throw new Error('refusing to receive from the queue while FSG_PROVISION_DRY_RUN is not 0');
    const { ReceiveMessageCommand } = await import('@aws-sdk/client-sqs');
    const out = await (await sqs()).send(new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 1,
      WaitTimeSeconds: 20,
      VisibilityTimeout: 900,
      MessageSystemAttributeNames: ['SenderId', 'ApproximateReceiveCount'],
      AttributeNames: ['SenderId', 'ApproximateReceiveCount'],
    }));
    const results = [];
    for (const msg of out.Messages || []) results.push(await handleMessage(msg));
    return results;
  }

  async function run({ signal } = {}) {
    while (!signal?.aborted) {
      try {
        const results = await pollOnce();
        for (const r of results) logger.info?.(`[fsg-worker] ${r.outcome} ${r.child || ''} ${r.code || ''}`.trim());
      } catch (err) {
        logger.error?.(`[fsg-worker] poll failed: ${err.message}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  return { handleMessage, pollOnce, run };
}
