/**
 * Child Lambda artifacts for hybrid hosting on the shared provision worker.
 * Template zip (full Next standalone + frontend static + run.sh) lives at
 * fsg-children/_template/lambda.zip on the launcher data bucket. Each live
 * launch copies it to fsg-children/<child>/lambda.zip before enqueue.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { CHILD_ARTIFACT_PREFIX } from './fsg/launch-queue.js';

export const CHILD_ARTIFACT_FILE = 'lambda.zip';
export const CHILD_LAMBDA_HANDLER = 'run.sh';
export const CHILD_TEMPLATE_KEY = `${CHILD_ARTIFACT_PREFIX}/_template/${CHILD_ARTIFACT_FILE}`;

export function childArtifactObjectKey(child, artifactKey = CHILD_ARTIFACT_FILE) {
  const slug = String(child || '')
    .trim()
    .toLowerCase();
  if (!slug) throw new Error('child required for artifact key');
  return `${CHILD_ARTIFACT_PREFIX}/${slug}/${artifactKey}`;
}

export function defaultChildHosting() {
  return {
    mode: 'hybrid',
    artifactKey: CHILD_ARTIFACT_FILE,
    handler: CHILD_LAMBDA_HANDLER,
  };
}

/**
 * Upload the packaged Lambda zip as the reusable child template.
 */
export async function publishChildTemplateArtifact({
  s3Client,
  bucket,
  zipPath,
  dryRun = false,
} = {}) {
  if (!bucket) throw new Error('artifact bucket required');
  if (!zipPath || !existsSync(zipPath)) {
    throw new Error(`child template zip missing: ${zipPath || '(none)'}`);
  }
  const size = statSync(zipPath).size;
  if (dryRun) {
    return { ok: true, dryRun: true, bucket, key: CHILD_TEMPLATE_KEY, bytes: size };
  }
  if (!s3Client) throw new Error('s3Client required to publish child template');
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: CHILD_TEMPLATE_KEY,
      Body: readFileSync(zipPath),
      ContentType: 'application/zip',
      ContentLength: size,
    }),
  );
  return { ok: true, bucket, key: CHILD_TEMPLATE_KEY, bytes: size };
}

/**
 * Copy the template zip to the per-child key the ops-host worker expects.
 */
export async function copyChildArtifactFromTemplate({
  s3Client,
  bucket,
  child,
  artifactKey = CHILD_ARTIFACT_FILE,
  dryRun = false,
} = {}) {
  if (!bucket) throw new Error('artifact bucket required');
  const destKey = childArtifactObjectKey(child, artifactKey);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      bucket,
      sourceKey: CHILD_TEMPLATE_KEY,
      destKey,
      hosting: defaultChildHosting(),
    };
  }
  if (!s3Client) throw new Error('s3Client required to copy child artifact');
  const { CopyObjectCommand, HeadObjectCommand } = await import('@aws-sdk/client-s3');
  try {
    await s3Client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: CHILD_TEMPLATE_KEY }),
    );
  } catch (err) {
    const missing =
      err?.name === 'NotFound'
      || err?.name === 'NoSuchKey'
      || err?.$metadata?.httpStatusCode === 404;
    if (missing) {
      const e = new Error(
        `Child template artifact missing at s3://${bucket}/${CHILD_TEMPLATE_KEY}. Redeploy the launcher to publish it.`,
      );
      e.status = 503;
      e.code = 'child_template_missing';
      throw e;
    }
    throw err;
  }
  await s3Client.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: destKey,
      CopySource: `${bucket}/${CHILD_TEMPLATE_KEY}`,
      ContentType: 'application/zip',
      MetadataDirective: 'REPLACE',
    }),
  );
  return {
    ok: true,
    bucket,
    sourceKey: CHILD_TEMPLATE_KEY,
    destKey,
    hosting: defaultChildHosting(),
  };
}
