// Gated product surfaces. These stay off until Tim explicitly approves them.
export const FEATURES = Object.freeze({
  slykRaise: Object.freeze({
    enabled: false,
    status: 'Requires approval',
    summary: 'SlykRaise fundraising is not enabled in the shared kit. When approved, Slyk takes 5% of a raise (separate from the 3% SlykPay marketplace fee).',
    feeBpsOfRaise: 500,
  }),
  revenueShare: Object.freeze({
    enabled: false,
    status: 'Requires approval',
    summary: 'Automated revenue-share splits are not enabled in the shared kit. Upside participation is tracked live; payouts stay gated.',
  }),
});

export class FeatureDisabledError extends Error {
  constructor(featureKey) {
    const feature = FEATURES[featureKey];
    super(feature ? `${featureKey}: ${feature.status}` : `${featureKey} is disabled`);
    this.name = 'FeatureDisabledError';
    this.status = 403;
    this.code = 'feature_disabled';
    this.feature = featureKey;
    this.featureStatus = feature?.status || 'Requires approval';
  }
}

export function assertFeatureEnabled(featureKey) {
  const feature = FEATURES[featureKey];
  if (!feature || !feature.enabled) throw new FeatureDisabledError(featureKey);
  return feature;
}

// Reward / play-to-earn coins may be held and spent in-product, but never cashed out.
export function assertCashCurrency(currency) {
  const c = String(currency || 'usd').trim().toLowerCase();
  if (!c || c === 'coin' || c === 'coins' || c === 'reward' || c === 'rewards' || c.endsWith('_coin')) {
    const err = new Error('reward coins are never redeemable for cash');
    err.status = 400;
    err.code = 'coins_not_redeemable';
    throw err;
  }
  return c;
}
