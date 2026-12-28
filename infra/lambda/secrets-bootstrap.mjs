/**
 * Preload Secrets Manager into process.env before Next.js server.js starts
 * (Lambda Web Adapter: node --import ./secrets-bootstrap.mjs server.js).
 */
import { loadRuntimeSecrets } from '../../lib/load-runtime-secrets.js';

await loadRuntimeSecrets();
