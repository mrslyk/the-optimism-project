/**
 * Strip secrets from provision results before returning them over HTTP.
 * Never expose Slyk apiKey, ownerPassword, or raw mailer tokens to browsers.
 */

function publicDomain(domain) {
  if (!domain || typeof domain !== 'object') return domain;
  const {
    apiKey: _apiKey,
    ownerPassword: _ownerPassword,
    password: _password,
    ...rest
  } = domain;
  return {
    ...rest,
    apiKeyPresent: Boolean(domain.apiKeyPresent || domain.apiKey),
  };
}

function publicSlyk(slyk) {
  if (!slyk || typeof slyk !== 'object') return slyk;
  return publicDomain(slyk);
}

function publicStripe(stripe) {
  if (!stripe || typeof stripe !== 'object') return stripe;
  const {
    secretKey: _sk,
    apiKey: _ak,
    ...rest
  } = stripe;
  return rest;
}

function publicMailer(mailer) {
  if (!mailer || typeof mailer !== 'object') return mailer;
  return {
    ok: mailer.ok,
    dryRun: mailer.dryRun,
    endpoints: mailer.endpoints,
    error: mailer.error,
    code: mailer.code,
  };
}

function publicEnvHints(hints) {
  if (!hints || typeof hints !== 'object') return hints;
  const out = { ...hints };
  if (out.FSG_MAILER_TOKEN && out.FSG_MAILER_TOKEN !== '(set)' && out.FSG_MAILER_TOKEN !== '') {
    out.FSG_MAILER_TOKEN = '(set)';
  }
  delete out.SLYK_API_KEY;
  delete out.FSG_SLYK_API_KEY;
  delete out.OPTIMISM_SESSION_SECRET;
  return out;
}

/**
 * Allowlisted provision payload safe for signed-in end users.
 */
export function publicProvisionResult(result) {
  if (!result || typeof result !== 'object') return result;
  return {
    ok: result.ok,
    dryRun: result.dryRun,
    project: result.project,
    launcher: result.launcher,
    childOf: result.childOf,
    ownerEmail: result.ownerEmail,
    platformAccountId: result.platformAccountId,
    chargeMode: result.chargeMode,
    discovery: result.discovery,
    slyk: publicSlyk(result.slyk),
    aws: result.aws
      ? {
          bucket: result.aws.bucket,
          table: result.aws.table,
          region: result.aws.region,
          roleName: result.aws.roleName,
          steps: result.aws.steps,
          dryRun: result.aws.dryRun,
          ok: result.aws.ok,
        }
      : result.aws,
    stripe: publicStripe(result.stripe),
    mailer: publicMailer(result.mailer),
    webhooks: result.webhooks
      ? {
          ok: result.webhooks.ok,
          dryRun: result.webhooks.dryRun,
          action: result.webhooks.action,
          note: result.webhooks.note,
          created: Array.isArray(result.webhooks.created) ? [] : result.webhooks.created,
        }
      : result.webhooks,
    fees: result.fees,
    incentives: result.incentives
      ? {
          ok: result.incentives.ok,
          dryRun: result.incentives.dryRun,
          tenant: result.incentives.tenant,
          rewardAsset: result.incentives.rewardAsset,
          tasks: result.incentives.tasks,
          referral: result.incentives.referral,
          upside: result.incentives.upside,
          features: result.incentives.features,
          slykTasks: result.incentives.slykTasks
            ? {
                skipped: result.incentives.slykTasks.skipped,
                reason: result.incentives.slykTasks.reason,
                created: (result.incentives.slykTasks.created || []).map((t) => ({
                  code: t.code,
                  id: t.id,
                })),
                existing: (result.incentives.slykTasks.existing || []).map((t) => ({
                  code: t.code,
                  id: t.id,
                })),
              }
            : result.incentives.slykTasks,
          economy: result.incentives.economy,
          planned: result.incentives.planned,
          error: result.incentives.error,
          code: result.incentives.code,
        }
      : result.incentives,
    failures: result.failures,
    coverage: result.coverage,
    features: result.features,
    envHints: publicEnvHints(result.envHints),
    error: result.error,
    code: result.code,
  };
}
