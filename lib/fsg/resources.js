import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION } from './constants.js';

const A = AWS_ACCOUNT_ID;

/**
 * Registry of existing FSG projects. Each entry ties every identifier a project is
 * known by (catalog key, aliases, Slyk tenant slug) to the exact AWS resource names
 * that already exist, so the kit reuses them instead of inventing new names.
 *
 * - `tenant` is the Slyk domain slug (<tenant>.slyk.io) and the legacy
 *   `slyk/provisioner/<tenant>` secret path.
 * - `awsSlug` names the runtime role, Lambda, and secrets (`fsg/<awsSlug>/…`).
 * - `bucketRegion` overrides the account default for buckets created elsewhere.
 * - `excludedBuckets` are duplicates that must never be selected.
 */
export const FSG_PROJECTS = Object.freeze({
  fam: Object.freeze({
    name: 'FAM',
    aliases: [],
    tenant: 'fam',
    awsSlug: 'fam',
    bucket: `dfx-${A}-fam-store`,
    table: `dfx-${A}-fam-registry`,
    iamUser: 'fam-vault',
  }),
  'naval-quest': Object.freeze({
    name: 'Naval Quest',
    aliases: ['naval'],
    tenant: 'naval',
    awsSlug: 'naval-quest',
    bucket: `dfx-${A}-naval-store`,
    table: `dfx-${A}-naval-quest-registry`,
    iamUser: 'naval-vault',
    excludedBuckets: [`dfx-${A}-naval-quest-store`],
  }),
  decalog: Object.freeze({
    name: 'Ten Commandments Quest',
    aliases: ['ten-commandments-quest'],
    tenant: 'decalog',
    awsSlug: 'decalog',
    bucket: `dfx-${A}-decalog-store`,
    table: `dfx-${A}-decalog-registry`,
    iamUser: 'dfx-product-decalog',
  }),
  stipend: Object.freeze({
    name: 'Stipend',
    aliases: [],
    tenant: 'stipend',
    awsSlug: 'stipend',
    bucket: `dfx-${A}-stipend-store`,
    table: `dfx-${A}-stipend-registry`,
    iamUser: 'dfx-product-stipend',
  }),
  'vival-marin': Object.freeze({
    name: 'Vival Marin',
    aliases: [],
    tenant: 'vival-marin',
    awsSlug: 'vival-marin',
    bucket: 'vival-marin-orders',
    table: `dfx-${A}-vival-marin-registry`,
    iamUser: 'vival-runtime',
  }),
  'agent-upside': Object.freeze({
    name: 'AI Agent Upside Hubs',
    aliases: ['ai-agent-upside-hubs'],
    tenant: 'agent-upside',
    awsSlug: 'agent-upside',
    bucket: 'dfx-ai-agent-upside-hubs',
    bucketRegion: 'us-east-1',
    table: `dfx-${A}-agent-upside-registry`,
    iamUser: 'dfx-product-agent-upside',
    excludedBuckets: [`dfx-${A}-agent-upside-store`],
  }),
  ideaconomy: Object.freeze({
    name: 'Idea Launcher',
    aliases: ['idea-launcher'],
    tenant: 'ideaconomy',
    awsSlug: 'ideaconomy',
    bucket: `dfx-${A}-ideaconomy-store`,
    table: `dfx-${A}-ideaconomy-registry`,
    iamUser: 'dfx-product-ideaconomy',
  }),
  'network-state-quest': Object.freeze({
    name: 'Network State Quest',
    aliases: ['tns'],
    tenant: 'tns',
    awsSlug: 'network-state-quest',
  }),
  'minimum-viable-child': Object.freeze({
    name: 'Minimum Viable Child',
    aliases: ['wonder'],
    tenant: 'wonder',
    awsSlug: 'minimum-viable-child',
  }),
  'learn-to-earn': Object.freeze({
    name: 'Learn to Earn',
    aliases: ['learn'],
    tenant: 'learn',
    awsSlug: 'learn-to-earn',
  }),
  'beginning-of-infinity-quest': Object.freeze({
    name: 'Beginning of Infinity Quest',
    aliases: ['pax'],
    tenant: 'pax',
    awsSlug: 'beginning-of-infinity-quest',
  }),
  'optimism-project': Object.freeze({
    name: 'The Optimism Project',
    aliases: ['optimism', 'the-optimism-project'],
    tenant: 'optimism',
    awsSlug: 'optimism-project',
    bucket: `dfx-${A}-optimism-project-store`,
    table: `dfx-${A}-optimism-project-registry`,
    roleName: 'fsg-optimism-project-runtime',
  }),
  parsapol: Object.freeze({
    name: 'parsapol.com',
    aliases: ['parsapol-com'],
    tenant: 'parsapol',
    awsSlug: 'parsapol',
  }),
  'domain-economy-launcher': Object.freeze({
    name: 'Domain Economy Launcher',
    aliases: [],
    tenant: 'domain-economy-launcher',
    awsSlug: 'domain-economy-launcher',
  }),
});

