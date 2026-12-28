import { randomBytes } from 'node:crypto';
import { FsgConfigError, SLYK_OWNER_EMAIL } from './config.js';

/**
 * Real Slyk tenant provisioning via cluster-internal fs-saas-manager
 * (same sequence as mrslyk/slyk-ops slykbot/slyk-provisioner provision.py).
 *
 * NOT the public api.slyk.io surface. Public domain CRUD does not exist;
 * dashboard signup sends confirmation emails and must never be used here.
 *
 * Sequence (create path):
 *   GET  /domains/{slug}/validate          → 204 if free
 *   POST /domains                          → {name,slug,email,password,ownerName,signupMode,options,metadata}
 *   POST /domains/{id}/initialize
 *   PATCH setting-manager /settings/disableUserNotifications|disableAdminNotifications = true
 *   POST /domains/{id}/setup               → {defaultCurrency}
 *   POST /domains/{id}/credentials/api-key
 *
 * Fail closed if notification kill switches cannot be set before setup.
 * Never calls transfer-ownership (sends invites). Never invents /domains flags.
 */
export function createSlyk({ config, fetchImpl = globalThis.fetch, generatePassword }) {
  const ownerEmail = config.slyk.ownerEmail || SLYK_OWNER_EMAIL;
  const ownerName = config.slyk.ownerName || 'Tim Parsa';
  const saasBase = (config.slyk.saasManagerUrl || '').replace(/\/$/, '');
  const settingBase = (config.slyk.settingManagerUrl || '').replace(/\/$/, '');
  const publicApi = (config.slyk.baseUrl || 'https://api.slyk.io').replace(/\/$/, '');

  function requireSaas() {
    if (!saasBase) {
      throw new FsgConfigError(
        'FSG_SAAS_MANAGER_URL is required for Slyk tenant provisioning (cluster-internal fs-saas-manager; not api.slyk.io)',
      );
    }
  }

  async function saas(method, path, body, { headers = {} } = {}) {
    requireSaas();
    const res = await fetchImpl(`${saasBase}${path}`, {
      method,
      headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  async function settingPatch(code, value, domainId) {
    if (!settingBase) {
      throw new FsgConfigError(
        'FSG_SETTING_MANAGER_URL is required to suppress Slyk notification emails before setup (fail closed)',
      );
    }
    const res = await fetchImpl(`${settingBase}/settings/${code}`, {
      method: 'PATCH',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'X-Domain-ID': domainId,
        'X-Mask': 'admin',
      },
      body: JSON.stringify({ value }),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  }

  function unwrap(data) {
    return data?.data ?? data;
  }

  async function getDomainBySlug(slug) {
    const listed = await saas('GET', `/domains?all=true&filter[slug]=${encodeURIComponent(slug)}`);
    if (listed.status === 200) {
      const rows = (unwrap(listed.data) || []).filter((d) => d?.slug === slug);
      if (rows[0]?.id) {
        const full = await saas('GET', `/domains/${rows[0].id}`);
        if (full.status === 200) return unwrap(full.data);
      }
    }
    // saas-manager also accepts slug on GET /domains/:id
    const bySlug = await saas('GET', `/domains/${encodeURIComponent(slug)}`);
    if (bySlug.status === 200) return unwrap(bySlug.data);
    return null;
  }

  async function validateSlug(slug) {
    const res = await saas('GET', `/domains/${encodeURIComponent(slug)}/validate`);
    return { free: res.status === 204, status: res.status, data: res.data };
  }

  function makePassword() {
    if (typeof generatePassword === 'function') return generatePassword();
    if (config.slyk.ownerPassword) return config.slyk.ownerPassword;
    return `Sb1!${randomBytes(21).toString('base64url')}`;
  }

  /**
   * Ensure a Slyk domain exists for the project, owned by tim@slyk.io, with no
   * setup/confirm/invite/notification emails. Reuses an existing ready domain.
   */
  async function ensureDomain({
    slug = config.slyk.domainSlug || config.project,
    name,
    dryRun = config.dryRun,
    defaultCurrency = 'usd',
    mintApiKey = true,
    // When true, mint a fresh apikey even if the parent launcher has SLYK_API_KEY set.
    forceMintApiKey = false,
  } = {}) {
    const displayName = name || slug;
    const steps = [];

    if (dryRun) {
      // Still attempt read when SaaS URL is configured so plans can say "reuse".
      let existing = null;
      if (saasBase) {
        try { existing = await getDomainBySlug(slug); } catch { existing = null; }
      }
      if (existing) {
        return {
          ok: true,
          dryRun: true,
          reused: true,
          domain: { id: existing.id, slug: existing.slug, status: existing.status },
          ownerEmail,
          steps: ['reuse_existing'],
          note: 'Existing Slyk domain would be reused; no create/initialize/setup.',
        };
      }
      return {
        ok: true,
        dryRun: true,
        reused: false,
        planned: {
          saasManager: saasBase || '(set FSG_SAAS_MANAGER_URL)',
          settingManager: settingBase || '(set FSG_SETTING_MANAGER_URL)',
          sequence: [
            'GET /domains/{slug}/validate',
            'POST /domains {name,slug,email,password,ownerName,signupMode:private,...}',
            'POST /domains/{id}/initialize',
            'PATCH setting-manager disableUserNotifications+disableAdminNotifications=true',
            'POST /domains/{id}/setup {defaultCurrency}',
            mintApiKey ? 'POST /domains/{id}/credentials/api-key' : null,
          ].filter(Boolean),
          ownerEmail,
          name: displayName,
          slug,
          // Explicit email suppressions (enforced via setting-manager kill switches before setup).
          sendInvite: false,
          sendConfirmation: false,
          sendNotification: false,
          assignOwnerDirectly: true,
          features: ['users', 'groups', 'tasks', 'rewards', 'admin'],
        },
        ownerEmail,
        steps: ['planned_create'],
      };
    }

    requireSaas();
    if (!settingBase) {
      return {
        ok: false,
        dryRun: false,
        error: 'FSG_SETTING_MANAGER_URL missing — cannot guarantee email suppression before setup',
        code: 'email_suppression_unavailable',
        steps,
      };
    }

    const existing = await getDomainBySlug(slug);
    if (existing?.status === 'ready') {
      steps.push('reuse_ready');
      let apiKey = null;
      const shouldMint = mintApiKey && (forceMintApiKey || !config.slyk.apiKey);
      if (shouldMint) {
        const keyRes = await saas('POST', `/domains/${existing.id}/credentials/api-key`, {
          description: `fsg-kit provisioner for ${slug}`,
        });
        steps.push(`api_key:${keyRes.status}`);
        if (keyRes.status === 200) {
          apiKey = unwrap(keyRes.data)?.metadata?.apiKey || null;
        }
      } else if (config.slyk.apiKey && !forceMintApiKey) {
        apiKey = config.slyk.apiKey;
      }
      return {
        ok: true,
        dryRun: false,
        reused: true,
        domain: { id: existing.id, slug: existing.slug, status: existing.status },
        ownerEmail,
        apiKeyPresent: Boolean(apiKey),
        // Never return the raw key in logs; callers that need it read apiKey once.
        apiKey,
        steps,
      };
    }

    if (existing && existing.status !== 'ready') {
      // Resume partial create: try kill switches + setup if initialized/unconfigured.
      steps.push(`resume_status:${existing.status}`);
      return resumeDomain({ domain: existing, defaultCurrency, mintApiKey, steps, displayName });
    }

    const avail = await validateSlug(slug);
    steps.push(`validate:${avail.status}`);
    if (!avail.free) {
      return { ok: false, dryRun: false, error: `slug ${slug} not available`, code: 'slug_unavailable', steps };
    }

    const password = makePassword();
    const body = {
      name: displayName,
      slug,
      email: ownerEmail,
      ownerName,
      password,
      signupMode: 'private',
      options: { allowUsersToSendInvitations: false, emailDomains: 'slyk.io' },
      metadata: {
        createdBy: 'fsg-kit',
        fsg_project: config.project,
        fsg_launcher: config.launcher || config.project,
      },
    };
    const created = await saas('POST', '/domains', body);
    steps.push(`create:${created.status}`);
    if (created.status !== 200) {
      return {
        ok: false,
        dryRun: false,
        error: `POST /domains failed (${created.status})`,
        code: 'create_failed',
        detail: created.data,
        steps,
      };
    }
    const domain = unwrap(created.data);
    const domainId = domain.id;

    const init = await saas('POST', `/domains/${domainId}/initialize`, {});
    steps.push(`initialize:${init.status}`);
    if (init.status !== 200) {
      return {
        ok: false,
        dryRun: false,
        error: `initialize failed (${init.status}) — domain left pending; retry safe`,
        code: 'initialize_failed',
        domain: { id: domainId, slug },
        steps,
      };
    }

    // Kill switches MUST succeed before setup, or emails may fire when the domain goes ready.
    for (const code of ['disableUserNotifications', 'disableAdminNotifications']) {
      const patch = await settingPatch(code, true, domainId);
      steps.push(`${code}:${patch.status}`);
      if (patch.status !== 200) {
        return {
          ok: false,
          dryRun: false,
          error: `could not set ${code} (${patch.status}); refusing setup (fail closed — email suppression not guaranteed)`,
          code: 'email_suppression_failed',
          domain: { id: domainId, slug, status: 'unconfigured' },
          steps,
        };
      }
    }

    const setup = await saas('POST', `/domains/${domainId}/setup`, { defaultCurrency });
    steps.push(`setup:${setup.status}`);
    if (setup.status !== 200) {
      return {
        ok: false,
        dryRun: false,
        error: `setup failed (${setup.status})`,
        code: 'setup_failed',
        domain: { id: domainId, slug },
        steps,
      };
    }

    let apiKey = null;
    if (mintApiKey) {
      const keyRes = await saas('POST', `/domains/${domainId}/credentials/api-key`, {
        description: `fsg-kit provisioner for ${slug}`,
      });
      steps.push(`api_key:${keyRes.status}`);
      if (keyRes.status === 200) {
        apiKey = unwrap(keyRes.data)?.metadata?.apiKey || null;
      } else {
        return {
          ok: false,
          dryRun: false,
          error: `api-key mint failed (${keyRes.status})`,
          code: 'api_key_failed',
          domain: { id: domainId, slug, status: 'ready' },
          steps,
        };
      }
    }

    const final = await getDomainBySlug(slug);
    return {
      ok: true,
      dryRun: false,
      reused: false,
      domain: { id: domainId, slug, status: final?.status || 'ready' },
      ownerEmail,
      ownerPassword: password, // caller must store in secrets; never log
      apiKey,
      steps,
      publicApi,
    };
  }

  async function resumeDomain({ domain, defaultCurrency, mintApiKey, steps, displayName }) {
    const domainId = domain.id;
    const slug = domain.slug;
    void displayName;

    for (const code of ['disableUserNotifications', 'disableAdminNotifications']) {
      const patch = await settingPatch(code, true, domainId);
      steps.push(`${code}:${patch.status}`);
      if (patch.status !== 200) {
        return {
          ok: false,
          dryRun: false,
          error: `could not set ${code} on resume; refusing setup`,
          code: 'email_suppression_failed',
          domain: { id: domainId, slug, status: domain.status },
          steps,
        };
      }
    }

    if (domain.status !== 'ready') {
      const setup = await saas('POST', `/domains/${domainId}/setup`, { defaultCurrency });
      steps.push(`setup:${setup.status}`);
      if (setup.status !== 200) {
        return {
          ok: false,
          dryRun: false,
          error: `setup failed on resume (${setup.status})`,
          code: 'setup_failed',
          domain: { id: domainId, slug },
          steps,
        };
      }
    }

    let apiKey = null;
    if (mintApiKey) {
      const keyRes = await saas('POST', `/domains/${domainId}/credentials/api-key`, {
        description: `fsg-kit provisioner for ${slug}`,
      });
      steps.push(`api_key:${keyRes.status}`);
      if (keyRes.status === 200) apiKey = unwrap(keyRes.data)?.metadata?.apiKey || null;
    }

    const final = await getDomainBySlug(slug);
    return {
      ok: true,
      dryRun: false,
      reused: true,
      resumed: true,
      domain: { id: domainId, slug, status: final?.status || 'ready' },
      ownerEmail,
      apiKey,
      steps,
    };
  }

  /**
   * Ensure shared Stripe webhook URLs exist on the platform account.
   * Create missing only — never delete or recreate (matches fs-payment-manager ensureSlykWebhooks).
   */
  async function ensureSharedWebhooks({
    stripe,
    urls = config.stripe.sharedWebhookUrls,
    dryRun = config.dryRun,
  } = {}) {
    const required = [
      { url: urls[0], events: ['payment_intent.succeeded'] },
      { url: urls[1], events: ['payment_intent.payment_failed'] },
    ].filter((r) => r.url);

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        action: 'ensure_only',
        required: required.map((r) => r.url),
        note: 'Shared Slyk webhooks are never deleted or recreated.',
      };
    }
    if (!stripe) {
      return {
        ok: false,
        dryRun: false,
        action: 'ensure_only',
        error: 'Stripe client required to ensure shared webhooks',
        code: 'stripe_missing',
        required: required.map((r) => r.url),
        note: 'Shared Slyk webhooks are never deleted or recreated.',
      };
    }

    const listed = await stripe.webhookEndpoints.list({ limit: 100 });
    const existing = listed.data || [];
    const created = [];
    const present = [];
    for (const req of required) {
      const hit = existing.find((w) => {
        const ev = w.enabled_events || [];
        return w.url === req.url && (ev.includes(req.events[0]) || ev.includes('*'));
      });
      if (hit) {
        present.push(req.url);
        continue;
      }
      const wh = await stripe.webhookEndpoints.create({
        url: req.url,
        enabled_events: req.events,
        description: 'fsg-kit ensure-only Slyk shared webhook',
      });
      created.push({ id: wh.id, url: req.url });
    }
    return {
      ok: true,
      dryRun: false,
      action: 'ensure_only',
      present,
      created,
      note: 'Shared Slyk webhooks are never deleted or recreated.',
    };
  }

  return {
    ownerEmail,
    saasManagerUrl: saasBase || null,
    settingManagerUrl: settingBase || null,
    getDomainBySlug,
    validateSlug,
    ensureDomain,
    ensureSharedWebhooks,
  };
}
