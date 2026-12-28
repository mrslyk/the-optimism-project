export const OPTIMISM_HOSTING: {
  project: string;
  launcher: string;
  slykDomain: string;
  slykOrigin: string;
  accountId: string;
  region: string;
  runtimeRole: string;
  dataBucket: string;
  siteBucket: string;
  table: string;
  secretsName: string;
  lambdaName: string;
  httpApiName: string;
  cloudFrontComment: string;
  noNetlifyDeployPreviews: boolean;
  noLongLivedAccessKeys: boolean;
  reuseExistingDataPlane: boolean;
};

export function planOptimismHosting(opts?: {
  discovered?: Record<string, unknown>;
  configAws?: Record<string, unknown>;
  dryRun?: boolean;
}): Record<string, any>;
