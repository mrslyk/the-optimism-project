import { slykSecretId, runtimeSecretId } from './config.js';
import { projectIdentity, resolveAwsResources } from './resources.js';

/**
 * Build a project's own config from a launcher/worker base config. Infrastructure
 * settings (region, manager URLs, platform Stripe key for account creation) carry over;
 * every project-scoped value is derived for the target project. The parent's Slyk API
 * key, owner password, Stripe project account, webhook secrets, and admin token are
 * never copied.
 */
export function buildProjectConfig(base, project, { launcher = base.launcher || base.project, discovered = {} } = {}) {
  const identity = projectIdentity(project);
  const same = identity.key === projectIdentity(base.project).key;
  const resources = resolveAwsResources({
    project: identity.key,
    configAws: same ? base.aws : {},
    discovered,
    accountId: base.aws.accountId,
    region: base.aws.region,
  });

  return {
    ...base,
    project: identity.key,
    identity,
    launcher,
    runtimeSecretId: runtimeSecretId(identity.key),
    aws: {
      ...base.aws,
      bucket: resources.bucket,
      bucketRegion: resources.bucketRegion,
      table: resources.table,
      roleName: resources.roleName,
      lambdaName: `fsg-${identity.awsSlug}`,
      apiName: `fsg-${identity.awsSlug}-http`,
      cloudFrontComment: `fsg-${identity.awsSlug}`,
    },
    slyk: {
      ...base.slyk,
      apiKey: '',
      ownerPassword: '',
      domainSlug: identity.tenant,
      secretId: slykSecretId(identity.key),
      rewardAssetCode: '',
      rewardAssetName: '',
      openExistingSignup: false,
    },
    stripe: {
      ...base.stripe,
      // Inherit launcher/platform fee (default 300 bps) on every child.
      platformFeeBps: base.stripe.platformFeeBps,
      projectAccountId: '',
      webhookSecret: '',
      connectWebhookSecret: '',
    },
    mailer: { ...base.mailer, fromName: identity.name || identity.key },
    adminToken: '',
  };
}
