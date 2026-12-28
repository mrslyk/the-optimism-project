import { accessSync, constants as fsConstants } from 'node:fs';
import { spawn as nodeSpawn, execFileSync } from 'node:child_process';
import net from 'node:net';

export const SLYK_NAMESPACE = 'slyk-prd';
export const SLYK_SERVICE_PORT = 3000;
export const DEFAULT_KUBECONFIG = '/root/.slykk8s/provisioner/config';
export const DEFAULT_KUBECTL = '/root/.slykk8s/kubectl';

/** ClusterIP services in slyk-prd keyed by the config URL they back. Override with FSG_SLYK_SVC_<KEY>. */
export function slykServices(env = process.env) {
  const services = {
    saasManagerUrl: env.FSG_SLYK_SVC_SAAS || 'saas-manager-svc',
    settingManagerUrl: env.FSG_SLYK_SVC_SETTING || 'setting-manager-svc',
    eventManagerUrl: env.FSG_SLYK_SVC_EVENT || 'event-manager-svc',
    assetManagerUrl: env.FSG_SLYK_SVC_ASSET || 'asset-manager-svc',
    storeManagerUrl: env.FSG_SLYK_SVC_STORE || 'store-manager-svc',
    // Reward funding (wallet-service POST /deposit). Override name via FSG_SLYK_SVC_WALLET.
    walletServiceUrl: env.FSG_SLYK_SVC_WALLET || 'wallet-service-svc',
  };
  return services;
}

function isExecutable(p) {
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function whichOnPath(name) {
  try {
    return execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * Resolve kubectl: FSG_KUBECTL, PATH, then the ops-host path /root/.slykk8s/kubectl.
 * Returns null when nothing is executable. Inject existsSyncImpl / whichImpl in tests.
 */
export function resolveKubectl(env = process.env, { existsSyncImpl = isExecutable, whichImpl = whichOnPath } = {}) {
  if (env.FSG_KUBECTL && existsSyncImpl(env.FSG_KUBECTL)) return env.FSG_KUBECTL;
  const onPath = whichImpl('kubectl');
  if (onPath) return onPath;
  if (existsSyncImpl(DEFAULT_KUBECTL)) return DEFAULT_KUBECTL;
  const home = env.HOME ? `${env.HOME}/.slykk8s/kubectl` : '';
  if (home && existsSyncImpl(home)) return home;
  return null;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForPort(port, { attempts = 50, delayMs = 200 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => { sock.end(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`port-forward on 127.0.0.1:${port} did not open`);
}

/**
 * Open loopback-only kubectl port-forwards to the Slyk managers for the duration of `fn`,
 * then close them. The managers stay ClusterIP; nothing listens beyond 127.0.0.1.
 * `fn` receives a map of config URL keys → http://127.0.0.1:<port>.
 */
export async function withSlykPortForwards(fn, {
  kubectl = resolveKubectl() || process.env.FSG_KUBECTL || 'kubectl',
  kubeconfig = process.env.FSG_KUBECONFIG || DEFAULT_KUBECONFIG,
  namespace = SLYK_NAMESPACE,
  services = slykServices(),
  spawnImpl = nodeSpawn,
  portImpl = freePort,
  waitImpl = waitForPort,
} = {}) {
  const children = [];
  const urls = {};
  const optionalKeys = new Set();
  try {
    for (const [key, svc] of Object.entries(services)) {
      const port = await portImpl();
      const child = spawnImpl(kubectl, [
        '--kubeconfig', kubeconfig,
        '-n', namespace,
        'port-forward', '--address', '127.0.0.1',
        `svc/${svc}`, `${port}:${SLYK_SERVICE_PORT}`,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        await waitImpl(port);
        children.push(child);
        urls[key] = `http://127.0.0.1:${port}`;
      } catch (err) {
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        if (!optionalKeys.has(key)) throw err;
        // Optional funding services may be absent on older clusters — funding then fails closed.
      }
    }
    return await fn(urls);
  } finally {
    for (const child of children) {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
    }
  }
}
