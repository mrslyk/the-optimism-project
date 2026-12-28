import { PROVISION_JOBS_TABLE } from './constants.js';

/**
 * Provisioning job state in the shared jobs table (pk/sk + gsi1):
 *
 *   T#<launcher>      JOB#<child>      job status, readable/writable by that launcher only
 *                                       (IAM dynamodb:LeadingKeys = T#<launcher>)
 *   CHILD#<child>     CLAIM            global first-launcher-wins claim (worker only)
 *   LAUNCHER          ROLE#<roleId>    registry: SQS SenderId role id → launcher (worker only)
 */
export const jobKey = (launcher, child) => ({ pk: `T#${launcher}`, sk: `JOB#${child}` });
const claimKey = (child) => ({ pk: `CHILD#${child}`, sk: 'CLAIM' });
const launcherKey = (roleId) => ({ pk: 'LAUNCHER', sk: `ROLE#${roleId}` });

export class JobConflict extends Error {
  constructor(message = 'conditional check failed') {
    super(message);
    this.name = 'JobConflict';
  }
}

export function createMemoryJobsStore() {
  const rows = new Map();
  const k = ({ pk, sk }) => `${pk}|${sk}`;
  const get = (key) => (rows.has(k(key)) ? { ...rows.get(k(key)) } : null);
  return {
    mode: 'memory',
    rows,
    async getJob(launcher, child) { return get(jobKey(launcher, child)); },
    async putJob(job, { ifAbsent = false } = {}) {
      const key = jobKey(job.launcher, job.child);
      if (ifAbsent && rows.has(k(key))) throw new JobConflict();
      rows.set(k(key), { ...key, ...job });
      return { ...key, ...job };
    },
    async updateJob(launcher, child, patch, { expectStatus } = {}) {
      const key = jobKey(launcher, child);
      const cur = rows.get(k(key));
      if (!cur || (expectStatus && ![].concat(expectStatus).includes(cur.status))) throw new JobConflict();
      const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
      rows.set(k(key), next);
      return { ...next };
    },
    async claimChild(child, launcher) {
      const key = claimKey(child);
      const cur = rows.get(k(key));
      if (cur && cur.launcher !== launcher) return { ok: false, owner: cur.launcher };
      if (!cur) rows.set(k(key), { ...key, child, launcher, claimedAt: new Date().toISOString() });
      return { ok: true, owner: launcher, existing: Boolean(cur) };
    },
    async getClaim(child) { return get(claimKey(child)); },
    async registerLauncher(entry) {
      return putLauncher(rows, k, get, entry);
    },
    async getLauncherByRoleId(roleId) { return roleId ? get(launcherKey(roleId)) : null; },
  };
}

/**
 * Merge a launcher registry row. Artifact bucket and callback origins are preserved on
 * re-register unless the caller explicitly replaces them (pass artifactBucket / callbackOrigins).
 * Passing callbackOrigins: undefined keeps the existing list; passing [] clears it.
 */
export function mergeLauncherRegistration(existing, {
  roleId,
  launcher,
  roleArn,
  artifactBucket,
  callbackOrigins,
} = {}) {
  const keepBucket = artifactBucket === undefined;
  const keepOrigins = callbackOrigins === undefined;
  return {
    roleId,
    launcher,
    roleArn,
    artifactBucket: keepBucket ? (existing?.artifactBucket ?? null) : artifactBucket,
    callbackOrigins: keepOrigins ? (existing?.callbackOrigins || []) : [...callbackOrigins],
    updatedAt: new Date().toISOString(),
    ...(existing?.createdAt ? { createdAt: existing.createdAt } : { createdAt: new Date().toISOString() }),
  };
}

function putLauncher(rows, k, get, entry) {
  const key = launcherKey(entry.roleId);
  const merged = mergeLauncherRegistration(get(key), entry);
  rows.set(k(key), { ...key, ...merged });
  return { ...key, ...merged };
}

export async function createAwsJobsStore({ table = PROVISION_JOBS_TABLE, region, docClient } = {}) {
  const lib = await import('@aws-sdk/lib-dynamodb');
  let doc = docClient;
  if (!doc) {
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    doc = lib.DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }
  const conditional = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err?.name === 'ConditionalCheckFailedException') throw new JobConflict();
      throw err;
    }
  };
  const getRow = async (Key) => (await doc.send(new lib.GetCommand({ TableName: table, Key, ConsistentRead: true }))).Item || null;

  return {
    mode: 'aws',
    async getJob(launcher, child) { return getRow(jobKey(launcher, child)); },
    async putJob(job, { ifAbsent = false } = {}) {
      const Item = { ...jobKey(job.launcher, job.child), ...job };
      await conditional(() => doc.send(new lib.PutCommand({
        TableName: table,
        Item,
        ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}),
      })));
      return Item;
    },
    async updateJob(launcher, child, patch, { expectStatus } = {}) {
      const fields = { ...patch, updatedAt: new Date().toISOString() };
      const names = {};
      const values = {};
      const sets = Object.entries(fields).map(([key, v], i) => {
        names[`#f${i}`] = key;
        values[`:v${i}`] = v;
        return `#f${i} = :v${i}`;
      });
      let ConditionExpression = 'attribute_exists(pk)';
      if (expectStatus) {
        names['#status'] = 'status';
        const allowed = [].concat(expectStatus);
        allowed.forEach((s, i) => { values[`:e${i}`] = s; });
        ConditionExpression += ` AND #status IN (${allowed.map((_, i) => `:e${i}`).join(', ')})`;
      }
      const out = await conditional(() => doc.send(new lib.UpdateCommand({
        TableName: table,
        Key: jobKey(launcher, child),
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      })));
      return out.Attributes;
    },
    async claimChild(child, launcher) {
      try {
        await conditional(() => doc.send(new lib.PutCommand({
          TableName: table,
          Item: { ...claimKey(child), child, launcher, claimedAt: new Date().toISOString(), gsi1pk: `LAUNCHER#${launcher}`, gsi1sk: child },
          ConditionExpression: 'attribute_not_exists(pk) OR launcher = :l',
          ExpressionAttributeValues: { ':l': launcher },
        })));
        return { ok: true, owner: launcher };
      } catch (err) {
        if (!(err instanceof JobConflict)) throw err;
        const cur = await getRow(claimKey(child));
        return { ok: false, owner: cur?.launcher || null };
      }
    },
    async getClaim(child) { return getRow(claimKey(child)); },
    async registerLauncher(entry) {
      const key = launcherKey(entry.roleId);
      const existing = await getRow(key);
      const merged = mergeLauncherRegistration(existing, entry);
      const Item = { ...key, ...merged };
      await doc.send(new lib.PutCommand({ TableName: table, Item }));
      return Item;
    },
    async getLauncherByRoleId(roleId) { return roleId ? getRow(launcherKey(roleId)) : null; },
  };
}