/** Projects the original shell pack covered — not the full FSG portfolio. */
export const SHELL_PROVISION_PROJECTS = Object.freeze([
  'fam', 'naval-quest', 'decalog', 'stipend', 'vival-marin', 'agent-upside', 'ideaconomy',
]);

/** Back-compat view: catalog entries that have known AWS resource names. */
export const KNOWN_AWS_RESOURCES = Object.freeze(Object.fromEntries(
  Object.entries(FSG_PROJECTS)
    .filter(([, p]) => p.bucket || p.table)
    .map(([key, p]) => [key, Object.freeze({
      project: key,
      bucketCandidates: p.bucket ? [p.bucket] : [],
      tableCandidates: p.table ? [p.table] : [],
      iamUserCandidates: p.iamUser ? [p.iamUser] : [],
      bucketRegion: p.bucketRegion || null,
    })]),
));

function normalize(id) {
  return String(id || '').trim().toLowerCase().replace(/\.slyk\.io$/, '').replace(/[^a-z0-9-]+/g, '-');
}

/** Look up a project by catalog key, alias, or Slyk tenant slug. Returns null when unknown. */
export function findProject(identifier) {
  const id = normalize(identifier);
  if (!id) return null;
  for (const [key, p] of Object.entries(FSG_PROJECTS)) {
    if (key === id || p.tenant === id || p.awsSlug === id || p.aliases.includes(id)) {
      return { key, ...p };
    }
  }
  return null;
}

/** Canonical identity for any project identifier; unknown slugs map to themselves. */
export function projectIdentity(identifier) {
  const known = findProject(identifier);
  const slug = normalize(identifier);
  if (known) {
    return {
      key: known.key,
      name: known.name,
      tenant: known.tenant,
      awsSlug: known.awsSlug,
      known: true,
    };
  }
  return { key: slug, name: null, tenant: slug, awsSlug: slug, known: false };
}

export function roleNameFor(identifier) {
  const known = findProject(identifier);
  if (known?.roleName) return known.roleName;
  const slug = known?.awsSlug || normalize(identifier);
  return `fsg-${slug.slice(0, 40)}-runtime`;
}

/**
 * Resolve AWS resource names for a project without creating anything.
 * Prefer: explicit config → discovered existing → registry → derived default.
 */
export function resolveAwsResources({
  project,
  configAws = {},
  discovered = {},
  accountId = AWS_ACCOUNT_ID,
  region = AWS_DEFAULT_REGION,
} = {}) {
  const known = findProject(project);
  const slug = known?.awsSlug || normalize(project);
  const bucket = configAws.bucket || discovered.bucket || known?.bucket || `dfx-${accountId}-${slug}-store`;
  const table = configAws.table || discovered.table || known?.table || `dfx-${accountId}-${slug}-registry`;
  const iamUser = discovered.iamUser || known?.iamUser || `dfx-product-${slug}`;
  const bucketRegion = (bucket === known?.bucket && known?.bucketRegion) || region;

  return {
    project: known?.key || slug,
    awsSlug: slug,
    tenant: known?.tenant || slug,
    accountId,
    region,
    bucket,
    bucketRegion,
    table,
    iamUser,
    roleName: roleNameFor(project),
    reused: {
      bucket: Boolean(configAws.bucket || discovered.bucket || known?.bucket),
      table: Boolean(configAws.table || discovered.table || known?.table),
      fromCatalog: Boolean(known),
    },
    known: known ? KNOWN_AWS_RESOURCES[known.key] || null : null,
    bucketCandidates: [bucket],
    tableCandidates: [table],
    hosting: 'aws',
    noNetlifyDeployPreviews: true,
  };
}

/**
 * Pure discovery helper: from an existing inventory of bucket/table names, pick this
 * project's resources by exact name only. Never calls AWS and never substring-matches,
 * so duplicates such as dfx-…-naval-quest-store cannot win over the original bucket.
 */
export function discoverExistingResources({
  project,
  existingBuckets = [],
  existingTables = [],
  accountId = AWS_ACCOUNT_ID,
} = {}) {
  const known = findProject(project);
  const slug = known?.awsSlug || normalize(project);
  const buckets = new Set(existingBuckets.map(String));
  const tables = new Set(existingTables.map(String));
  const excluded = new Set(known?.excludedBuckets || []);

  const bucketWanted = known?.bucket || `dfx-${accountId}-${slug}-store`;
  const tableWanted = known?.table || `dfx-${accountId}-${slug}-registry`;
  const bucket = buckets.has(bucketWanted) && !excluded.has(bucketWanted) ? bucketWanted : null;
  const table = tables.has(tableWanted) ? tableWanted : null;

  return {
    project: known?.key || slug,
    bucket,
    table,
    iamUser: known?.iamUser || null,
    matched: Boolean(bucket || table),
  };
}
