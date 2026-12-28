// Sub-tenant ids become S3 prefixes and DynamoDB partition keys, so they are restricted to slugs.
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ID = /^[A-Za-z0-9_.:@-]{1,128}$/;

export const MAIN_TENANT = 'main';

export function assertTenant(tenant) {
  if (typeof tenant !== 'string' || !SLUG.test(tenant)) {
    const err = new Error(`invalid tenant id: ${JSON.stringify(tenant)}`);
    err.status = 400;
    throw err;
  }
  return tenant;
}

export function assertId(id, label = 'id') {
  if (typeof id !== 'string' || !ID.test(id)) {
    const err = new Error(`invalid ${label}: ${JSON.stringify(id)}`);
    err.status = 400;
    throw err;
  }
  return id;
}

export function objectKey(tenant, path) {
  assertTenant(tenant);
  const clean = String(path || '').replace(/^\/+/, '');
  if (!clean || clean.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    const err = new Error(`invalid object path: ${JSON.stringify(path)}`);
    err.status = 400;
    throw err;
  }
  return `tenants/${tenant}/${clean}`;
}

export const pk = (tenant) => `T#${assertTenant(tenant)}`;
export const sk = (type, id) => `${type}#${assertId(id, `${type.toLowerCase()} id`)}`;
