import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './config.js';

/**
 * Known existing AWS resources that the shared kit must reuse instead of inventing
 * new names. Outside dry-run, fsg-kit create-or-reuses via AWS SDK using these names
 * (or FSG_S3_BUCKET / FSG_DDB_TABLE / discovered inventory) — never deletes or renames.
 *
 * AI Agent Upside Hubs already uses bucket `dfx-ai-agent-upside-hubs` (not the
 * dfx-543…-agent-upside-store name the older shell script suggested).
 *
 * The Optimism Project AWS slug is `optimism-project` (store/registry/role).
 * Slyk tenant remains `optimism` / optimism.slyk.io.
 */
export const KNOWN_AWS_RESOURCES = Object.freeze({
  fam: Object.freeze({
    project: 'fam',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-fam-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-fam-registry`],
    iamUserCandidates: ['fam-vault'],
  }),
  'naval-quest': Object.freeze({
    project: 'naval-quest',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-naval-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-naval-quest-registry`],
    iamUserCandidates: ['naval-vault'],
  }),
  decalog: Object.freeze({
    project: 'decalog',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-decalog-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-decalog-registry`],
    iamUserCandidates: ['dfx-product-decalog'],
  }),
  stipend: Object.freeze({
    project: 'stipend',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-stipend-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-stipend-registry`],
    iamUserCandidates: ['dfx-product-stipend'],
  }),
  'vival-marin': Object.freeze({
    project: 'vival-marin',
    bucketCandidates: ['vival-marin-orders'],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-vival-marin-registry`],
    iamUserCandidates: ['vival-runtime'],
  }),
  'agent-upside': Object.freeze({
    project: 'agent-upside',
    // Existing live bucket — must be reused. Do not create dfx-*-agent-upside-store.
    bucketCandidates: ['dfx-ai-agent-upside-hubs', `dfx-${AWS_ACCOUNT_ID}-agent-upside-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-agent-upside-registry`],
    iamUserCandidates: ['dfx-product-agent-upside'],
  }),
  ideaconomy: Object.freeze({
    project: 'ideaconomy',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-ideaconomy-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-ideaconomy-registry`],
    iamUserCandidates: ['dfx-product-ideaconomy'],
  }),
  'optimism-project': Object.freeze({
    project: 'optimism-project',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-registry`],
    iamUserCandidates: ['dfx-product-optimism-project'],
    runtimeRole: 'fsg-optimism-project-runtime',
    siteBucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-site`],
    slykDomain: 'optimism',
  }),
  // Alias kept so older env FSG_PROJECT=optimism still resolves the live resources.
  optimism: Object.freeze({
    project: 'optimism-project',
    bucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-store`],
    tableCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-registry`],
    iamUserCandidates: ['dfx-product-optimism-project'],
    runtimeRole: 'fsg-optimism-project-runtime',
    siteBucketCandidates: [`dfx-${AWS_ACCOUNT_ID}-optimism-project-site`],
    slykDomain: 'optimism',
  }),
});

/** Projects the shell pack historically covered — not the full FSG portfolio. */
export const SHELL_PROVISION_PROJECTS = Object.freeze(Object.keys(KNOWN_AWS_RESOURCES));

/**
 * Resolve AWS resource names for a project without creating anything.
 * Prefer: explicit config → discovered existing → known catalog first candidate.
 */
export function resolveAwsResources({
  project,
  configAws = {},
  discovered = {},
  accountId = AWS_ACCOUNT_ID,
  region = AWS_DEFAULT_REGION,
} = {}) {
  const known = KNOWN_AWS_RESOURCES[project] || null;
  const bucket =
    configAws.bucket
    || discovered.bucket
    || known?.bucketCandidates?.[0]
    || `dfx-${accountId}-${project}-store`;
  const table =
    configAws.table
    || discovered.table
    || known?.tableCandidates?.[0]
    || `dfx-${accountId}-${project}-registry`;
  const iamUser =
    discovered.iamUser
    || known?.iamUserCandidates?.[0]
    || `dfx-product-${project}`;

  const reused = {
    bucket: Boolean(configAws.bucket || discovered.bucket || (known && known.bucketCandidates[0] === bucket)),
    table: Boolean(configAws.table || discovered.table || (known && known.tableCandidates?.[0] === table)),
    fromCatalog: Boolean(known),
  };

  return {
    project: known?.project || project,
    accountId,
    region,
    bucket,
    table,
    iamUser,
    runtimeRole: known?.runtimeRole || `fsg-${String(known?.project || project).replace(/[^a-z0-9-]+/gi, '-').slice(0, 40)}-runtime`,
    reused,
    known,
    bucketCandidates: known?.bucketCandidates || [bucket],
    tableCandidates: known?.tableCandidates || [table],
    hosting: 'aws',
    noNetlifyDeployPreviews: true,
    note: known
      ? 'Reuse catalogued or configured resources; create missing ones when dryRun=false.'
      : 'Project not in shell pack catalog — pass FSG_S3_BUCKET / FSG_DDB_TABLE or discovered names to reuse; kit creates missing ones when dryRun=false.',
  };
}

/**
 * Pure discovery helper: given a list of existing bucket/table names (from an external
 * inventory Tim already has), pick the ones that belong to this project. Never calls AWS.
 */
export function discoverExistingResources({ project, existingBuckets = [], existingTables = [] } = {}) {
  const known = KNOWN_AWS_RESOURCES[project];
  const buckets = existingBuckets.map(String);
  const tables = existingTables.map(String);
  const slug = known?.project || project;
  const bucket =
    (known?.bucketCandidates || []).find((b) => buckets.includes(b))
    || buckets.find((b) => b.includes(slug) || b.includes(String(project).replace(/-/g, '')))
    || null;
  const table =
    (known?.tableCandidates || []).find((t) => tables.includes(t))
    || tables.find((t) => t.includes(slug) || t.includes(project))
    || null;
  return {
    project: slug,
    bucket,
    table,
    iamUser: known?.iamUserCandidates?.[0] || null,
    runtimeRole: known?.runtimeRole || null,
    matched: Boolean(bucket || table),
  };
}
