export const SLYKPAY_PLATFORM_ACCOUNT = 'acct_1FUya9IaVtodKh2s';
export const WATTS_ENTERPRISES_ACCOUNT = 'acct_1FuOlgBZsveZfWUU';
export const SLYK_OWNER_EMAIL = 'tim@slyk.io';
export const AWS_ACCOUNT_ID = '543135316866';
export const AWS_DEFAULT_REGION = 'us-west-2';

// FSG SlykPay platform fee: Tim-approved 3% (300 bps) for marketplace transfers.
// Unset env and provision packs both use 300. Separate product fees stay untouched:
// Stipend $100 setup (STIPEND_SETUP_FEE_CENTS) and SlykRaise 5% of a raise (SLYK_RAISE_FEE_BPS).
export const PLATFORM_FEE_BPS_WHEN_UNSET = 300;
export const PLATFORM_FEE_BPS_IN_PROVISION_PACKS = 300;
/** Stipend one-time setup fee in cents — not the SlykPay platform fee. */
export const STIPEND_SETUP_FEE_CENTS = 10_000;
/** SlykRaise take of a raise in bps (5%) — Requires approval; not the SlykPay platform fee. */
export const SLYK_RAISE_FEE_BPS = 500;

// Shared Slyk Stripe webhook URLs — ensure only; never delete or recreate.
export const SHARED_SLYK_STRIPE_WEBHOOKS = Object.freeze([
  'https://api.slyk.io/callbacks/stripe/payment/confirm',
  'https://api.slyk.io/callbacks/stripe/payment/fail',
]);

// Shared Slyk provisioning queue (standard SQS) drained by the ops-host worker.
export const PROVISION_QUEUE_NAME = 'fsg-slyk-provision';
export const PROVISION_DLQ_NAME = 'fsg-slyk-provision-dlq';
export const PROVISION_QUEUE_REGION = 'us-west-2';
export const PROVISION_QUEUE_URL = `https://sqs.${PROVISION_QUEUE_REGION}.amazonaws.com/${AWS_ACCOUNT_ID}/${PROVISION_QUEUE_NAME}`;
export const PROVISION_JOBS_TABLE = 'fsg-provision-jobs';

/** Platform SlykPay live key — ops-host worker loads this (never logs the value). */
export const PLATFORM_STRIPE_SECRET_ID = 'fsg/platform/stripe';
/** Shared fsg-mailer URL + Bearer token for child runtime secrets. */
export const PLATFORM_MAILER_SECRET_ID = 'fsg/platform/mailer';
