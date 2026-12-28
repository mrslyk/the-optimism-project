import { assertFeatureEnabled, FeatureDisabledError } from '@/lib/fsg/features.js';

export async function POST() {
  try {
    assertFeatureEnabled('revenueShare');
    return Response.json({ error: 'not implemented' }, { status: 501 });
  } catch (e) {
    const err = e as InstanceType<typeof FeatureDisabledError>;
    return Response.json(
      { error: err.message, code: err.code, status: err.featureStatus || 'Requires approval' },
      { status: err.status || 403 },
    );
  }
}
