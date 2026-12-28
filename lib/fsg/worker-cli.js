import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from './config.js';
import { DEFAULT_KUBECONFIG, slykServices } from './port-forward.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'provision', 'install-ops-worker.sh');

/** Keep in sync with ops-deploy.OPS_HOST_ROLE_NAME — inlined so --help needs no AWS modules. */
export const OPS_HOST_ROLE_NAME = 'ec2-cmvsite-ssm';

export const USAGE = `fsg-provision-worker — ops-host worker for the shared fsg-slyk-provision queue

  fsg-provision-worker deploy                 dry-run plan (no AWS SDK / npm install required)
  fsg-provision-worker deploy --apply         create queue+DLQ+jobs table, attach scoped IAM on
                                              ${OPS_HOST_ROLE_NAME}, then install + restart worker
  fsg-provision-worker deploy --apply --infra-only
                                              admin step only (no install); for CloudShell / admin creds
  fsg-provision-worker run                    long-poll the queue until SIGTERM
  fsg-provision-worker once                   receive and handle one batch
  fsg-provision-worker check                  print config; read queue attributes (read-only)
  fsg-provision-worker queue-plan             print the queue/DLQ/policy plan and worker IAM policy
  fsg-provision-worker register <launcher> <role-name> [flags] [<launcher> <role-name> [flags]]...
                                              flags: --artifact-bucket B  --callback-origin https://host
                                              Re-register preserves existing bucket and callback origins
                                              unless those flags are passed again.
  fsg-provision-worker fund-rewards <project> [--amount N] [--dry-run]
                                              Idempotently ensure the project's custom reward coin
                                              and fund the payer wallet (no emails; notifications off).

Prefer provision/deploy-ops-host.sh for the split admin (--infra) / ops-host (--worker) path.
run/once refuse to start unless FSG_PROVISION_DRY_RUN=0.
deploy defaults to dry-run; only --apply changes AWS.`;

function normalizeOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error(`callback origin must be https: ${value}`);
  return url.origin;
}

/**
 * Parse one or more launcher registrations:
 *   launcher role [--artifact-bucket B] [--callback-origin https://…] [launcher role …]
 * Flags apply to the launcher pair they follow. Missing flags mean "preserve on re-register".
 */
export function parseRegisterArgs(args) {
  const entries = [];
  let current = null;
  const flush = () => {
    if (!current) return;
    if (!current.launcher || !current.roleName) {
      throw new Error('each registration needs <launcher> <role-name>');
    }
    entries.push(current);
    current = null;
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--artifact-bucket') {
      if (!current) throw new Error('--artifact-bucket must follow a launcher role pair');
      current.artifactBucket = args[++i];
      current.artifactBucketProvided = true;
    } else if (a === '--callback-origin') {
      if (!current) throw new Error('--callback-origin must follow a launcher role pair');
      current.callbackOrigins = current.callbackOrigins || [];
      current.callbackOrigins.push(normalizeOrigin(args[++i]));
      current.callbackOriginsProvided = true;
    } else if (a.startsWith('--')) {
      throw new Error(`unknown flag: ${a}`);
    } else if (!current) {
      current = { launcher: a, roleName: null };
    } else if (!current.roleName) {
      current.roleName = a;
    } else {
      flush();
      current = { launcher: a, roleName: null };
    }
  }
  flush();
  if (!entries.length) throw new Error('usage: register <launcher> <role-name> […]');
  return entries;
}

async function getJobsStore(deps, config) {
  if (deps.jobs) return deps.jobs;
  const { createAwsJobsStore } = await import('./provision-jobs.js');
  return createAwsJobsStore({ table: config.queue.jobsTable, region: config.queue.region });
}

