import { FsgConfigError } from './config.js';
import { objectKey, pk, sk } from './tenant.js';

export class ConditionFailed extends Error {
  constructor(message = 'condition failed') {
    super(message);
    this.name = 'ConditionFailed';
    this.code = 'CONDITION_FAILED';
    this.status = 409;
  }
}

const now = () => new Date().toISOString();

function stripKeys(item) {
  if (!item) return null;
  const { pk: _pk, sk: _sk, ...rest } = item;
  return rest;
}

export function createMemoryStore() {
  const objects = new Map();
  const items = new Map();
  const itemKey = (p, s) => `${p}|${s}`;

  return {
    mode: 'memory',
    async putObject(tenant, path, body, { contentType = 'application/octet-stream' } = {}) {
      const key = objectKey(tenant, path);
      objects.set(key, { body: Buffer.from(body), contentType });
      return { key };
    },
    async getObject(tenant, path) {
      const o = objects.get(objectKey(tenant, path));
      return o ? { body: o.body, contentType: o.contentType } : null;
    },
    async listObjects(tenant, prefix = '') {
      const base = objectKey(tenant, prefix ? `${prefix.replace(/\/$/, '')}/x` : 'x').slice(0, -1);
      return [...objects.keys()].filter((k) => k.startsWith(base));
    },
    async presignUpload(tenant, path) {
      return { key: objectKey(tenant, path), url: `memory://${objectKey(tenant, path)}` };
    },
    async putItem(tenant, type, id, attrs, { ifAbsent = false } = {}) {
      const k = itemKey(pk(tenant), sk(type, id));
      if (ifAbsent && items.has(k)) throw new ConditionFailed(`${type} ${id} already exists`);
      const item = { ...attrs, pk: pk(tenant), sk: sk(type, id), tenant, type, id, updatedAt: now() };
      item.createdAt = items.get(k)?.createdAt || attrs.createdAt || item.updatedAt;
      items.set(k, item);
      return stripKeys(item);
    },
    async getItem(tenant, type, id) {
      return stripKeys(items.get(itemKey(pk(tenant), sk(type, id))));
    },
    async updateItem(tenant, type, id, patch, { expectStatus } = {}) {
      const k = itemKey(pk(tenant), sk(type, id));
      const cur = items.get(k);
      if (!cur) throw new ConditionFailed(`${type} ${id} not found`);
      if (expectStatus && cur.status !== expectStatus) {
        throw new ConditionFailed(`${type} ${id} is ${cur.status}, expected ${expectStatus}`);
      }
      const next = { ...cur, ...patch, updatedAt: now() };
      items.set(k, next);
      return stripKeys(next);
    },
    /** Atomically add to POOL.reservedCents when reserved + amount <= ceiling. */
    async reservePoolCents(tenant, amountCents, ceilingCents) {
      const k = itemKey(pk(tenant), sk('POOL', 'main'));
      const cur = items.get(k) || {
        pk: pk(tenant), sk: sk('POOL', 'main'), tenant, type: 'POOL', id: 'main', reservedCents: 0, createdAt: now(),
      };
      const reserved = Number(cur.reservedCents) || 0;
      if (reserved + amountCents > ceilingCents) {
        throw new ConditionFailed(`pool reserve ${reserved}+${amountCents} exceeds ${ceilingCents}`);
      }
      const next = { ...cur, reservedCents: reserved + amountCents, updatedAt: now() };
      items.set(k, next);
      return stripKeys(next);
    },
    async releasePoolCents(tenant, amountCents) {
      const k = itemKey(pk(tenant), sk('POOL', 'main'));
      const cur = items.get(k);
      if (!cur) return null;
      const reserved = Math.max(0, (Number(cur.reservedCents) || 0) - amountCents);
      const next = { ...cur, reservedCents: reserved, updatedAt: now() };
      items.set(k, next);
      return stripKeys(next);
    },
    async queryItems(tenant, type) {
      const p = pk(tenant);
      return [...items.values()].filter((i) => i.pk === p && i.type === type).map(stripKeys);
    },
    async queryIndex(gsi1pk, { limit = 100 } = {}) {
      return [...items.values()]
        .filter((i) => i.gsi1pk === gsi1pk)
        .sort((a, b) => String(a.gsi1sk).localeCompare(String(b.gsi1sk)))
        .slice(0, limit)
        .map(stripKeys);
    },
  };
}

