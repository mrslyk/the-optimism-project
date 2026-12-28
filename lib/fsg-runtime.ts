/**
 * Optimism bridge over vendored fsg-kit @63dc6fe (marketplace SlykPay + shared provision queue).
 * Production target: AWS us-west-2 — private S3, CloudFront, Lambda, API Gateway.
 * Credentials live in Secrets Manager; Lambda uses role credentials (no long-lived IAM user keys).
 * Child launches enqueue to fsg-slyk-provision; the ops-host worker provisions.
 * Slyk tenant: optimism.slyk.io (slug `optimism`), owned by tim@slyk.io.
 * AWS project slug: optimism-project (store/registry/role).
 */
import {
  createFsg,
  createMemoryStore,
  MAIN_TENANT as KIT_MAIN,
  FsgConfigError,
} from './fsg/index.js';

export const MAIN_TENANT: string = KIT_MAIN || 'main';
export const OPTIMISM_PROJECT = 'optimism-project';
export const OPTIMISM_SLYK_DOMAIN = 'optimism';
export const OPTIMISM_RUNTIME_ROLE = 'fsg-optimism-project-runtime';
export const OPTIMISM_S3_BUCKET = 'dfx-543135316866-optimism-project-store';
export const OPTIMISM_DDB_TABLE = 'dfx-543135316866-optimism-project-registry';
export const OPTIMISM_SITE_BUCKET = 'dfx-543135316866-optimism-project-site';

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function envRecord(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    FSG_PROJECT: OPTIMISM_PROJECT,
    FSG_LAUNCHER: OPTIMISM_PROJECT,
    FSG_HOSTING: process.env.FSG_HOSTING || 'aws',
    FSG_SLYK_DOMAIN_SLUG: process.env.FSG_SLYK_DOMAIN_SLUG || OPTIMISM_SLYK_DOMAIN,
    FSG_SLYK_OWNER_EMAIL: process.env.FSG_SLYK_OWNER_EMAIL || 'tim@slyk.io',
    FSG_STRIPE_PLATFORM_ACCOUNT: process.env.FSG_STRIPE_PLATFORM_ACCOUNT || 'acct_1FUya9IaVtodKh2s',
    FSG_STRIPE_PROVIDER: process.env.FSG_STRIPE_PROVIDER || 'slykpay',
    FSG_AWS_REGION: process.env.FSG_AWS_REGION || 'us-west-2',
    FSG_AWS_ACCOUNT_ID: process.env.FSG_AWS_ACCOUNT_ID || '543135316866',
    FSG_S3_BUCKET: process.env.FSG_S3_BUCKET || OPTIMISM_S3_BUCKET,
    FSG_DDB_TABLE: process.env.FSG_DDB_TABLE || OPTIMISM_DDB_TABLE,
    FSG_SITE_BUCKET: process.env.FSG_SITE_BUCKET || OPTIMISM_SITE_BUCKET,
    // Funded launcher coin (shared worker persists the same key on children).
    FSG_SLYK_REWARD_ASSET_CODE:
      process.env.FSG_SLYK_REWARD_ASSET_CODE
      || process.env.SLYK_REWARD_ASSET_CODE
      || process.env.OPTIMISM_REWARD_ASSET
      || 'optimism',
    // FSG_PROVISION_QUEUE_URL comes from Lambda env / secrets (explicit).
    // On Lambda, createFsg enables the launch queue via onLambda even without the env var;
    // the kit default URL still points at fsg-slyk-provision.
    ...Object.fromEntries(
      Object.entries(process.env).filter(([, v]) => typeof v === 'string'),
    ),
    ...extra,
  };
}

let cached: Promise<any> | null = null;

function webhookSecretsSig() {
  return `${process.env.STRIPE_WEBHOOK_SECRET || ''}|${process.env.STRIPE_CONNECT_WEBHOOK_SECRET || ''}`;
}

export function setFsgForTests(fsg: unknown) {
  cached = fsg ? Promise.resolve(fsg) : null;
  if (fsg) process.env.__FSG_WEBHOOK_SIG = webhookSecretsSig();
  else delete process.env.__FSG_WEBHOOK_SIG;
}

async function ensureSecretsLoaded() {
  if (process.env.FSG_STORE === 'memory' || process.env.NODE_ENV === 'test') return;
  if (
    !process.env.FSG_SECRETS_ARN
    && !process.env.FSG_SECRETS_MANAGER_ARN
    && !process.env.FSG_SECRETS_NAME
    && !process.env.FSG_RUNTIME_SECRET_ID
  ) {
    return;
  }
  const { ensureRuntimeSecrets } = await import('./load-runtime-secrets.js');
  await ensureRuntimeSecrets();
}

