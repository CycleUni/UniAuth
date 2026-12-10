import type { Env } from '../env';
import { escapeHtml } from '../lib/html';
import { t } from './locales';
import type { MailLang, MailMessage } from './types';

export interface RenderedMail {
  to: string;
  name: string;
  subject: string;
  text: string;
  html: string;
}

/** Plain-text lines; a `{ url }` line becomes a link in the HTML part, a `{ button }` a bulletproof button (a bare URL in the text). */
type Line = string | { url: string } | { button: string; url: string; outline?: boolean };

const BRAND = { accent: '#1E5C46', soft: '#E7F0EA', ink: '#1e293b', muted: '#475569', ground: '#f4f6f4', white: '#ffffff' };

const FONTS: Record<MailLang, string> = {
  en: "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  'zh-TW':
    "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang TC','Microsoft JhengHei','Noto Sans TC',Roboto,Helvetica,Arial,sans-serif",
  'zh-HK':
    "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang HK','Microsoft JhengHei','Noto Sans HK',Roboto,Helvetica,Arial,sans-serif",
};

/** One line, no control characters: for display names and subjects (blocks header injection). */
export function oneLine(value: string | null | undefined): string {
  return (value ?? '').split(/\s+/).filter(Boolean).join(' ');
}

export type MailEnv = Pick<Env, 'SITE_ORIGIN' | 'ABOUT_CYCLEUNI'> & { MAIL_SUPPORT?: string | undefined };

interface Frame {
  origin: string;
  lang: MailLang;
  to: string;
  name: string;
  subject: string;
  preheader: string;
  lines: Line[];
  env: MailEnv;
}

const link = (href: string, label: string, style = `color:${BRAND.accent}`) =>
  `<a href="${escapeHtml(href)}" style="${style};text-decoration:underline">${escapeHtml(label)}</a>`;

/** Table-cell button: coloured cell + a link that fills it, so it holds up in Outlook, Gmail and Apple Mail without modern CSS. */
function button(label: string, url: string, outline: boolean): string {
  const fg = outline ? BRAND.accent : BRAND.white;
  const bg = outline ? BRAND.white : BRAND.accent;
  const border = outline ? `border:2px solid ${BRAND.accent};` : '';
  const pad = outline ? '10px 22px' : '12px 24px';
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 4px"><tr>` +
    `<td align="center" bgcolor="${bg}" style="background-color:${bg};border-radius:8px;${border}mso-padding-alt:${pad}">` +
    `<a href="${escapeHtml(url)}" style="display:inline-block;padding:${pad};min-height:20px;line-height:20px;font-size:15px;font-weight:700;` +
    `color:${fg};background-color:${bg};border-radius:8px;text-decoration:none">${escapeHtml(label)}</a>` +
    `</td></tr></table>`
  );
}

const MAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function footer({ lang, to, env, origin }: Pick<Frame, 'lang' | 'to' | 'env' | 'origin'>): string {
  const cell = `font-size:12px;line-height:1.6;color:${BRAND.muted}`;
  const auto = escapeHtml(t(lang, 'mail.footer.auto')).replace('{email}', `<strong style="color:${BRAND.ink}">${escapeHtml(to)}</strong>`);
  const about = env.ABOUT_CYCLEUNI.startsWith('https://') ? env.ABOUT_CYCLEUNI.replace(/\/*$/, '/') : null;
  const docs = about
    ? `<p style="margin:6px 0 0;${cell}">${[
        ['terms', 'mail.footer.terms'],
        ['privacy', 'mail.footer.privacy'],
      ]
        .map(([page, key]) => link(`${about}${lang === 'en' ? 'en/' : ''}${page}`, t(lang, key as string)))
        .join(' · ')}</p>`
    : '';
  const support = oneLine(env.MAIL_SUPPORT);
  const supportLine = support
    ? `<p style="margin:6px 0 0;${cell}">${escapeHtml(t(lang, 'mail.footer.support')).replace(
        '{address}',
        MAIL_RE.test(support) ? link(`mailto:${support}`, support) : escapeHtml(support),
      )}</p>`
    : '';
  return (
    `<p style="margin:0;${cell}">${auto}</p>${docs}${supportLine}` +
    `<p style="margin:6px 0 0;${cell}">${escapeHtml(origin.replace(/^https?:\/\//, ''))}</p>`
  );
}

function render(f: Frame): RenderedMail {
  const { lang, lines } = f;
  const text = lines.map((l) => (typeof l === 'string' ? l : l.url)).join('\n');
  const body = lines
    .map((l) => {
      if (typeof l === 'string') {
        return l
          ? `<p style="margin:0 0 6px;color:${BRAND.ink}">${escapeHtml(l)}</p>`
          : '<div style="height:10px;line-height:10px;font-size:1px">&nbsp;</div>';
      }
      if ('button' in l) {
        const fallback =
          `<p style="margin:6px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">${escapeHtml(t(lang, 'mail.fallback'))}<br>` +
          `<a href="${escapeHtml(l.url)}" style="color:${BRAND.accent};word-break:break-all">${escapeHtml(l.url)}</a></p>`;
        return button(l.button, l.url, l.outline === true) + fallback;
      }
      const href = escapeHtml(l.url);
      return `<p style="margin:0 0 6px"><a href="${href}" style="color:${BRAND.accent};word-break:break-all">${href}</a></p>`;
    })
    .join('');
  const subject = oneLine(f.subject);
  const hide = 'display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all';
  // Tables, not flex/grid, and no image: it must look right in clients without modern CSS or with images blocked. Every cell
  // carries its own colours so a dark-mode client that inverts the page keeps the text readable.
  const html =
    `<!DOCTYPE html><html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="UTF-8">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">' +
    `<title>${escapeHtml(subject)}</title></head>` +
    `<body bgcolor="${BRAND.ground}" style="margin:0;padding:0;background-color:${BRAND.ground};color:${BRAND.ink};font-family:${FONTS[lang]};font-size:15px;line-height:1.6">` +
    `<div style="${hide}">${escapeHtml(f.preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.ground}" style="background-color:${BRAND.ground}"><tr><td align="center" bgcolor="${BRAND.ground}" style="padding:24px 12px;background-color:${BRAND.ground}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.white}" style="max-width:560px;background-color:${BRAND.white};border-radius:14px;overflow:hidden">` +
    `<tr><td bgcolor="${BRAND.accent}" style="background-color:${BRAND.accent};padding:18px 28px;color:#ffffff;font-size:20px;font-weight:700;letter-spacing:.3px">CycleUni</td></tr>` +
    `<tr><td bgcolor="${BRAND.white}" style="background-color:${BRAND.white};padding:26px 28px;color:${BRAND.ink}">${body}</td></tr>` +
    `<tr><td bgcolor="${BRAND.soft}" style="background-color:${BRAND.soft};padding:16px 28px">${footer(f)}</td></tr>` +
    '</table></td></tr></table></body></html>';
  return { to: f.to, name: oneLine(f.name), subject, text, html };
}

export function siteOrigin(env: Pick<Env, 'SITE_ORIGIN'>): string {
  return env.SITE_ORIGIN.replace(/\/+$/, '');
}

/** The mail for a queue message, or null when it is malformed and nothing should be sent. */
export function buildMail(msg: MailMessage, env: MailEnv): RenderedMail | null {
  const origin = siteOrigin(env);
  const frame = (subject: string, preheaderKey: string, lines: Line[]): RenderedMail =>
    render({ origin, lang: msg.lang, to: msg.to, name: msg.name, subject, preheader: t(msg.lang, preheaderKey), lines, env });
  const lang = msg.lang;
  switch (msg.type) {
    case 'account_link': {
      if (!msg.to || !msg.path.startsWith('/') || msg.path.startsWith('//')) return null;
      return frame(t(lang, `${msg.kind}.subject`), `${msg.kind}.preheader`, [
        t(lang, `${msg.kind}.intro`),
        '',
        { button: t(lang, `${msg.kind}.button`), url: `${origin}${msg.path}` },
        '',
        t(lang, `${msg.kind}.ignore`),
      ]);
    }
    case 'school_notice': {
      if (!msg.to) return null;
      const school = oneLine(msg.schoolName);
      const date = msg.expiresAt === undefined ? '' : new Date(msg.expiresAt).toISOString().slice(0, 10);
      const fill = (key: string) => t(lang, key).replace('{school}', school).replace('{date}', date);
      const reason = oneLine(msg.reason);
      return frame(fill(`schoolNotice.${msg.kind}.subject`), `schoolNotice.${msg.kind}.preheader`, [
        fill(`schoolNotice.${msg.kind}.intro`),
        ...(reason ? [t(lang, 'schoolNotice.reason').replace('{reason}', reason)] : []),
        '',
        fill(`schoolNotice.${msg.kind}.next`),
      ]);
    }
    case 'account_exists': {
      if (!msg.to) return null;
      return frame(t(lang, 'accountExists.subject'), 'accountExists.preheader', [
        t(lang, 'accountExists.intro'),
        '',
        t(lang, 'accountExists.signIn'),
        { button: t(lang, 'accountExists.signInButton'), url: `${origin}/account/login` },
        '',
        t(lang, 'accountExists.reset'),
        { button: t(lang, 'accountExists.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
        '',
        t(lang, 'accountExists.ignore'),
      ]);
    }
    case 'passkey_added': {
      if (!msg.to) return null;
      return frame(t(lang, 'passkeyAdded.subject'), 'passkeyAdded.preheader', [
        t(lang, 'passkeyAdded.intro'),
        oneLine(msg.passkeyName),
        '',
        t(lang, 'passkeyAdded.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    case 'security_notice': {
      if (!msg.to) return null;
      return frame(t(lang, `notice.${msg.kind}.subject`), `notice.${msg.kind}.preheader`, [
        t(lang, `notice.${msg.kind}.intro`),
        ...(msg.detail ? [oneLine(msg.detail)] : []),
        '',
        t(lang, 'notice.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    default:
      return null;
  }
}
