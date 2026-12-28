/** Ambient types for the vendored fsg-kit (JS) used by Optimism TypeScript routes. */
export class FsgConfigError extends Error {
  status: number;
  constructor(message: string);
}

export const MAIN_TENANT: string;
export const SLYKPAY_PLATFORM_ACCOUNT: string;
export const PLATFORM_FEE_BPS_WHEN_UNSET: number;
export const PLATFORM_FEE_BPS_IN_PROVISION_PACKS: number;
export const SLYK_RAISE_FEE_BPS: number;
export const FEATURES: Record<string, { enabled: boolean; status: string; summary?: string }>;
export class FeatureDisabledError extends Error {
  status: number;
  code: string;
  featureStatus: string;
}
export function assertFeatureEnabled(featureKey: string): unknown;
export function assertCashCurrency(currency?: string): string;
export function createMemoryStore(): unknown;
export function resolveAwsResources(opts?: Record<string, unknown>): Record<string, unknown>;
export function loadConfig(env?: Record<string, string | undefined>): Record<string, unknown>;

export function createFsg(opts?: {
  env?: Record<string, string | undefined>;
  store?: unknown;
  stripe?: unknown;
  fetchImpl?: unknown;
  slykClient?: unknown;
  awsClients?: unknown;
  sesClient?: unknown;
  hooks?: unknown;
}): Promise<any>;

export function createHandlers(fsg: unknown): Record<string, Function>;
export function routeLambda(handlers: unknown, event: unknown): Promise<unknown>;
export function createProvision(opts: unknown): unknown;
export function createSlyk(opts: unknown): unknown;
