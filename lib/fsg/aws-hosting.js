import { createHash } from 'node:crypto';
import { AWS_ACCOUNT_ID, AWS_DEFAULT_REGION, PLATFORM_FEE_BPS_IN_PROVISION_PACKS } from './constants.js';
import { slykSecretId, runtimeSecretId } from './config.js';
import { projectIdentity, roleNameFor } from './resources.js';

// AWS managed CloudFront policies.
export const CF_CACHING_DISABLED = '4135ea2d-6df8-44a3-9df3-4b5a84be39ad';
export const CF_CACHING_OPTIMIZED = '658327ea-f89d-4fab-a63d-7e88639e58f6';
// Forwards every viewer header (Stripe-Signature, Authorization, cookies, query) except Host.
export const CF_ORIGIN_ALL_VIEWER_EXCEPT_HOST = 'b689b0a8-53d0-40ab-baf2-68738e2966ac';

export const STATIC_PREFIX = 'public';
const DEFAULT_STATIC_PATHS = ['/assets/*', '/static/*', '/_next/static/*', '/favicon.ico'];
const ALL_METHODS = ['GET', 'HEAD', 'OPTIONS', 'PUT', 'POST', 'PATCH', 'DELETE'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll until the function is Active and no update is in progress. Lambda rejects
 * UpdateFunctionConfiguration while a code update is still InProgress.
 */
export async function waitForLambdaReady(lambda, FunctionName, {
  GetFunctionConfigurationCommand,
  attempts = 60,
  delayMs = 2000,
  sleepImpl = sleep,
} = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const cfg = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName }));
    const state = cfg?.State || 'Active';
    const update = cfg?.LastUpdateStatus || 'Successful';
    if (state === 'Failed' || update === 'Failed') {
      throw new Error(`Lambda ${FunctionName} update failed: ${cfg?.StateReason || cfg?.LastUpdateStatusReason || 'unknown'}`);
    }
    if (state === 'Active' && update !== 'InProgress') return cfg;
    await sleepImpl(delayMs);
  }
  throw new Error(`Lambda ${FunctionName} did not become ready`);
}

/** Exported for tests — deploy always stamps FSG_PLATFORM_FEE_BPS=300 (overwrites stale 500). */
export function lambdaEnv(config, project, existing = {}, { publicUrl } = {}) {
  // Always write the approved 3% (300 bps). Overwrites stale pack values such as 500.
  // Stipend $100 setup and SlykRaise 5% are separate constants — not this Lambda env fee.
  const url = String(publicUrl || existing.FSG_PUBLIC_URL || config.publicUrl || '').replace(/\/$/, '');
  return {
    ...existing,
    FSG_PROJECT: project,
    FSG_LAUNCHER: config.launcher || project,
    FSG_HOSTING: 'aws',
    FSG_STORE: 'aws',
    NODE_ENV: 'production',
    FSG_S3_BUCKET: config.aws.bucket || '',
    FSG_DDB_TABLE: config.aws.table || '',
    FSG_SLYK_SECRET_ID: config.slyk.secretId || slykSecretId(project),
    FSG_RUNTIME_SECRET_ID: config.runtimeSecretId || runtimeSecretId(project),
    FSG_PLATFORM_FEE_BPS: String(PLATFORM_FEE_BPS_IN_PROVISION_PACKS),
    // Project Lambdas never live-provision: child launches go through the SQS worker.
    FSG_PROVISION_DRY_RUN: '1',
    ...(url ? { FSG_PUBLIC_URL: url } : {}),
    // Stamp the funded custom coin so grants match the master-wallet float (cmv, l2e, nvl, …).
    ...(config.slyk?.rewardAssetCode
      ? { FSG_SLYK_REWARD_ASSET_CODE: String(config.slyk.rewardAssetCode).toLowerCase() }
      : {}),
    ...(config.slyk?.rewardOriginWalletId
      ? { FSG_SLYK_REWARD_ORIGIN_WALLET_ID: config.slyk.rewardOriginWalletId }
      : {}),
  };
}

