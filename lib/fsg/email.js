import { FsgConfigError } from './config.js';
import { assertTenant, MAIN_TENANT } from './tenant.js';

// Templates accepted by mrslyk/fsg-mailer POST /api/notify (feat/shared-branded-mailer).
// join-verify is intentionally omitted — public double opt-in only via /api/join.
export const MAILER_NOTIFY_TEMPLATES = Object.freeze([
  'contact-received',
  'contact-ack',
  'join-confirmation',
  'join-owner-notification',
  'launch-created',
  'launch-owner-notification',
  'project-update',
  'notice',
  'owner-digest',
]);

/**
 * Email via mrslyk/fsg-mailer (Amazon SES behind it). Matches the real mailer surface only:
 *   POST /api/contact  — browser contact forms
 *   POST /api/join     — public join (double opt-in)
 *   POST /api/notify   — authenticated project backends (Bearer MAILER_TOKENS[project])
 * There is no /send or /contacts on fsg-mailer. Brevo is not used.
 */
export function createEmail({ config, fetchImpl = globalThis.fetch, sesClient }) {
  const mailer = config.mailer || {};

  function mailerBase() {
    if (!mailer.url) throw new FsgConfigError('FSG_MAILER_URL is not set');
    return mailer.url.replace(/\/$/, '');
  }

  async function mailerFetch(path, { method = 'POST', body, bearer = false, origin } = {}) {
    const headers = { accept: 'application/json', 'content-type': 'application/json' };
    if (bearer) {
      if (!mailer.token) throw new FsgConfigError('FSG_MAILER_TOKEN is not set (MAILER_TOKENS project token)');
      headers.authorization = `Bearer ${mailer.token}`;
    }
    if (origin) headers.origin = origin;
    const res = await fetchImpl(`${mailerBase()}${path}`, {
      method,
      headers,
      body: body == null ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error || data?.message || `fsg-mailer ${path} failed (${res.status})`);
      err.status = res.status;
      err.code = data?.error || 'mailer_error';
      err.data = data;
      throw err;
    }
    return data == null ? { ok: true } : data;
  }

  async function sendViaSes({ to, subject, html, text }) {
    const recipients = (Array.isArray(to) ? to : [to])
      .map((e) => String(e || '').trim().toLowerCase())
      .filter(Boolean);
    if (!recipients.length) {
      const err = new Error('recipient required');
      err.status = 400;
      throw err;
    }
    if (!mailer.fromEmail) throw new FsgConfigError('FSG_MAILER_FROM_EMAIL (or EMAIL_FROM_ADDRESS) is not set');

    let client = sesClient;
    if (!client) {
      const { accessKeyId, secretAccessKey, region } = mailer.ses || {};
      if (!accessKeyId || !secretAccessKey) {
        throw new FsgConfigError('Amazon SES is not configured (FSG_SES_* / AWS_SES_* or FSG_AWS_* credentials)');
      }
      const { SESv2Client, SendEmailCommand } = await import('@aws-sdk/client-sesv2');
      client = new SESv2Client({
        region: region || 'us-west-2',
        credentials: { accessKeyId, secretAccessKey },
      });
      const out = await client.send(new SendEmailCommand({
        FromEmailAddress: mailer.fromName ? `${mailer.fromName} <${mailer.fromEmail}>` : mailer.fromEmail,
        Destination: { ToAddresses: recipients },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: {
              ...(html ? { Html: { Data: html, Charset: 'UTF-8' } } : {}),
              ...(text || !html ? { Text: { Data: text || subject, Charset: 'UTF-8' } } : {}),
            },
          },
        },
      }));
      return { ok: true, messageId: out.MessageId, provider: 'ses' };
    }

    return client.send({
      from: mailer.fromEmail,
      fromName: mailer.fromName,
      to: recipients,
      subject,
      html,
      text,
    });
  }

  return {
    configured: Boolean(mailer.url || (mailer.fromEmail && (mailer.ses?.accessKeyId || sesClient))),
    endpoints: Object.freeze({
      contact: '/api/contact',
      join: '/api/join',
      notify: '/api/notify',
    }),

    /**
     * POST /api/notify — authenticated transactional send (Bearer project token).
     * Body matches fsg-mailer: { project, template, to, vars, subProject?, list?, replyTo?, fromPublicForm? }
     * Also supports action: 'consent' | 'opt-in'.
     */
    async notify({
      template,
      to,
      vars = {},
      subProject,
      list,
      replyTo,
      fromPublicForm,
      action,
      email,
      name,
      marketing,
      marketingConsent,
      project = config.project,
    } = {}) {
      if (action === 'consent' || action === 'opt-in') {
        return mailerFetch('/api/notify', {
          bearer: true,
          body: {
            project,
            action,
            email,
            name,
            list,
            marketing,
            marketingConsent,
          },
        });
      }
      if (!template || !MAILER_NOTIFY_TEMPLATES.includes(template)) {
        const err = new Error(`template must be one of ${MAILER_NOTIFY_TEMPLATES.join(', ')}`);
        err.status = 422;
        err.code = 'unknown_template';
        throw err;
      }
      const recipients = (Array.isArray(to) ? to : [to])
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean);
      if (!recipients.length) {
        const err = new Error('recipient required');
        err.status = 422;
        err.code = 'invalid_recipients';
        throw err;
      }
      return mailerFetch('/api/notify', {
        bearer: true,
        body: {
          project,
          template,
          to: recipients,
          vars,
          ...(subProject ? { subProject } : {}),
          ...(list ? { list } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...(fromPublicForm ? { fromPublicForm: true } : {}),
        },
      });
    },

    /** POST /api/contact — public contact form shape used by project sites. */
    async contact({
      email,
      name,
      message,
      company,
      phone,
      fields,
      formName,
      page,
      captchaToken,
      website = '',
      project = config.project,
      origin,
    } = {}) {
      return mailerFetch('/api/contact', {
        origin,
        body: {
          project,
          email,
          name,
          message,
          company,
          phone,
          fields,
          formName,
          page,
          captchaToken,
          website, // honeypot — must stay empty
        },
      });
    },

    /** POST /api/join — public join / double opt-in (projects with publicJoin). */
    async join({
      email,
      name,
      list,
      marketingConsent,
      captchaToken,
      website = '',
      project = config.project,
      origin,
    } = {}) {
      return mailerFetch('/api/join', {
        origin,
        body: {
          project,
          email,
          name,
          list,
          marketingConsent,
          captchaToken,
          website,
        },
      });
    },

    /**
     * Record a contact via fsg-mailer consent (no Brevo). Requires FSG_MAILER_URL + token.
     */
    async upsertContact({
      email,
      tenant = MAIN_TENANT,
      role = 'participant',
      attributes = {},
      name = '',
      list,
    } = {}) {
      assertTenant(tenant);
      const clean = String(email || '').trim().toLowerCase();
      if (!clean.includes('@')) {
        const err = new Error('valid email required');
        err.status = 400;
        throw err;
      }
      if (!mailer.url) {
        throw new FsgConfigError(
          'FSG_MAILER_URL is required for contact upsert (Brevo removed; use fsg-mailer)',
        );
      }
      return this.notify({
        action: 'consent',
        email: clean,
        name: name || attributes.NAME || '',
        list,
        marketing: true,
        marketingConsent: true,
        project: config.project,
      });
    },

    /**
     * Convenience wrapper: when FSG_MAILER_URL is set, sends via /api/notify with template
     * `notice` (or an explicit template). Otherwise falls back to direct SES.
     * Does not invent /send.
     */
    async send({
      to,
      subject,
      html,
      text,
      tenant = MAIN_TENANT,
      tags = [],
      template = 'notice',
      vars,
      subProject,
      name = '',
    }) {
      assertTenant(tenant);
      void tags;
      void html;

      if (mailer.url) {
        const recipients = Array.isArray(to) ? to : [to];
        return this.notify({
          template: MAILER_NOTIFY_TEMPLATES.includes(template) ? template : 'notice',
          to: recipients,
          subProject,
          vars: {
            subject: subject || '',
            body: text || '',
            name,
            email: String(recipients[0] || '').trim().toLowerCase(),
            ...(vars || {}),
          },
        });
      }
      return sendViaSes({ to, subject, html, text });
    },
  };
}