/** True when this Lambda is the optimism-project launcher (not a hosted child). */
export function isLauncherHost() {
  const project = String(process.env.FSG_PROJECT || OPTIMISM_PROJECT).trim().toLowerCase();
  const launcher = String(process.env.FSG_LAUNCHER || project).trim().toLowerCase();
  return project === OPTIMISM_PROJECT || project === launcher || project === OPTIMISM_SLYK_DOMAIN;
}

/** Slyk / session tenant for this host. */
export function hostProjectSlug() {
  const slug = String(process.env.FSG_SLYK_DOMAIN_SLUG || '').trim().toLowerCase();
  if (slug) return slug;
  const project = String(process.env.FSG_PROJECT || '').trim().toLowerCase();
  if (project && project !== OPTIMISM_PROJECT) return project;
  return OPTIMISM_SLYK_DOMAIN;
}

export async function optimismFsg(opts: { memory?: boolean; env?: Record<string, string | undefined> } = {}) {
  if (opts.memory) {
    return createFsg({
      env: {
        ...envRecord(opts.env),
        FSG_STORE: 'memory',
        FSG_HOSTING: 'test',
        NODE_ENV: 'test',
      },
      store: createMemoryStore(),
    });
  }
  await ensureSecretsLoaded();
  // Rebuild when platform or Connect webhook secrets appear or change after cold start.
  const webhookSig = webhookSecretsSig();
  if (
    cached
    && process.env.NODE_ENV !== 'test'
    && webhookSig
    && process.env.__FSG_WEBHOOK_SIG !== webhookSig
  ) {
    cached = null;
  }
  if (!cached) {
    cached = createFsg({ env: envRecord(opts.env) })
      .then((fsg) => {
        process.env.__FSG_WEBHOOK_SIG = webhookSig;
        return fsg;
      })
      .catch((err) => {
        cached = null;
        throw err;
      });
  }
  return cached;
}

export function fsgFailure(e: unknown) {
  if (e instanceof HttpError) {
    return Response.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status });
  }
  const err = e as {
    status?: number;
    message?: string;
    code?: string;
    featureStatus?: string;
    name?: string;
    connectSetupUrl?: string;
  };
  if (err?.name === 'FsgConfigError' || err?.status === 503 || e instanceof FsgConfigError) {
    return Response.json(
      { error: err.message || 'Payment configuration unavailable', code: err.code || 'fsg_config' },
      { status: 503 },
    );
  }
  if (typeof err?.status === 'number' && err.status >= 400 && err.status < 600) {
    return Response.json(
      {
        error: err.message || 'Request failed',
        code: err.code,
        status: err.featureStatus,
        ...(err.connectSetupUrl ? { connectSetupUrl: err.connectSetupUrl } : {}),
      },
      { status: err.status },
    );
  }
  console.error('Optimism FSG request failed', err?.message || e);
  return Response.json({ error: 'Service temporarily unavailable.' }, { status: 503 });
}

export function readBearer(req: Request) {
  const raw = req.headers.get('authorization') || '';
  const m = raw.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export async function requireAdmin(req: Request) {
  const fsg = await optimismFsg();
  const token = fsg.config.adminToken;
  if (!token || readBearer(req) !== token) throw new HttpError(401, 'Admin token required.');
  return fsg;
}

/**
 * Public origin for checkout return URLs.
 * On AWS, prefer the deployed CloudFront domain — never optimism.slyk.io, and never the
 * baked Netlify fallback when FSG_CLOUDFRONT_DOMAIN is set at runtime.
 */
export function siteOrigin(req?: Request) {
  const cf = process.env.FSG_CLOUDFRONT_DOMAIN || process.env.CLOUDFRONT_DOMAIN;
  if (cf) {
    const host = String(cf).replace(/^https?:\/\//, '').replace(/\/$/, '');
    return `https://${host}`;
  }
  const pub = process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '');
  const awsHosting = String(process.env.FSG_HOSTING || '').startsWith('aws');
  if (pub && !(awsHosting && /optimism-project\.netlify\.app$/i.test(pub))) {
    return pub;
  }
  if (process.env.URL) return String(process.env.URL).replace(/\/$/, '');
  if (req) return new URL(req.url).origin;
  return 'https://optimism-project.netlify.app';
}