function bucketPolicyWithCloudFront(existingPolicy, { bucket, distributionArn }) {
  const doc = existingPolicy ? JSON.parse(existingPolicy) : { Version: '2012-10-17', Statement: [] };
  const sid = 'FsgCloudFrontReadPublic';
  const statement = {
    Sid: sid,
    Effect: 'Allow',
    Principal: { Service: 'cloudfront.amazonaws.com' },
    Action: 's3:GetObject',
    Resource: `arn:aws:s3:::${bucket}/${STATIC_PREFIX}/*`,
    Condition: { StringEquals: { 'AWS:SourceArn': distributionArn } },
  };
  doc.Statement = [...(doc.Statement || []).filter((s) => s.Sid !== sid), statement];
  return JSON.stringify(doc);
}

function apiOrigin(apiHost) {
  return {
    Id: 'fsg-api',
    DomainName: apiHost,
    OriginPath: '',
    CustomHeaders: { Quantity: 0 },
    CustomOriginConfig: {
      HTTPPort: 80,
      HTTPSPort: 443,
      OriginProtocolPolicy: 'https-only',
      OriginSslProtocols: { Quantity: 1, Items: ['TLSv1.2'] },
    },
  };
}

function s3Origin(bucketHost, oacId) {
  return {
    Id: 'fsg-static',
    DomainName: bucketHost,
    OriginPath: `/${STATIC_PREFIX}`,
    CustomHeaders: { Quantity: 0 },
    S3OriginConfig: { OriginAccessIdentity: '' },
    OriginAccessControlId: oacId,
  };
}

function apiBehavior() {
  return {
    TargetOriginId: 'fsg-api',
    ViewerProtocolPolicy: 'redirect-to-https',
    AllowedMethods: {
      Quantity: ALL_METHODS.length,
      Items: ALL_METHODS,
      CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
    },
    CachePolicyId: CF_CACHING_DISABLED,
    OriginRequestPolicyId: CF_ORIGIN_ALL_VIEWER_EXCEPT_HOST,
    Compress: true,
  };
}

function staticBehavior(pathPattern) {
  return {
    ...(pathPattern ? { PathPattern: pathPattern } : {}),
    TargetOriginId: 'fsg-static',
    ViewerProtocolPolicy: 'redirect-to-https',
    AllowedMethods: {
      Quantity: 2,
      Items: ['GET', 'HEAD'],
      CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
    },
    CachePolicyId: CF_CACHING_OPTIMIZED,
    Compress: true,
  };
}

/** Build the managed parts of a distribution config for static, ssr, or hybrid mode. */
export function distributionLayout({ mode, apiHost, bucketHost, oacId, staticPaths = DEFAULT_STATIC_PATHS }) {
  const origins = [];
  if (mode !== 'static') origins.push(apiOrigin(apiHost));
  if (mode !== 'ssr') origins.push(s3Origin(bucketHost, oacId));
  const cacheBehaviors = mode === 'hybrid' ? staticPaths.map((p) => staticBehavior(p)) : [];
  return {
    Origins: { Quantity: origins.length, Items: origins },
    DefaultCacheBehavior: mode === 'static' ? staticBehavior() : apiBehavior(),
    CacheBehaviors: { Quantity: cacheBehaviors.length, ...(cacheBehaviors.length ? { Items: cacheBehaviors } : {}) },
    DefaultRootObject: mode === 'static' ? 'index.html' : '',
  };
}

/**
 * Idempotent AWS hosting for one FSG project (launcher or child). `config` must be that
 * project's own config — use buildProjectConfig() for children, never the launcher's.
 *
 *   mode 'ssr'    Lambda + HTTP API behind CloudFront
 *   mode 'static' private S3 (public/ prefix) via CloudFront OAC
 *   mode 'hybrid' (default) both: static paths from S3, everything else to the Lambda
 *
 * Lambda code comes from `zipBuffer` or `code: { s3Bucket, s3Key }`. Missing code for a
 * Lambda that doesn't exist yet is a failure, never a silent success. Never deletes
 * CloudFront distributions; updates only distributions this kit tagged by comment.
 */
