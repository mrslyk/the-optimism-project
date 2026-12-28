export const FEATURES: Record<string, { enabled: boolean; status: string; summary?: string }>;
export class FeatureDisabledError extends Error {
  status: number;
  code: string;
  featureStatus: string;
  feature: string;
}
export function assertFeatureEnabled(featureKey: string): unknown;
export function assertCashCurrency(currency?: string): string;