export async function createAwsStore(config) {
  const { region, accessKeyId, secretAccessKey, bucket, table } = config.aws;
  const missing = [
    !bucket && 'FSG_S3_BUCKET',
    !table && 'FSG_DDB_TABLE',
  ].filter(Boolean);
  if (missing.length) throw new FsgConfigError(`AWS storage not configured: missing ${missing.join(', ')}`);

  const s3mod = await import('@aws-sdk/client-s3');
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const ddbmod = await import('@aws-sdk/lib-dynamodb');

  const clientOpts = { region };
  if (accessKeyId && secretAccessKey) {
    clientOpts.credentials = { accessKeyId, secretAccessKey };
  }
  const s3 = new s3mod.S3Client(clientOpts);
  const ddb = ddbmod.DynamoDBDocumentClient.from(new DynamoDBClient(clientOpts), {
    marshallOptions: { removeUndefinedValues: true },
  });

  const isConditional = (e) => e?.name === 'ConditionalCheckFailedException';

  return {
    mode: 'aws',
    async putObject(tenant, path, body, { contentType = 'application/octet-stream' } = {}) {
      const Key = objectKey(tenant, path);
      await s3.send(new s3mod.PutObjectCommand({ Bucket: bucket, Key, Body: body, ContentType: contentType }));
      return { key: Key };
    },
    async getObject(tenant, path) {
      try {
        const out = await s3.send(new s3mod.GetObjectCommand({ Bucket: bucket, Key: objectKey(tenant, path) }));
        return { body: Buffer.from(await out.Body.transformToByteArray()), contentType: out.ContentType };
      } catch (e) {
        if (e?.name === 'NoSuchKey') return null;
        throw e;
      }
    },
    async listObjects(tenant, prefix = '') {
      const Prefix = objectKey(tenant, prefix ? `${prefix.replace(/\/$/, '')}/x` : 'x').slice(0, -1);
      const keys = [];
      let ContinuationToken;
      do {
        const out = await s3.send(new s3mod.ListObjectsV2Command({ Bucket: bucket, Prefix, ContinuationToken }));
        for (const o of out.Contents || []) keys.push(o.Key);
        ContinuationToken = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (ContinuationToken);
      return keys;
    },
    async presignUpload(tenant, path, { contentType = 'application/octet-stream', expiresIn = 900 } = {}) {
      const Key = objectKey(tenant, path);
      const url = await getSignedUrl(
        s3,
        new s3mod.PutObjectCommand({ Bucket: bucket, Key, ContentType: contentType }),
        { expiresIn },
      );
      return { key: Key, url };
    },
    async putItem(tenant, type, id, attrs, { ifAbsent = false } = {}) {
      const ts = now();
      const Item = { createdAt: ts, ...attrs, pk: pk(tenant), sk: sk(type, id), tenant, type, id, updatedAt: ts };
      try {
        await ddb.send(new ddbmod.PutCommand({
          TableName: table,
          Item,
          ...(ifAbsent ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}),
        }));
      } catch (e) {
        if (isConditional(e)) throw new ConditionFailed(`${type} ${id} already exists`);
        throw e;
      }
      return stripKeys(Item);
    },
    async getItem(tenant, type, id) {
      const out = await ddb.send(new ddbmod.GetCommand({ TableName: table, Key: { pk: pk(tenant), sk: sk(type, id) } }));
      return stripKeys(out.Item);
    },
    async updateItem(tenant, type, id, patch, { expectStatus } = {}) {
      const fields = { ...patch, updatedAt: now() };
      const names = {};
      const values = {};
      const sets = Object.keys(fields).map((f, i) => {
        names[`#f${i}`] = f;
        values[`:v${i}`] = fields[f];
        return `#f${i} = :v${i}`;
      });
      let ConditionExpression = 'attribute_exists(pk)';
      if (expectStatus) {
        names['#status'] = 'status';
        values[':expect'] = expectStatus;
        ConditionExpression += ' AND #status = :expect';
      }
      try {
        const out = await ddb.send(new ddbmod.UpdateCommand({
          TableName: table,
          Key: { pk: pk(tenant), sk: sk(type, id) },
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        }));
        return stripKeys(out.Attributes);
      } catch (e) {
        if (isConditional(e)) throw new ConditionFailed(`${type} ${id} not in expected state`);
        throw e;
      }
    },
    async reservePoolCents(tenant, amountCents, ceilingCents) {
      const Key = { pk: pk(tenant), sk: sk('POOL', 'main') };
      const maxBefore = ceilingCents - amountCents;
      try {
        await ddb.send(new ddbmod.UpdateCommand({
          TableName: table,
          Key,
          UpdateExpression: 'SET reservedCents = if_not_exists(reservedCents, :z), #t = if_not_exists(#t, :pool), #i = if_not_exists(#i, :main), tenant = if_not_exists(tenant, :tenant), updatedAt = :ts',
          ExpressionAttributeNames: { '#t': 'type', '#i': 'id' },
          ExpressionAttributeValues: {
            ':z': 0, ':pool': 'POOL', ':main': 'main', ':tenant': tenant, ':ts': now(),
          },
        }));
        const out = await ddb.send(new ddbmod.UpdateCommand({
          TableName: table,
          Key,
          UpdateExpression: 'ADD reservedCents :amt SET updatedAt = :ts',
          ConditionExpression: 'reservedCents <= :maxBefore',
          ExpressionAttributeValues: {
            ':amt': amountCents,
            ':maxBefore': maxBefore,
            ':ts': now(),
          },
          ReturnValues: 'ALL_NEW',
        }));
        return stripKeys(out.Attributes);
      } catch (e) {
        if (isConditional(e)) throw new ConditionFailed(`pool reserve exceeds ${ceilingCents}`);
        throw e;
      }
    },
    async releasePoolCents(tenant, amountCents) {
      const Key = { pk: pk(tenant), sk: sk('POOL', 'main') };
      try {
        const out = await ddb.send(new ddbmod.UpdateCommand({
          TableName: table,
          Key,
          UpdateExpression: 'ADD reservedCents :neg SET updatedAt = :ts',
          ConditionExpression: 'attribute_exists(pk) AND reservedCents >= :amt',
          ExpressionAttributeValues: {
            ':neg': -amountCents,
            ':amt': amountCents,
            ':ts': now(),
          },
          ReturnValues: 'ALL_NEW',
        }));
        return stripKeys(out.Attributes);
      } catch (e) {
        if (isConditional(e)) {
          // Race: another release already reduced reservedCents — clamp without wiping concurrent reserves.
          const cur = await ddb.send(new ddbmod.GetCommand({ TableName: table, Key }));
          const reserved = Number(cur.Item?.reservedCents) || 0;
          if (reserved <= 0) return stripKeys(cur.Item);
          const out = await ddb.send(new ddbmod.UpdateCommand({
            TableName: table,
            Key,
            UpdateExpression: 'SET reservedCents = :z, updatedAt = :ts',
            ConditionExpression: 'reservedCents = :cur',
            ExpressionAttributeValues: { ':z': 0, ':cur': reserved, ':ts': now() },
            ReturnValues: 'ALL_NEW',
          }));
          return stripKeys(out.Attributes);
        }
        throw e;
      }
    },
    async queryItems(tenant, type) {
      const items = [];
      let ExclusiveStartKey;
      do {
        const out = await ddb.send(new ddbmod.QueryCommand({
          TableName: table,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
          ExpressionAttributeValues: { ':pk': pk(tenant), ':prefix': `${type}#` },
          ExclusiveStartKey,
        }));
        items.push(...(out.Items || []));
        ExclusiveStartKey = out.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return items.map(stripKeys);
    },
    async queryIndex(gsi1pk, { limit = 100 } = {}) {
      const out = await ddb.send(new ddbmod.QueryCommand({
        TableName: table,
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :g',
        ExpressionAttributeValues: { ':g': gsi1pk },
        Limit: limit,
      }));
      return (out.Items || []).map(stripKeys);
    },
  };
}

// A process can serve more than one configured product. Never let the first
// initialization choose the bucket/table (or memory records) for every product.
const stores = new WeakMap();

export async function getStore(config) {
  if (config.production && config.storeMode === 'memory') {
    throw new FsgConfigError('Memory storage is not allowed in a production runtime');
  }
  if (!stores.has(config)) {
    const pending = (config.storeMode === 'memory'
      ? Promise.resolve(createMemoryStore()) : createAwsStore(config))
      .catch(error => { stores.delete(config); throw error; });
    stores.set(config, pending);
  }
  return stores.get(config);
}
