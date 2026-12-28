import {
  AWS_ACCOUNT_ID,
  AWS_DEFAULT_REGION,
  PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
  PLATFORM_FEE_BPS_WHEN_UNSET,
  SLYK_OWNER_EMAIL,
  SLYKPAY_PLATFORM_ACCOUNT,
  SLYK_RAISE_FEE_BPS,
} from './config.js';
import {
  KNOWN_AWS_RESOURCES,
  SHELL_PROVISION_PROJECTS,
  discoverExistingResources,
  resolveAwsResources,
} from './resources.js';
import { createSlyk } from './slyk.js';

/**
 * Complete, idempotent provisioning for one FSG project (launcher or child).
 *
 * Defaults to dry-run. Outside dry-run, creates or reuses:
 *   - private S3 bucket + on-demand DynamoDB + least-privilege IAM (AWS us-west-2)
 *   - Slyk tenant via cluster-internal fs-saas-manager (ops-host sequence)
 *   - Stripe Express account under SlykPay + ensure-only shared webhooks
 *   - fsg-mailer / SES email configuration check
 *
 * Safe to retry after partial failure. Returns ok:false (and HTTP 502 from handler)
 * if any required step did not succeed. Never deletes shared Slyk webhooks.
 * Never sends setup/confirm/invite/notification emails during Slyk create.
 */
