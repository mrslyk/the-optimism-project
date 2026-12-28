/**
 * Bridge so TypeScript modules can load fsg-runtime without a `.ts` import path
 * (Next typecheck forbids `.ts` extensions; Node ESM tests need an explicit one).
 */
export async function getOptimismFsg(opts) {
  const { optimismFsg } = await import('./fsg-runtime.ts');
  return optimismFsg(opts);
}
