import type { Env } from '../env';
import { escapeHtml } from '../lib/html';
import { t } from './locales';
import type { MailMessage } from './types';

export interface RenderedMail {
  to: string;
  name: string;
  subject: string;
  text: string;
  html: string;
}

/** Plain-text lines; a `{ url }` line becomes a link in the HTML part. */
type Line = string | { url: string };

const BRAND = { accent: '#1E5C46', soft: '#E7F0EA', ink: '#1e293b', muted: '#64748b', ground: '#f4f6f4' };

/** One line, no control characters: for display names and subjects (blocks header injection). */
export function oneLine(value: string | null | undefined): string {
  return (value ?? '').split(/\s+/).filter(Boolean).join(' ');
}

function render(origin: string, to: string, name: string, subject: string, lines: Line[]): RenderedMail {
  const text = lines.map((l) => (typeof l === 'string' ? l : l.url)).join('\n');
  const body = lines
    .map((l) => {
      if (typeof l === 'string') return l ? `<p style="margin:0 0 6px">${escapeHtml(l)}</p>` : '<div style="height:10px"></div>';
      const href = escapeHtml(l.url);
      return `<p style="margin:0 0 6px"><a href="${href}" style="color:${BRAND.accent};word-break:break-all">${href}</a></p>`;
    })
    .join('');
  const site = escapeHtml(origin);
  // Tables, not flex/grid, and no image: it must look right in clients without modern CSS or with images blocked.
  const html =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"></head>' +
    `<body style="margin:0;padding:0;background:${BRAND.ground};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:${BRAND.ink}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.ground}"><tr><td align="center" style="padding:24px 12px">` +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">' +
    `<tr><td style="background:${BRAND.accent};padding:18px 28px;color:#ffffff;font-size:20px;font-weight:700;letter-spacing:.3px">CycleUni</td></tr>` +
    `<tr><td style="padding:26px 28px">${body}</td></tr>` +
    `<tr><td style="background:${BRAND.soft};padding:14px 28px;font-size:12px;color:${BRAND.muted}">${site.replace(/^https?:\/\//, '')}</td></tr>` +
    '</table></td></tr></table></body></html>';
  return { to, name: oneLine(name), subject: oneLine(subject), text, html };
}

export function siteOrigin(env: Pick<Env, 'SITE_ORIGIN'>): string {
  return env.SITE_ORIGIN.replace(/\/+$/, '');
}

/** The mail for a queue message, or null when it is malformed and nothing should be sent. */
export function buildMail(msg: MailMessage, env: Pick<Env, 'SITE_ORIGIN'>): RenderedMail | null {
  const origin = siteOrigin(env);
  switch (msg.type) {
    case 'account_link': {
      if (!msg.to || !msg.path.startsWith('/') || msg.path.startsWith('//')) return null;
      return render(origin, msg.to, msg.name, t(msg.lang, `${msg.kind}.subject`), [
        t(msg.lang, `${msg.kind}.intro`),
        '',
        { url: `${origin}${msg.path}` },
        '',
        t(msg.lang, `${msg.kind}.ignore`),
      ]);
    }
    case 'account_exists': {
      if (!msg.to) return null;
      return render(origin, msg.to, msg.name, t(msg.lang, 'accountExists.subject'), [
        t(msg.lang, 'accountExists.intro'),
        '',
        t(msg.lang, 'accountExists.signIn'),
        { url: `${origin}/account/login` },
        '',
        t(msg.lang, 'accountExists.reset'),
        { url: `${origin}/account/forgot-password` },
        '',
        t(msg.lang, 'accountExists.ignore'),
      ]);
    }
    case 'passkey_added': {
      if (!msg.to) return null;
      return render(origin, msg.to, msg.name, t(msg.lang, 'passkeyAdded.subject'), [
        t(msg.lang, 'passkeyAdded.intro'),
        oneLine(msg.passkeyName),
        '',
        t(msg.lang, 'passkeyAdded.notYou'),
        { url: `${origin}/account/forgot-password` },
      ]);
    }
    case 'security_notice': {
      if (!msg.to) return null;
      return render(origin, msg.to, msg.name, t(msg.lang, `notice.${msg.kind}.subject`), [
        t(msg.lang, `notice.${msg.kind}.intro`),
        ...(msg.detail ? [oneLine(msg.detail)] : []),
        '',
        t(msg.lang, 'notice.notYou'),
        { url: `${origin}/account/forgot-password` },
      ]);
    }
    default:
      return null;
  }
}