export function createProvision({
  config,
  payments,
  fetchImpl,
  slykClient,
  stripe,
  store,
  awsClients = {},
}) {
  const slyk = slykClient || createSlyk({ config, fetchImpl });

  function awsPlan(project = config.project, { discovered } = {}) {
    return resolveAwsResources({
      project,
      configAws: project === config.project ? config.aws : {},
      discovered: discovered || {},
      accountId: config.aws.accountId || AWS_ACCOUNT_ID,
      region: config.aws.region || AWS_DEFAULT_REGION,
    });
  }

  function mailerPlan() {
    const configured = Boolean(
      config.mailer.url
      || (config.mailer.fromEmail && (config.mailer.ses?.accessKeyId || config.aws.accessKeyId)),
    );
    return {
      ok: configured,
      configured,
      service: 'fsg-mailer',
      url: config.mailer.url || null,
      tokenConfigured: Boolean(config.mailer.token),
      fromEmail: config.mailer.fromEmail || null,
      fromName: config.mailer.fromName || config.project,
      sesRegion: config.mailer.ses?.region || AWS_DEFAULT_REGION,
      endpoints: {
        contact: '/api/contact',
        join: '/api/join',
        notify: '/api/notify',
      },
      notifyAuth: 'Authorization: Bearer <MAILER_TOKENS[project]>',
      note: 'Matches mrslyk/fsg-mailer. /api/notify requires Bearer. No Brevo. No /send or /contacts.',
      ...(configured
        ? {}
        : {
            error: 'FSG_MAILER_URL (or SES from+credentials) required for project email',
            code: 'mailer_unconfigured',
          }),
    };
  }

  function feeReport() {
    return {
      configuredBps: config.stripe.platformFeeBps,
      whenUnsetBps: PLATFORM_FEE_BPS_WHEN_UNSET,
      provisionPackBps: PLATFORM_FEE_BPS_IN_PROVISION_PACKS,
      slykPayPlatformFeeBps: PLATFORM_FEE_BPS_WHEN_UNSET,
      slykRaiseFeeBps: SLYK_RAISE_FEE_BPS,
      note: 'SlykPay marketplace platform fee is 3% (300 bps) for this launcher and every child project. SlykRaise remains 5% of a raise (Requires approval) and is separate.',
    };
  }

  return {
    slyk,
    awsPlan,
    mailerPlan,
    feeReport,
    knownAwsResources: KNOWN_AWS_RESOURCES,
    shellProvisionProjects: SHELL_PROVISION_PROJECTS,
    discoverExistingResources,

    /**
     * Plan (dryRun) or apply provision for a project. Always discovers/reuses first.
     * Pass existingBuckets/existingTables from an external inventory so the plan binds to
     * real resources (e.g. agent-upside → dfx-ai-agent-upside-hubs).
     *
     * When dryRun=false, performs real create-or-reuse via AWS SDK, saas-manager, and Stripe.
     */
    async provisionProject({
      project = config.project,
      launcher = config.launcher || config.project,
      name,
      dryRun = config.dryRun,
      businessName,
      stripeEmail,
      existingStripeAccountId,
      childOf = null,
      launcherUserId = null,
      existingBuckets = [],
      existingTables = [],
      discovered = null,
      s3Client = awsClients.s3Client,
      ddbClient = awsClients.ddbClient,
      iamClient = awsClients.iamClient,
    } = {}) {
      const found = discovered || discoverExistingResources({
        project,
        existingBuckets,
        existingTables,
      });
      const mailer = mailerPlan();
      const fees = feeReport();
      const failures = [];

      const { provisionAwsResources } = await import('./aws-provision.js');
      const aws = await provisionAwsResources(config, {
        project,
        dryRun,
        discovered: {
          bucket: found.bucket || undefined,
          table: found.table || undefined,
          iamUser: found.iamUser || undefined,
        },
        s3Client,
        ddbClient,
        iamClient,
      });
      if (!aws.ok) failures.push({ step: 'aws', error: aws.error || 'aws_failed' });

      const domain = await slyk.ensureDomain({
        // Slyk tenant slug may differ from AWS project slug (optimism vs optimism-project).
        // Children use their own project slug as the Slyk domain.
        slug: childOf ? project : (config.slyk.domainSlug || project),
        name: name || businessName || (childOf ? project : (config.slyk.domainSlug || project)),
        dryRun,
        // Always mint a per-tenant apikey for children so incentives can create tasks on that Slyk.
        mintApiKey: true,
        forceMintApiKey: Boolean(childOf),
      });
      if (!domain.ok) failures.push({ step: 'slyk', error: domain.error || domain.code || 'slyk_failed' });

      let stripeAccount = null;
      try {
        if (config.stripe.chargeMode === 'standalone') {
          stripeAccount = await payments.ensureProjectAccount({ dryRun: false });
        } else {
          stripeAccount = await payments.ensureProjectAccount({
            dryRun,
            email: stripeEmail,
            businessName: businessName || name || project,
            existingStripeAccountId,
          });
        }
        if (stripeAccount?.dryRun && !dryRun) {
          failures.push({ step: 'stripe', error: 'stripe_still_dry_run' });
        }
        if (!stripeAccount?.stripeAccountId && !stripeAccount?.dryRun && !dryRun) {
          failures.push({ step: 'stripe', error: 'stripe_account_missing' });
        }
      } catch (err) {
        stripeAccount = { ok: false, error: err.message, code: err.code };
        failures.push({ step: 'stripe', error: err.message });
      }

      const webhooks = await slyk.ensureSharedWebhooks({
        dryRun,
        stripe: dryRun ? null : stripe,
      });
      if (!webhooks.ok) failures.push({ step: 'webhooks', error: webhooks.error || webhooks.code || 'webhooks_failed' });

      if (!dryRun && !mailer.ok) {
        failures.push({ step: 'mailer', error: mailer.error || 'mailer_unconfigured' });
      }

      const inShellPack = SHELL_PROVISION_PROJECTS.includes(project);

      // Auto-wire FAM-style incentives (reward asset, tasks, referrals, upside) for launcher + children.
      // Child tasks must be created with that child's own Slyk apikey — never the parent key alone.
      let incentives = null;
      if (store) {
        try {
          const { ensureProjectIncentives } = await import('../incentives/ensure.js');
          const { createSlykApiClient } = await import('../slyk-client.js');
          const { MAIN_TENANT } = await import('./tenant.js');
          const isLauncher = !childOf;
          let slykApi = null;
          const childKey = domain?.apiKey || null;
          const launcherKey = config.slyk.apiKey || null;
          const keyForTenant = isLauncher ? (childKey || launcherKey) : childKey;
          if (!dryRun && keyForTenant) {
            slykApi = createSlykApiClient({ apiKey: keyForTenant });
          }
          incentives = await ensureProjectIncentives({
            store,
            project,
            isLauncher,
            launcherTenant: MAIN_TENANT,
            launcherUserId: childOf ? launcherUserId : null,
            dryRun: Boolean(dryRun),
            slykApi,
          });
          // Persist child Slyk apikey server-side only (registry is private). Never return it over HTTP.
          if (!dryRun && !isLauncher && childKey && store) {
            await store.putItem(MAIN_TENANT, 'child_slyk', String(project), {
              project,
              apiKey: childKey,
              apiKeyPresent: true,
              domainId: domain?.domain?.id || domain?.id || null,
              rewardAssetCode: incentives?.rewardAsset?.code || null,
              rewardAssetSymbol: incentives?.rewardAsset?.symbol || null,
              updatedAt: new Date().toISOString(),
            });
          }
        } catch (err) {
          incentives = { ok: false, error: err.message, code: err.code };
          if (!dryRun) failures.push({ step: 'incentives', error: err.message, code: err.code });
        }
      }

      // Never return raw Slyk apiKey / ownerPassword — persist server-side above; HTTP uses publicProvisionResult.
      const slykPublic = domain
        ? (() => {
            const { apiKey: _k, ownerPassword: _p, password: _pw, ...rest } = domain;
            return {
              ...rest,
              apiKeyPresent: Boolean(domain.apiKeyPresent || domain.apiKey),
            };
          })()
        : domain;

      return {
        ok: failures.length === 0,
        dryRun: Boolean(dryRun),
        project,
        launcher,
        childOf,
        ownerEmail: SLYK_OWNER_EMAIL,
        platformAccountId: config.stripe.platformAccountId || SLYKPAY_PLATFORM_ACCOUNT,
        chargeMode: config.stripe.chargeMode,
        discovery: found,
        slyk: slykPublic,
        aws,
        stripe: stripeAccount,
        mailer,
        webhooks,
        fees,
        incentives,
        failures,
        coverage: {
          inShellPack,
          shellPackProjects: SHELL_PROVISION_PROJECTS,
          note: inShellPack
            ? 'Listed in provision/fsg-provision-aws.sh; still reuse existing names when present.'
            : 'Not covered by the shell pack — reuse discovered/configured resources; kit creates missing AWS/Slyk when dryRun=false.',
        },
        features: {
          slykRaise: 'Requires approval',
          revenueShare: 'Requires approval',
          rewardCoinsRedeemable: false,
          netlifyDeployPreviews: false,
          tasks: true,
          rewards: true,
          referralRewards: true,
          upsideTracking: true,
        },
        envHints: {
          FSG_PROJECT: project,
          FSG_LAUNCHER: launcher,
          FSG_HOSTING: 'aws',
          FSG_AWS_REGION: aws.region,
          FSG_S3_BUCKET: aws.bucket,
          FSG_DDB_TABLE: aws.table,
          FSG_PLATFORM_FEE_BPS: String(
            Number.isFinite(config.stripe.platformFeeBps)
              ? config.stripe.platformFeeBps
              : PLATFORM_FEE_BPS_WHEN_UNSET,
          ),
          FSG_STRIPE_PLATFORM_ACCOUNT: config.stripe.platformAccountId || SLYKPAY_PLATFORM_ACCOUNT,
          FSG_STRIPE_PROVIDER: config.stripe.provider,
          FSG_SLYK_OWNER_EMAIL: SLYK_OWNER_EMAIL,
          FSG_SAAS_MANAGER_URL: config.slyk.saasManagerUrl || '',
          FSG_SETTING_MANAGER_URL: config.slyk.settingManagerUrl || '',
          FSG_MAILER_URL: config.mailer.url || '',
          FSG_MAILER_TOKEN: config.mailer.token ? '(set)' : '',
          FSG_PROVISION_DRY_RUN: dryRun ? '1' : '0',
          OPTIMISM_REWARD_ASSET: incentives?.rewardAsset?.code || incentives?.planned?.rewardAsset?.code || '',
          OPTIMISM_REWARD_SYMBOL: incentives?.rewardAsset?.symbol || incentives?.planned?.rewardAsset?.symbol || '',
        },
        ...(failures.length === 0
          ? {}
          : {
              error: 'One or more provisioning steps failed; retry is safe (create-or-reuse).',
              code: 'provision_incomplete',
            }),
      };
    },

    /** Plan/apply a child project launched by a parent launcher — same discover/reuse flow. */
    async provisionChildProject({
      project,
      name,
      dryRun = config.dryRun,
      businessName,
      existingStripeAccountId,
      personKey,
      launcherUserId = null,
      existingBuckets = [],
      existingTables = [],
      s3Client,
      ddbClient,
      iamClient,
    } = {}) {
      if (!project) {
        const err = new Error('child project slug required');
        err.status = 400;
        err.code = 'bad_request';
        throw err;
      }
      const result = await this.provisionProject({
        project,
        launcher: config.launcher || config.project,
        name,
        dryRun,
        businessName,
        existingStripeAccountId,
        childOf: config.project,
        launcherUserId,
        existingBuckets,
        existingTables,
        s3Client,
        ddbClient,
        iamClient,
      });
      return {
        ...result,
        personKey: personKey || null,
        note: 'Child projects get their own Slyk tenant + Express account, reward asset, tasks, referral rewards, and upside tracking; reuse AWS/Slyk when they already exist. A person paid across projects can reuse one Express via existingStripeAccountId/personKey.',
      };
    },
  };
}