async function registerLaunchers({ entries, jobs, iamClient, out }) {
  const { GetRoleCommand } = await import('@aws-sdk/client-iam');
  const iam = iamClient || new (await import('@aws-sdk/client-iam')).IAMClient({ region: 'us-east-1' });
  const results = [];
  for (const entry of entries) {
    const { Role } = await iam.send(new GetRoleCommand({ RoleName: entry.roleName }));
    const registered = await jobs.registerLauncher({
      roleId: Role.RoleId,
      launcher: entry.launcher,
      roleArn: Role.Arn,
      ...(entry.artifactBucketProvided ? { artifactBucket: entry.artifactBucket } : {}),
      ...(entry.callbackOriginsProvided ? { callbackOrigins: entry.callbackOrigins } : {}),
    });
    results.push({
      registered: registered.launcher,
      roleArn: registered.roleArn,
      artifactBucket: registered.artifactBucket,
      callbackOrigins: registered.callbackOrigins,
      preserved: {
        artifactBucket: !entry.artifactBucketProvided,
        callbackOrigins: !entry.callbackOriginsProvided,
      },
    });
  }
  out.log(JSON.stringify(results.length === 1 ? results[0] : results, null, results.length === 1 ? 0 : 2));
  return 0;
}

async function runInstallAndStart({ env, out, deps }) {
  if (typeof deps.installAndStart === 'function') {
    return deps.installAndStart({ live: true });
  }
  if (!existsSync(INSTALL_SCRIPT)) {
    out.error(`install script not found: ${INSTALL_SCRIPT}`);
    return 1;
  }
  const result = spawnSync('bash', [INSTALL_SCRIPT, '--start', '--live'], {
    env: { ...process.env, ...env, DRY_RUN: '0' },
    stdio: 'inherit',
  });
  return result.status == null ? 1 : result.status;
}

/**
 * Entry point for bin/fsg-provision-worker.js. Returns an exit code; never throws for
 * usage errors. `deps` injects AWS clients and stores for tests.
 *
 * Heavy modules (provision, payments, AWS jobs store, ops-worker) are loaded lazily so
 * `deploy` / `queue-plan` / `--help` work from a fresh checkout without node_modules.
 */
