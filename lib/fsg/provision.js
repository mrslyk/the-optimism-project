import { randomBytes } from 'node:crypto';
import {
  AWS_ACCOUNT_ID,
  AWS_DEFAULT_REGION,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  SLYK_OWNER_EMAIL,
  SLYKPAY_PLATFORM_ACCOUNT,
  STIPEND_SETUP_FEE_CENTS,
  SLYK_RAISE_FEE_BPS,
} from './config.js';
import { provisionAwsResources } from './aws-provision.js';
import { deployAwsHosting } from './aws-hosting.js';
import { createPayments } from './payments.js';
import { buildProjectConfig } from './project-config.js';
import {
  KNOWN_AWS_RESOURCES,
  SHELL_PROVISION_PROJECTS,
  discoverExistingResources,
  projectIdentity,
  resolveAwsResources,
} from './resources.js';
import { validateChildRequest } from './launch-queue.js';
import { createSecrets, slykCredentialStore } from './secrets.js';
import { createSlyk } from './slyk.js';
import { createAwsStore } from './store.js';
import { createIncentives, DEFAULT_INCENTIVE_ACTIONS } from './incentives.js';
import { rewardAssetFor } from './slyk.js';
import {
  normalizePublicUrl,
  resolveLauncherPublicUrl,
  seedChildRollupCredentials,
} from './rollup-auth.js';

const OWNERSHIP_CODES = new Set([
  'slyk_domain_taken',
  'aws_resource_taken',
  'stripe_account_taken',
  'stripe_project_mismatch',
  'secret_project_mismatch',
  'child_is_known_project',
]);

/**
 * Complete, idempotent provisioning for one FSG project (launcher or child).
 *
 * Outside provision dry-run, in order:
 *   AWS S3 / DynamoDB (gsi1) / IAM runtime role → Slyk tenant (ops-host managers) with
 *   credentials saved to Secrets Manager as produced → Stripe Express (Connect-pending
 *   tolerated) → shared Slyk webhooks (ensure-only) → runtime secrets → AWS hosting
 *   (Lambda + HTTP API + private S3 via CloudFront) → project webhooks + signing secrets.
 *
 * Every step must succeed for ok:true. Responses never include passwords, API keys,
 * or webhook signing secrets. Children get their own config, store, and secrets —
 * nothing project-scoped is copied from the launcher.
 */
