/** Server-controlled child launch dry-run — clients cannot override. */
export function childLaunchDryRun(config = {}) {
  const hosting = String(config.hosting || '');
  if (config.production || hosting.startsWith('aws-production')) {
    return false;
  }
  return Boolean(config.dryRun);
}

export const MAX_LIVE_LAUNCHES_PER_USER = 5;