export async function runWorkerCli({ argv = process.argv.slice(2), env = process.env, deps = {}, out = console } = {}) {
  const [command = 'run', ...rest] = argv;
  if (['-h', '--help', 'help'].includes(command)) {
    out.log(USAGE);
    return 0;
  }
  const config = loadConfig(env);

  if (command === 'deploy') {
    const apply = rest.includes('--apply');
    const infraOnly = rest.includes('--infra-only');
    const launcherRoleArns = [];
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--launcher-role-arn') launcherRoleArns.push(rest[++i]);
    }
    try {
      const deployOpsHost = deps.deployOpsHost
        || (await import('./ops-deploy.js')).deployOpsHost;
      const plan = await deployOpsHost({
        dryRun: !apply,
        region: config.queue.region,
        launcherRoleArns,
        sqsClient: deps.sqsClient,
        ddbClient: deps.ddbClient,
        iamClient: deps.iamClient,
        waitImpl: deps.waitImpl,
      });
      out.log(JSON.stringify(plan, null, 2));
      if (!plan.ok) return 1;
      if (!apply) return 0;
      if (infraOnly) return 0;
      return runInstallAndStart({ env, out, deps });
    } catch (err) {
      out.error(err.message);
      return 1;
    }
  }

  if (command === 'queue-plan') {
    const { ensureProvisionQueue, workerPolicy } = await import('./launch-queue.js');
    const plan = await ensureProvisionQueue({ dryRun: true, region: config.queue.region });
    out.log(JSON.stringify({
      queue: plan,
      workerPolicy: workerPolicy({ region: config.queue.region }),
      opsHostRole: OPS_HOST_ROLE_NAME,
    }, null, 2));
    return 0;
  }

  if (command === 'register') {
    let entries;
    try {
      entries = parseRegisterArgs(rest);
    } catch (err) {
      out.error(err.message);
      out.error(USAGE);
      return 2;
    }
    try {
      const jobs = await getJobsStore(deps, config);
      return await registerLaunchers({ entries, jobs, iamClient: deps.iamClient, out });
    } catch (err) {
      out.error(err.message);
      return 1;
    }
  }

  if (command === 'fund-rewards') {
    const project = rest.find((a) => !a.startsWith('--')) || config.project;
    const dryRun = rest.includes('--dry-run') || config.provisionDryRun;
    let amount = config.slyk.rewardFundAmount || '1000000';
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--amount') amount = String(rest[++i] || amount);
    }
    if (!project) {
      out.error('usage: fund-rewards <project> [--amount N] [--dry-run]');
      return 2;
    }
    try {
      const { withSlykPortForwards } = await import('./port-forward.js');
      const { createSlyk } = await import('./slyk.js');
      const { createSecrets, slykCredentialStore } = await import('./secrets.js');
      const portForward = deps.portForward || withSlykPortForwards;
      const result = await portForward(async (urls) => {
        // Rebuild config for the target project so secret ids don't stick to the worker's project.
        const runConfig = loadConfig({
          ...env,
          FSG_PROJECT: project,
          FSG_PROVISION_DRY_RUN: dryRun ? '1' : '0',
        });
        runConfig.slyk = {
          ...runConfig.slyk,
          ...urls,
          walletServiceUrl: urls.walletServiceUrl || config.slyk.walletServiceUrl || runConfig.slyk.walletServiceUrl,
          dashboardApiUrl: urls.dashboardApiUrl || config.slyk.dashboardApiUrl || runConfig.slyk.dashboardApiUrl,
          rewardOriginWalletId: config.slyk.rewardOriginWalletId || runConfig.slyk.rewardOriginWalletId,
          rewardFundAmount: amount,
          baseUrl: env.FSG_SLYK_API_URL || env.SLYK_API_URL || config.slyk.baseUrl || runConfig.slyk.baseUrl,
        };
        const secrets = deps.secretsFactory
          ? deps.secretsFactory(runConfig)
          : createSecrets({ config: runConfig, secretsClient: deps.secretsClient });
        // Load project API key before creating the Slyk client (config is closed over).
        const runtime = await secrets.loadRuntimeSecrets({ project }).catch(() => ({ values: {} }));
        if (runtime.values?.SLYK_API_KEY) runConfig.slyk.apiKey = runtime.values.SLYK_API_KEY;
        if (runtime.values?.FSG_SLYK_REWARD_ORIGIN_WALLET_ID) {
          runConfig.slyk.rewardOriginWalletId = runtime.values.FSG_SLYK_REWARD_ORIGIN_WALLET_ID;
        }
        if (runtime.values?.FSG_SLYK_REWARD_ASSET_CODE) {
          runConfig.slyk.rewardAssetCode = runtime.values.FSG_SLYK_REWARD_ASSET_CODE;
        }
        const slyk = deps.slykFactory
          ? deps.slykFactory(runConfig)
          : createSlyk({ config: runConfig, fetchImpl: deps.fetchImpl });
        return slyk.ensureRewardFunding({
          project,
          amount,
          dryRun,
          credentials: slykCredentialStore(secrets, project),
        });
      });
      out.log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    } catch (err) {
      out.error(err.message);
      return 1;
    }
  }

  if (command === 'check') {
    const kubeconfig = env.FSG_KUBECONFIG || DEFAULT_KUBECONFIG;
    const report = {
      queueUrl: config.queue.url,
      region: config.queue.region,
      jobsTable: config.queue.jobsTable,
      dryRun: config.provisionDryRun,
      stripeDryRun: config.stripeDryRun,
      opsHostRole: OPS_HOST_ROLE_NAME,
      kubeconfig,
      kubeconfigPresent: existsSync(kubeconfig),
      services: slykServices(env),
      stripeKeyPresent: Boolean(config.stripe.secretKey),
      stripePlatformSecretId: env.FSG_PLATFORM_STRIPE_SECRET_ID || 'fsg/platform/stripe',
      mailerUrlPresent: Boolean(config.mailer.url),
      mailerTokenPresent: Boolean(config.mailer.token),
      mailerPlatformSecretId: env.FSG_PLATFORM_MAILER_SECRET_ID || 'fsg/platform/mailer',
      note: 'run/once loads fsg/platform/stripe (required) and fsg/platform/mailer (optional) via the instance role; values are never printed',
    };
    try {
      const sqs = deps.sqsClient || new (await import('@aws-sdk/client-sqs')).SQSClient({ region: config.queue.region });
      const { GetQueueAttributesCommand } = await import('@aws-sdk/client-sqs');
      const attrs = await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: config.queue.url,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'RedrivePolicy'],
      }));
      report.queue = { ok: true, ...attrs.Attributes };
    } catch (err) {
      report.queue = { ok: false, error: err.message };
    }
    out.log(JSON.stringify(report, null, 2));
    return report.queue.ok && report.kubeconfigPresent ? 0 : 1;
  }

  if (command !== 'run' && command !== 'once') {
    out.error(USAGE);
    return 2;
  }
  if (config.provisionDryRun) {
    out.error('Refusing to poll: set FSG_PROVISION_DRY_RUN=0 once Tim approves live provisioning.');
    return 3;
  }

  const [{ createOpsWorker }, { createProvision }, { createStripeClient }, { applyPlatformSecretsToConfig }] = await Promise.all([
    import('./ops-worker.js'),
    import('./provision.js'),
    import('./payments.js'),
    import('./secrets.js'),
  ]);

  // Load + verify live SlykPay key (+ optional mailer). Never print secret values.
  // Exit 1 = transient (systemd restarts); exit 3 = permanent config (RestartPreventExitStatus).
  let platformSecrets;
  try {
    platformSecrets = deps.platformSecrets
      || await applyPlatformSecretsToConfig(config, {
        secretsClient: deps.secretsClient,
        stripeClient: deps.stripeVerifyClient,
        fetchImpl: deps.fetchImpl,
        env,
      });
  } catch (err) {
    out.error(`platform secrets: ${err.message}`);
    return 1;
  }
  if (!platformSecrets.ok || !config.stripe.secretKey) {
    out.error(platformSecrets.error || 'Live Stripe key missing (fsg/platform/stripe or STRIPE_SECRET_KEY)');
    return platformSecrets.transient ? 1 : 3;
  }
  out.log(JSON.stringify({
    platformSecrets: {
      stripe: {
        ok: true,
        secretId: platformSecrets.stripe?.secretId,
        accountId: config.stripe.platformAccountId,
        keyPresent: true,
        verified: Boolean(platformSecrets.stripe?.verified),
        fromEnv: Boolean(platformSecrets.stripe?.fromEnv),
        expressDryRun: false,
      },
      mailer: {
        ok: Boolean(config.mailer.url && config.mailer.token),
        secretId: platformSecrets.mailer?.secretId,
        urlPresent: Boolean(config.mailer.url),
        tokenPresent: Boolean(config.mailer.token),
        fromEnv: Boolean(platformSecrets.mailer?.fromEnv),
        ...(platformSecrets.mailer?.ok || platformSecrets.mailer?.fromEnv
          ? {}
          : { code: platformSecrets.mailer?.code, error: platformSecrets.mailer?.error }),
      },
    },
  }));

  const jobs = await getJobsStore(deps, config);
  let stripe;
  try {
    stripe = deps.stripe !== undefined ? deps.stripe : (config.stripe.secretKey ? await createStripeClient(config) : null);
  } catch (err) {
    out.error(`stripe client: ${err.message}`);
    return 1;
  }
  if (!stripe && deps.stripe === undefined) {
    out.error('Stripe client unavailable after loading the platform key');
    return 3;
  }
  const worker = createOpsWorker({
    config,
    jobs,
    sqsClient: deps.sqsClient,
    portForward: deps.portForward,
    slykFactory: deps.slykFactory,
    secretsFactory: deps.secretsFactory,
    storeFactory: deps.storeFactory,
    provisionFactory: deps.provisionFactory || ((runConfig) => createProvision({
      config: {
        ...runConfig,
        stripe: { ...runConfig.stripe, secretKey: config.stripe.secretKey, dryRun: false },
        stripeDryRun: false,
        mailer: { ...runConfig.mailer, url: config.mailer.url, token: config.mailer.token },
      },
      stripe,
    })),
    logger: out,
  });

  if (command === 'once') {
    out.log(JSON.stringify(await worker.pollOnce()));
    return 0;
  }
  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => controller.abort());
  await worker.run({ signal: deps.signal || controller.signal });
  return 0;
}