export function createProvision({
  config,
  payments,
  fetchImpl,
  slykClient,
  stripe,
  awsClients = {},
  secretsClient,
  hostingClients = {},
  storeFactory,
}) {
  const sameProject = (p) => projectIdentity(p).key === projectIdentity(config.project).key;

  function awsPlan(project = config.project, { discovered } = {}) {
    return resolveAwsResources({
      project,
      configAws: sameProject(project) ? config.aws : {},
      discovered: discovered || {},
      accountId: config.aws.accountId || AWS_ACCOUNT_ID,
      region: config.aws.region || AWS_DEFAULT_REGION,
    });
  }

  function mailerPlan(pc = config) {
    const configured = Boolean(pc.mailer.url && pc.mailer.token);
    return {
      ok: configured,
      configured,
      service: 'fsg-mailer',
      url: pc.mailer.url || null,
      tokenConfigured: Boolean(pc.mailer.token),
      fromName: pc.mailer.fromName || pc.project,
      endpoints: { contact: '/api/contact', join: '/api/join', notify: '/api/notify' },
      notifyAuth: 'Authorization: Bearer <MAILER_TOKENS[project]>',
      note: 'Matches mrslyk/fsg-mailer. /api/notify requires Bearer. No Brevo.',
      ...(configured ? {} : { code: 'mailer_unconfigured', error: 'FSG_MAILER_URL and FSG_MAILER_TOKEN are required' }),
    };
  }

  function feeReport() {
    return {
      configuredBps: config.stripe.platformFeeBps,
      whenUnsetBps: PLATFORM_FEE_BPS_WHEN_UNSET,
      provisionPackBps: PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
      platformFeePercent: PLATFORM_FEE_BPS_WHEN_UNSET / 100,
      stipendSetupFeeCents: STIPEND_SETUP_FEE_CENTS,
      slykRaiseFeeBps: SLYK_RAISE_FEE_BPS,
      note: 'SlykPay platform fee default is 3% (300 bps) for this kit and every child it creates. Stipend $100 setup and SlykRaise 5% remain separate.',
    };
  }

  async function paymentsFor(pc, dryRun) {
    if (sameProject(pc.project) && payments) return payments;
    if (dryRun && !storeFactory) return null;
    const store = storeFactory ? await storeFactory(pc) : await createAwsStore(pc);
    return createPayments({ config: pc, store, stripe });
  }

  async function provisionProject({
    project = config.project,
    launcher = config.launcher || config.project,
    name,
    dryRun = config.provisionDryRun ?? config.dryRun,
    businessName,
    stripeEmail,
    existingStripeAccountId,
    isChild = false,
    existingBuckets = [],
    existingTables = [],
    discovered = null,
    hosting = {},
    requestedBy = null,
    callbackOrigins = [],
  } = {}) {
    const identity = projectIdentity(project);
    const found = discovered || discoverExistingResources({ project: identity.key, existingBuckets, existingTables });
    const disc = { bucket: found.bucket || undefined, table: found.table || undefined, iamUser: found.iamUser || undefined };
    const pc = sameProject(project) ? config : buildProjectConfig(config, identity.key, { launcher, discovered: disc });
    const secrets = createSecrets({ config: pc, secretsClient });
    const slyk = slykClient || createSlyk({ config: pc, fetchImpl });
    const failures = [];
    const fail = (step, res) => failures.push({ step, code: res?.code || `${step}_failed`, error: res?.error || res?.message || `${step} failed` });

    const aws = await provisionAwsResources(pc, {
      project: identity.key,
      dryRun,
      discovered: disc,
      claimProject: true,
      s3Client: awsClients.s3Client,
      ddbClient: awsClients.ddbClient,
      iamClient: awsClients.iamClient,
    });
    if (!aws.ok) {
      const bad = Object.values(aws.steps || {}).find((s) => s && s.ok === false) || aws;
      fail('aws', bad);
    }

    let domain;
    try {
      domain = await slyk.ensureDomain({
        project: identity.key,
        name: name || businessName || identity.name,
        dryRun,
        isChild,
        parent: isChild ? launcher : null,
        credentials: slykCredentialStore(secrets, identity.key, { runtimeSecretId: secrets.runtimeSecretIdFor(identity.key) }),
      });
    } catch (err) {
      domain = { ok: false, code: 'slyk_error', error: err.message };
    }
    if (!domain.ok) fail('slyk', domain);

    let stripeAccount = null;
    let projectPayments = null;
    try {
      projectPayments = await paymentsFor(pc, dryRun);
      if (!projectPayments) {
        stripeAccount = { dryRun: true, planned: 'express account on the platform' };
      } else if (pc.stripe.chargeMode === 'standalone') {
        stripeAccount = await projectPayments.ensureProjectAccount({ dryRun: false, expectedProject: identity.key });
      } else {
        stripeAccount = await projectPayments.ensureProjectAccount({
          dryRun,
          email: stripeEmail,
          businessName: businessName || name || identity.name || identity.key,
          existingStripeAccountId: isChild ? '' : existingStripeAccountId,
          expectedProject: identity.key,
        });
        if (!dryRun && stripeAccount?.dryRun) fail('stripe', { code: 'stripe_still_dry_run', error: 'Stripe account step ran as a dry run' });
        else if (!dryRun && !stripeAccount?.stripeAccountId && !stripeAccount?.pending) {
          fail('stripe', { code: 'stripe_account_missing', error: 'no Express account and not Connect-pending' });
        }
      }
    } catch (err) {
      stripeAccount = { ok: false, code: err.code, error: err.message };
      fail('stripe', stripeAccount);
    }

    const sharedWebhooks = await slyk.ensureSharedWebhooks({ dryRun, stripe: dryRun ? null : stripe });
    if (!sharedWebhooks.ok) fail('webhooks', sharedWebhooks);

    let runtimeSecrets = null;
    try {
      const existing = dryRun ? { values: {} } : await secrets.loadRuntimeSecrets({ project: identity.key });
      const have = existing.values || {};
      const fill = {
        STRIPE_SECRET_KEY: have.STRIPE_SECRET_KEY ? undefined : (config.stripe.secretKey || undefined),
        FSG_ADMIN_TOKEN: have.FSG_ADMIN_TOKEN ? undefined : randomBytes(32).toString('base64url'),
        FSG_MAILER_URL: have.FSG_MAILER_URL ? undefined : (config.mailer.url || undefined),
        FSG_MAILER_TOKEN: have.FSG_MAILER_TOKEN ? undefined : (config.mailer.token || undefined),
        // Stable per-tenant session secret so child Lambdas can sign their own cookies.
        OPTIMISM_SESSION_SECRET: have.OPTIMISM_SESSION_SECRET
          ? undefined
          : randomBytes(48).toString('base64url'),
      };
      const values = Object.fromEntries(Object.entries(fill).filter(([, v]) => v));
      const put = Object.keys(values).length
        ? await secrets.putRuntimeSecrets({ project: identity.key, values, dryRun })
        : { ok: true, action: 'reuse' };
      runtimeSecrets = { ok: put.ok, secretId: put.secretId || secrets.runtimeSecretIdFor(identity.key), added: Object.keys(values), dryRun: Boolean(dryRun) };
      if (!put.ok) fail('runtime_secrets', put);
    } catch (err) {
      runtimeSecrets = { ok: false, error: err.message };
      fail('runtime_secrets', runtimeSecrets);
    }

    let deployed = null;
    if (hosting === false) {
      deployed = { ok: false, code: 'hosting_missing', error: 'hosting was disabled for this launch' };
      if (!dryRun) fail('hosting', deployed);
    } else {
      try {
        const hostingConfig = {
          ...pc,
          aws: { ...pc.aws, bucket: pc.aws.bucket || aws.bucket, bucketRegion: pc.aws.bucketRegion || aws.bucketRegion },
        };
        deployed = await deployAwsHosting(hostingConfig, {
          project: identity.key,
          dryRun,
          mode: hosting.mode || 'hybrid',
          zipBuffer: hosting.zipBuffer || null,
          code: hosting.code || null,
          handler: hosting.handler,
          runtime: hosting.runtime,
          roleArn: aws.steps?.iamRole?.roleArn || null,
          lambdaClient: hostingClients.lambdaClient,
          apiClient: hostingClients.apiClient,
          cloudFrontClient: hostingClients.cloudFrontClient,
          s3Client: hostingClients.s3Client,
          waitOptions: hostingClients.waitOptions,
        });
      } catch (err) {
        deployed = { ok: false, code: 'hosting_failed', error: err.message };
      }
      if (!deployed.ok) fail('hosting', deployed);
    }

    // Persist CloudFront httpsUrl as FSG_PUBLIC_URL so launch callbacks and child rollups work.
    let publicUrl = null;
    if (!dryRun && deployed?.ok && deployed.httpsUrl) {
      publicUrl = normalizePublicUrl(deployed.httpsUrl);
      try {
        const putPublic = await secrets.putRuntimeSecrets({
          project: identity.key,
          values: { FSG_PUBLIC_URL: publicUrl },
          dryRun: false,
        });
        if (!putPublic.ok) fail('public_url', putPublic);
        else if (runtimeSecrets?.ok) {
          runtimeSecrets = {
            ...runtimeSecrets,
            added: [...new Set([...(runtimeSecrets.added || []), 'FSG_PUBLIC_URL'])],
            publicUrl,
          };
        }
      } catch (err) {
        fail('public_url', { ok: false, code: 'public_url_persist_failed', error: err.message });
      }
    } else if (dryRun && deployed?.ok) {
      publicUrl = normalizePublicUrl(deployed.httpsUrl || `https://${identity.key}.example`);
    }

    let projectWebhooks = null;
    if (pc.stripe.chargeMode === 'marketplace') {
      if (dryRun) {
        projectWebhooks = { ok: true, dryRun: true, planned: 'register after hosting URL is known' };
      } else if (deployed?.ok && deployed.httpsUrl && projectPayments) {
        try {
          const known = (await secrets.loadRuntimeSecrets({ project: identity.key })).values || {};
          projectWebhooks = await projectPayments.ensureProjectWebhooks({
            baseUrl: deployed.httpsUrl,
            dryRun: false,
            knownSecrets: known,
            saveSecrets: (values) => secrets.putRuntimeSecrets({ project: identity.key, values, dryRun: false }),
          });
        } catch (err) {
          projectWebhooks = { ok: false, code: 'project_webhooks_failed', error: err.message };
        }
        if (!projectWebhooks.ok) fail('project_webhooks', projectWebhooks);
      } else {
        projectWebhooks = { ok: false, code: 'webhook_url_unknown', error: 'hosting URL unavailable' };
        fail('project_webhooks', projectWebhooks);
      }
    }

    const mailer = mailerPlan(pc);
    if (!dryRun && !mailer.ok) fail('mailer', mailer);

    // Prefer the coin actually funded on the domain (cmv, l2e, nvl, …) over a name-derived default.
    const fundedAssetCode = domain?.rewards?.assetCode || '';
    if (fundedAssetCode) pc.slyk.rewardAssetCode = fundedAssetCode;
    const rewardAsset = rewardAssetFor({
      tenant: identity.tenant,
      name: identity.name,
      code: pc.slyk.rewardAssetCode,
      assetName: pc.slyk.rewardAssetName,
    });
    let incentives = {
      ok: true,
      dryRun: Boolean(dryRun),
      rewardAssetCode: rewardAsset.code,
      actions: Object.keys(DEFAULT_INCENTIVE_ACTIONS),
      note: 'Reward asset + share tasks come from slyk.ensureDomain; catalog/upside ledger live in the project store. Launch rewards settle on the launcher via authenticated child-complete.',
    };
    if (domain?.ok) {
      if (dryRun) {
        incentives = {
          ...incentives,
          planned: ['ensure_catalog', 'reward_asset', 'share_tasks', 'upside_ledger'],
          launchReward: isChild && requestedBy
            ? { planned: true, participantId: requestedBy, via: 'launcher_child_complete' }
            : null,
        };
      } else {
        let projectStore = null;
        let storeError = null;
        try {
          projectStore = storeFactory ? await storeFactory(pc) : await createAwsStore(pc);
        } catch (err) {
          storeError = err;
          projectStore = null;
        }
        if (!projectStore) {
          incentives = {
            ok: false,
            code: 'incentives_store_failed',
            error: storeError?.message || 'project store unavailable for incentives',
            rewardAssetCode: rewardAsset.code,
          };
          fail('incentives', incentives);
        } else {
          try {
            const inc = createIncentives({ config: pc, store: projectStore, fetchImpl });
            await inc.ensureCatalog();
            incentives = {
              ok: true,
              dryRun: false,
              rewardAssetCode: rewardAsset.code,
              catalog: true,
              actions: Object.keys(DEFAULT_INCENTIVE_ACTIONS),
              redeemableForCash: false,
              // Launch rewards are awarded on the launcher (API key + store) via
              // POST /fsg-child-complete or the direct admin provision path — not here.
              launchRewardPending: Boolean(isChild && requestedBy),
              launchRewardParticipantId: isChild && requestedBy ? requestedBy : null,
            };
          } catch (err) {
            incentives = {
              ok: false,
              code: 'incentives_failed',
              error: err.message,
              rewardAssetCode: rewardAsset.code,
            };
            fail('incentives', incentives);
          }
        }
      }
    }

    // Seed per-child rollup credential on the launcher + write remote rollup URL/token into the child.
    let upsideRollup = null;
    if (isChild) {
      try {
        const launcherKey = projectIdentity(launcher).key;
        const launcherPc = sameProject(launcherKey)
          ? config
          : buildProjectConfig(config, launcherKey, { launcher: launcherKey });
        const launcherSecrets = createSecrets({ config: launcherPc, secretsClient });
        const launcherRuntime = dryRun
          ? { values: {} }
          : await launcherSecrets.loadRuntimeSecrets({ project: launcherKey }).catch(() => ({ values: {} }));
        const launcherPublicUrl = resolveLauncherPublicUrl({
          publicUrl: launcherRuntime.values?.FSG_PUBLIC_URL || launcherPc.publicUrl || '',
          callbackOrigins,
        });
        const launcherStore = dryRun
          ? null
          : (storeFactory ? await storeFactory(launcherPc) : await createAwsStore(launcherPc));
        upsideRollup = await seedChildRollupCredentials({
          launcherStore,
          secrets,
          launcher: launcherKey,
          child: identity.key,
          launcherPublicUrl,
          callbackOrigins,
          dryRun,
        });
        if (!upsideRollup.ok) fail('upside_rollup', upsideRollup);
        else if (runtimeSecrets?.ok && !dryRun) {
          runtimeSecrets = {
            ...runtimeSecrets,
            added: [...new Set([
              ...(runtimeSecrets.added || []),
              'FSG_LAUNCHER_ROLLUP_URL',
              'FSG_LAUNCHER_URL',
              'FSG_UPSIDE_ROLLUP_TOKEN',
            ])],
          };
        }
        // Persist child_slyk on the launcher registry from the worker-written runtime secret.
        // (Private DDB). Optimism routes load child_slyk from here — never over HTTP.
        if (!dryRun && launcherStore) {
          const { MAIN_TENANT } = await import('./tenant.js');
          const childCreds = await secrets.loadSlykCredentials({ project: identity.key }).catch(() => null);
          const childRuntime = await secrets.loadRuntimeSecrets({ project: identity.key }).catch(() => ({ values: {} }));
          const funded =
            childRuntime.values?.FSG_SLYK_REWARD_ASSET_CODE
            || fundedAssetCode
            || rewardAsset.code;
          if (childCreds?.apiKey || childRuntime.values?.SLYK_API_KEY) {
            await launcherStore.putItem(MAIN_TENANT, 'child_slyk', identity.key, {
              project: identity.key,
              apiKey: childCreds?.apiKey || childRuntime.values.SLYK_API_KEY,
              apiKeyPresent: true,
              domainId: childCreds?.domainId || domain?.domain?.id || null,
              rewardAssetCode: funded,
              rewardAssetSymbol: String(funded).slice(0, 16).toUpperCase(),
              updatedAt: new Date().toISOString(),
            });
          }
          if (requestedBy) {
            await launcherStore.putItem(MAIN_TENANT, 'child_project', identity.key, {
              project: identity.key,
              launcherUserId: requestedBy,
              tenant: domain?.domain?.slug || identity.tenant,
              rewardAssetCode: funded,
              httpsUrl: deployed?.httpsUrl || publicUrl || null,
              updatedAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
            });
          }
        }
      } catch (err) {
        upsideRollup = { ok: false, code: 'upside_rollup_failed', error: err.message };
        fail('upside_rollup', upsideRollup);
      }
    }

    const ok = failures.length === 0;
    return {
      ok,
      dryRun: Boolean(dryRun),
      project: identity.key,
      tenant: domain?.domain?.slug || identity.tenant,
      launcher,
      isChild,
      ownerEmail: SLYK_OWNER_EMAIL,
      platformAccountId: config.stripe.platformAccountId || SLYKPAY_PLATFORM_ACCOUNT,
      chargeMode: pc.stripe.chargeMode,
      discovery: found,
      slyk: domain,
      aws,
      stripe: stripeAccount,
      sharedWebhooks,
      projectWebhooks,
      runtimeSecrets,
      hosting: deployed,
      httpsUrl: deployed?.httpsUrl || publicUrl || null,
      publicUrl: publicUrl || deployed?.httpsUrl || null,
      upsideRollup,
      mailer,
      fees: feeReport(),
      incentives,
      failures,
      ownershipConflict: failures.some((f) => OWNERSHIP_CODES.has(f.code)),
      features: {
        slykRaise: 'Requires approval',
        revenueShare: 'Requires approval',
        rewardCoinsRedeemable: false,
        netlifyDeployPreviews: false,
      },
      checkout: {
        liveOnPlatform: true,
        connectPending: Boolean(stripeAccount?.pending),
        note: 'Checkout charges the FSG platform account; shares transfer once the Express account can receive payouts.',
      },
      ...(ok ? {} : { code: 'provision_incomplete', error: 'One or more provisioning steps failed; retry is safe.' }),
    };
  }

  return {
    awsPlan,
    mailerPlan,
    feeReport,
    knownAwsResources: KNOWN_AWS_RESOURCES,
    shellProvisionProjects: SHELL_PROVISION_PROJECTS,
    discoverExistingResources,
    provisionProject,

    /** Direct child provisioning (ops-host worker). Lambdas use the launch queue instead. */
    async provisionChildProject({
      project,
      launcher = config.launcher || config.project,
      requestedBy = null,
      callbackOrigins = [],
      ...rest
    } = {}) {
      const valid = validateChildRequest({
        launcher,
        child: project,
        hosting: { mode: rest.hosting?.mode },
        existingStripeAccountId: rest.existingStripeAccountId,
      });
      if (!valid.ok) {
        const err = new Error(valid.error);
        err.status = valid.status;
        err.code = valid.code;
        throw err;
      }
      return provisionProject({
        ...rest,
        project: valid.child,
        launcher,
        isChild: true,
        existingStripeAccountId: '',
        requestedBy,
        callbackOrigins,
      });
    },
  };
}