export async function deployAwsHosting(config, {
  project = config.project,
  dryRun = config.provisionDryRun,
  mode = 'hybrid',
  zipBuffer = null,
  code = null,
  handler = 'index.handler',
  runtime = 'nodejs20.x',
  roleArn = null,
  staticPaths = DEFAULT_STATIC_PATHS,
  lambdaClient,
  apiClient,
  cloudFrontClient,
  s3Client,
  waitOptions = {},
} = {}) {
  const identity = projectIdentity(project);
  const region = config.aws.region || AWS_DEFAULT_REGION;
  const accountId = config.aws.accountId || AWS_ACCOUNT_ID;
  const bucket = config.aws.bucket;
  const bucketRegion = config.aws.bucketRegion || region;
  const functionName = config.aws.lambdaName || `fsg-${identity.awsSlug}`;
  const apiName = config.aws.apiName || `fsg-${identity.awsSlug}-http`;
  const comment = config.aws.cloudFrontComment || `fsg-${identity.awsSlug}`;
  const oacName = `fsg-${identity.awsSlug}-oac`.slice(0, 64);
  const steps = {};
  const result = { ok: true, dryRun: Boolean(dryRun), project: identity.key, mode, region, functionName, apiName, steps };
  const failWith = (step, error) => {
    steps[step] = { ok: false, error };
    return { ...result, ok: false, error, code: 'hosting_failed' };
  };

  if (!['ssr', 'static', 'hybrid'].includes(mode)) return failWith('mode', `unknown hosting mode ${mode}`);
  if (mode !== 'ssr' && !bucket) return failWith('s3', 'project bucket required for static hosting');

  if (dryRun) {
    result.planned = {
      lambda: mode === 'static' ? null : { functionName, runtime, handler, role: roleArn || roleNameFor(project) },
      apiGateway: mode === 'static' ? null : { name: apiName, routes: ['ANY /{proxy+}', 'ANY /'] },
      s3Static: mode === 'ssr' ? null : { bucket, prefix: `${STATIC_PREFIX}/`, access: 'CloudFront OAC only' },
      cloudFront: { comment, viewerProtocolPolicy: 'redirect-to-https', forwardsStripeSignature: mode !== 'static' },
    };
    return result;
  }

  // Offline / unit-test hosting: never call live AWS when FSG_HOSTING=test.
  if (String(config.hosting || '') === 'test' || process.env.FSG_HOSTING === 'test') {
    result.httpsUrl = `https://${identity.awsSlug}.test.fsg.local`;
    result.cloudFrontDomain = `${identity.awsSlug}.test.fsg.local`;
    steps.test = { action: 'skipped_test_hosting' };
    return result;
  }

  const lambdaMod = await import('@aws-sdk/client-lambda');
  const apiMod = await import('@aws-sdk/client-apigatewayv2');
  const cfMod = await import('@aws-sdk/client-cloudfront');
  const s3Mod = await import('@aws-sdk/client-s3');
  const lambda = lambdaClient || new lambdaMod.LambdaClient({ region });
  const apigw = apiClient || new apiMod.ApiGatewayV2Client({ region });
  const cf = cloudFrontClient || new cfMod.CloudFrontClient({ region: 'us-east-1' });
  const s3 = s3Client || new s3Mod.S3Client({ region: bucketRegion });
  const wait = (name) => waitForLambdaReady(lambda, name, {
    GetFunctionConfigurationCommand: lambdaMod.GetFunctionConfigurationCommand,
    ...waitOptions,
  });

  let apiHost = null;
  if (mode !== 'static') {
    const codeInput = zipBuffer ? { ZipFile: zipBuffer } : code?.s3Bucket && code?.s3Key
      ? { S3Bucket: code.s3Bucket, S3Key: code.s3Key }
      : null;

    let functionArn = null;
    let existing = null;
    try {
      existing = await lambda.send(new lambdaMod.GetFunctionCommand({ FunctionName: functionName }));
    } catch (err) {
      if (err?.name !== 'ResourceNotFoundException') return failWith('lambda', err.message);
    }

    try {
      if (existing) {
        functionArn = existing.Configuration?.FunctionArn;
        steps.lambda = { action: 'reuse', functionName, functionArn };
        await wait(functionName);
        if (codeInput) {
          await lambda.send(new lambdaMod.UpdateFunctionCodeCommand({ FunctionName: functionName, ...codeInput }));
          await wait(functionName);
          steps.lambda.codeUpdated = true;
        }
        await lambda.send(new lambdaMod.UpdateFunctionConfigurationCommand({
          FunctionName: functionName,
          ...(roleArn ? { Role: roleArn } : {}),
          Handler: handler,
          Runtime: runtime,
          Environment: { Variables: lambdaEnv(config, identity.key, existing.Configuration?.Environment?.Variables) },
        }));
        await wait(functionName);
        steps.lambda.configUpdated = true;
      } else {
        if (!codeInput) return failWith('lambda', 'Lambda artifact (zipBuffer or code.s3Bucket/s3Key) required to create the function');
        if (!roleArn) return failWith('lambda', 'roleArn required to create the function');
        const created = await lambda.send(new lambdaMod.CreateFunctionCommand({
          FunctionName: functionName,
          Runtime: runtime,
          Role: roleArn,
          Handler: handler,
          Code: codeInput,
          Timeout: 30,
          MemorySize: 512,
          Environment: { Variables: lambdaEnv(config, identity.key) },
          Tags: { 'fsg:managed-by': 'fsg-kit', 'fsg:project': identity.key },
        }));
        functionArn = created.FunctionArn;
        await wait(functionName);
        steps.lambda = { action: 'create', functionName, functionArn };
      }
    } catch (err) {
      return failWith('lambda', err.message);
    }

    const listed = await apigw.send(new apiMod.GetApisCommand({ MaxResults: '500' }));
    let api = (listed.Items || []).find((a) => a.Name === apiName);
    if (!api) {
      api = await apigw.send(new apiMod.CreateApiCommand({
        Name: apiName,
        ProtocolType: 'HTTP',
        Tags: { 'fsg:managed-by': 'fsg-kit', 'fsg:project': identity.key },
      }));
      steps.api = { action: 'create', apiId: api.ApiId };
    } else {
      steps.api = { action: 'reuse', apiId: api.ApiId };
    }
    const apiId = api.ApiId;

    const integrations = await apigw.send(new apiMod.GetIntegrationsCommand({ ApiId: apiId }));
    let integration = (integrations.Items || []).find((i) => i.IntegrationUri === functionArn);
    if (!integration) {
      integration = await apigw.send(new apiMod.CreateIntegrationCommand({
        ApiId: apiId,
        IntegrationType: 'AWS_PROXY',
        IntegrationUri: functionArn,
        PayloadFormatVersion: '2.0',
      }));
    }
    const routes = await apigw.send(new apiMod.GetRoutesCommand({ ApiId: apiId }));
    for (const routeKey of ['ANY /{proxy+}', 'ANY /']) {
      if (!(routes.Items || []).some((r) => r.RouteKey === routeKey)) {
        await apigw.send(new apiMod.CreateRouteCommand({
          ApiId: apiId,
          RouteKey: routeKey,
          Target: `integrations/${integration.IntegrationId}`,
        }));
      }
    }
    const stages = await apigw.send(new apiMod.GetStagesCommand({ ApiId: apiId }));
    if (!(stages.Items || []).some((s) => s.StageName === '$default')) {
      await apigw.send(new apiMod.CreateStageCommand({ ApiId: apiId, StageName: '$default', AutoDeploy: true }));
    }
    try {
      await lambda.send(new lambdaMod.AddPermissionCommand({
        FunctionName: functionName,
        StatementId: `apigw-${apiId}`,
        Action: 'lambda:InvokeFunction',
        Principal: 'apigateway.amazonaws.com',
        SourceArn: `arn:aws:execute-api:${region}:${accountId}:${apiId}/*/*`,
      }));
    } catch (err) {
      if (err?.name !== 'ResourceConflictException') return failWith('permission', err.message);
    }
    apiHost = api.ApiEndpoint ? api.ApiEndpoint.replace(/^https?:\/\//, '') : `${apiId}.execute-api.${region}.amazonaws.com`;
    result.lambdaArn = functionArn;
    result.apiId = apiId;
    result.apiEndpoint = `https://${apiHost}`;
  }

  let oacId = null;
  const bucketHost = bucket ? `${bucket}.s3.${bucketRegion}.amazonaws.com` : null;
  if (mode !== 'ssr') {
    const oacs = await cf.send(new cfMod.ListOriginAccessControlsCommand({}));
    const hit = (oacs.OriginAccessControlList?.Items || []).find((o) => o.Name === oacName);
    if (hit) {
      oacId = hit.Id;
      steps.oac = { action: 'reuse', id: oacId };
    } else {
      const created = await cf.send(new cfMod.CreateOriginAccessControlCommand({
        OriginAccessControlConfig: {
          Name: oacName,
          Description: `fsg-kit static origin for ${identity.key}`,
          OriginAccessControlOriginType: 's3',
          SigningBehavior: 'always',
          SigningProtocol: 'sigv4',
        },
      }));
      oacId = created.OriginAccessControl?.Id;
      steps.oac = { action: 'create', id: oacId };
    }
  }

  const layout = distributionLayout({ mode, apiHost, bucketHost, oacId, staticPaths });
  const dists = await cf.send(new cfMod.ListDistributionsCommand({}));
  let distribution = (dists.DistributionList?.Items || []).find((d) => d.Comment === comment);

  if (!distribution) {
    const created = await cf.send(new cfMod.CreateDistributionCommand({
      DistributionConfig: {
        CallerReference: createHash('sha256').update(`${identity.key}:${mode}:${apiHost || bucket}`).digest('hex').slice(0, 32),
        Comment: comment,
        Enabled: true,
        ...layout,
        ViewerCertificate: { CloudFrontDefaultCertificate: true, MinimumProtocolVersion: 'TLSv1.2_2021' },
      },
    }));
    distribution = created.Distribution;
    steps.cloudFront = { action: 'create', id: distribution.Id };
  } else {
    const got = await cf.send(new cfMod.GetDistributionConfigCommand({ Id: distribution.Id }));
    const current = got.DistributionConfig || {};
    const updated = { ...current, ...layout };
    await cf.send(new cfMod.UpdateDistributionCommand({ Id: distribution.Id, IfMatch: got.ETag, DistributionConfig: updated }));
    steps.cloudFront = { action: 'update', id: distribution.Id };
  }
  const distributionArn = distribution.ARN || `arn:aws:cloudfront::${accountId}:distribution/${distribution.Id}`;

  if (mode !== 'ssr') {
    let existingPolicy = null;
    try {
      const got = await s3.send(new s3Mod.GetBucketPolicyCommand({ Bucket: bucket }));
      existingPolicy = got.Policy || null;
    } catch (err) {
      if (err?.name !== 'NoSuchBucketPolicy') return failWith('bucketPolicy', err.message);
    }
    await s3.send(new s3Mod.PutBucketPolicyCommand({
      Bucket: bucket,
      Policy: bucketPolicyWithCloudFront(existingPolicy, { bucket, distributionArn }),
    }));
    steps.bucketPolicy = { action: 'merge', resource: `arn:aws:s3:::${bucket}/${STATIC_PREFIX}/*` };
  }

  result.cloudFrontId = distribution.Id;
  result.cloudFrontDomain = distribution.DomainName;
  result.httpsUrl = distribution.DomainName ? `https://${distribution.DomainName}` : null;
  if (!result.httpsUrl) return failWith('cloudFront', 'distribution has no domain name');

  // Stamp FSG_PUBLIC_URL onto the Lambda once CloudFront is known (secrets also persist it).
  if (mode !== 'static' && result.httpsUrl && functionName) {
    try {
      await wait(functionName);
      const current = await lambda.send(new lambdaMod.GetFunctionConfigurationCommand({ FunctionName: functionName }));
      await lambda.send(new lambdaMod.UpdateFunctionConfigurationCommand({
        FunctionName: functionName,
        Environment: {
          Variables: lambdaEnv(
            config,
            identity.key,
            current?.Environment?.Variables || {},
            { publicUrl: result.httpsUrl },
          ),
        },
      }));
      await wait(functionName);
      steps.publicUrl = { action: 'set', publicUrl: result.httpsUrl };
    } catch (err) {
      // Non-fatal here: provision also writes FSG_PUBLIC_URL into runtime secrets.
      steps.publicUrl = { action: 'failed', error: err.message, publicUrl: result.httpsUrl };
    }
  }
  return result;
}
