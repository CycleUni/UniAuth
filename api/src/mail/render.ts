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

/**
 * Plain-text lines. A `{ url }` line becomes a link in the HTML part, a `{ button }` a bulletproof button (a bare URL in the
 * text), a `{ detail }` line a quiet panel for the value the mail is about (a passkey name, a masked address, a reason).
 */
type Line = string | { url: string } | { button: string; url: string; outline?: boolean } | { detail: string };

/**
 * The hosted pages' tokens (web/src/styles/tokens.css), copied because a mail cannot load a stylesheet: navy ink on a cool
 * paper ground, white panels with a hairline edge, 4px corners, no shadow. `dark` is the same table for the dark theme, applied
 * by the <style> block in clients that honour prefers-color-scheme (Apple Mail, iOS Mail, Outlook for Mac, Outlook.com).
 */
const LIGHT = {
  ink: '#1c2140',
  ink2: '#454b66',
  muted: '#5a6078',
  paper: '#f5f6f8',
  surface: '#ffffff',
  sunken: '#eceef3',
  line: '#dfe2ea',
  lineStrong: '#868ca3',
  onInk: '#f5f1e8',
};
const DARK = {
  ink: '#f5f1e8',
  ink2: '#c5c8d6',
  muted: '#9ea3ba',
  paper: '#0f1226',
  surface: '#171a33',
  sunken: '#1f2340',
  line: '#2a2f4d',
  lineStrong: '#6f7596',
  onInk: '#1c2140',
};
const C = LIGHT;

/** Plus Jakarta Sans where it is installed (the pages ship it; a mail cannot), then each language's system faces. */
const FONTS: Record<MailLang, string> = {
  en: "'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  'zh-TW':
    "'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang TC','Microsoft JhengHei','Noto Sans TC',Roboto,Helvetica,Arial,sans-serif",
  'zh-HK':
    "'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang HK','Microsoft JhengHei','Noto Sans HK',Roboto,Helvetica,Arial,sans-serif",
};

/**
 * The wordmark as PNG (mail clients do not show SVG), drawn from the CycleUni logo repo on each theme's paper colour so a
 * client that darkens the page still shows it on its own ground. Served by the site: web/public/account/brand/mail/.
 */
const LOGO = { path: '/account/brand/mail/cycleuni-wordmark', width: 120, height: 32 };

/** One line, no control characters: for display names and subjects (blocks header injection). */
export function oneLine(value: string | null | undefined): string {
  return (value ?? '').split(/\s+/).filter(Boolean).join(' ');
}

/** The page title: the subject without its "CycleUni — " / "CycleUni：" prefix (the wordmark above already says it). */
export function headline(subject: string): string {
  const rest = subject.replace(/^CycleUni\s*(?:—|-|：|:)\s*/, '');
  return rest.charAt(0).toUpperCase() + rest.slice(1);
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

const link = (href: string, label: string, cls = 'c-ink2', color = C.ink2) =>
  `<a class="${cls}" href="${escapeHtml(href)}" style="color:${color};text-decoration:underline">${escapeHtml(label)}</a>`;

/**
 * Table-cell button, the pages' primary (navy, off-white text) or secondary (white, strong hairline) button. The coloured cell
 * plus a link that fills it holds up in Outlook, Gmail and Apple Mail without modern CSS.
 */
function button(label: string, url: string, outline: boolean): string {
  const fg = outline ? C.ink : C.onInk;
  const bg = outline ? C.surface : C.ink;
  const edge = outline ? C.lineStrong : C.ink;
  const cls = outline ? 'btn2' : 'btn';
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px"><tr>` +
    `<td class="${cls}" align="center" bgcolor="${bg}" style="background-color:${bg};border:1px solid ${edge};border-radius:4px;mso-padding-alt:11px 24px">` +
    `<a class="${cls}" href="${escapeHtml(url)}" style="display:inline-block;padding:11px 24px;line-height:20px;font-size:15px;font-weight:600;` +
    `color:${fg};background-color:${bg};border-radius:4px;text-decoration:none">${escapeHtml(label)}</a>` +
    `</td></tr></table>`
  );
}

const MAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function footer({ lang, to, env, origin }: Pick<Frame, 'lang' | 'to' | 'env' | 'origin'>): string {
  const cell = `font-size:12px;line-height:1.6;color:${C.muted}`;
  const auto = escapeHtml(t(lang, 'mail.footer.auto')).replace(
    '{email}',
    `<strong class="c-ink2" style="color:${C.ink2};font-weight:600">${escapeHtml(to)}</strong>`,
  );
  const about = env.ABOUT_CYCLEUNI.startsWith('https://') ? env.ABOUT_CYCLEUNI.replace(/\/*$/, '/') : null;
  const docs = about
    ? `<p class="c-muted" style="margin:8px 0 0;${cell}">${[
        ['terms', 'mail.footer.terms'],
        ['privacy', 'mail.footer.privacy'],
      ]
        .map(([page, key]) => link(`${about}${lang === 'en' ? 'en/' : ''}${page}`, t(lang, key as string)))
        .join(' · ')}</p>`
    : '';
  const support = oneLine(env.MAIL_SUPPORT);
  const supportLine = support
    ? `<p class="c-muted" style="margin:8px 0 0;${cell}">${escapeHtml(t(lang, 'mail.footer.support')).replace(
        '{address}',
        MAIL_RE.test(support) ? link(`mailto:${support}`, support) : escapeHtml(support),
      )}</p>`
    : '';
  return (
    `<p class="c-muted" style="margin:0;${cell}">${auto}</p>${docs}${supportLine}` +
    `<p class="c-muted" style="margin:8px 0 0;${cell}">${escapeHtml(origin.replace(/^https?:\/\//, ''))}</p>`
  );
}

/** Class rules for the dark theme (and Outlook.com's dark mode, which marks the page with data-ogsc/data-ogsb). */
function darkStyle(): string {
  const rules = [
    `.bg{background-color:${DARK.paper}!important}`,
    `.card{background-color:${DARK.surface}!important;border-color:${DARK.line}!important}`,
    `.c-ink{color:${DARK.ink}!important}`,
    `.c-ink2{color:${DARK.ink2}!important}`,
    `.c-muted{color:${DARK.muted}!important}`,
    `.sunken{background-color:${DARK.sunken}!important;color:${DARK.ink}!important}`,
    `.btn{background-color:${DARK.ink}!important;border-color:${DARK.ink}!important;color:${DARK.onInk}!important}`,
    `.btn2{background-color:${DARK.surface}!important;border-color:${DARK.lineStrong}!important;color:${DARK.ink}!important}`,
    '.logo-light{display:none!important}',
    `.logo-dark{display:block!important;width:${LOGO.width}px!important;max-height:none!important;overflow:visible!important}`,
  ];
  return (
    `<style>@media (prefers-color-scheme: dark){${rules.join('')}}` +
    rules.map((r) => `[data-ogsc] ${r.replace(/\{.*$/, '')}${r.slice(r.indexOf('{'))}`).join('') +
    '</style>'
  );
}

function render(f: Frame): RenderedMail {
  const { lang, lines, origin } = f;
  const text = lines.map((l) => (typeof l === 'string' ? l : 'detail' in l ? l.detail : l.url)).join('\n');
  const body = lines
    .map((l) => {
      if (typeof l === 'string') {
        return l
          ? `<p class="c-ink" style="margin:0 0 8px;color:${C.ink}">${escapeHtml(l)}</p>`
          : '<div style="height:12px;line-height:12px;font-size:1px">&nbsp;</div>';
      }
      if ('detail' in l) {
        return (
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 8px"><tr>` +
          `<td class="sunken" bgcolor="${C.sunken}" style="background-color:${C.sunken};border-radius:4px;padding:10px 14px;color:${C.ink};font-weight:600;word-break:break-word">` +
          `${escapeHtml(l.detail)}</td></tr></table>`
        );
      }
      if ('button' in l) {
        const fallback =
          `<p class="c-muted" style="margin:8px 0 0;font-size:12px;line-height:1.5;color:${C.muted}">${escapeHtml(t(lang, 'mail.fallback'))}<br>` +
          `<a class="c-ink2" href="${escapeHtml(l.url)}" style="color:${C.ink2};word-break:break-all">${escapeHtml(l.url)}</a></p>`;
        return button(l.button, l.url, l.outline === true) + fallback;
      }
      const href = escapeHtml(l.url);
      return `<p style="margin:0 0 8px"><a class="c-ink2" href="${href}" style="color:${C.ink2};word-break:break-all">${href}</a></p>`;
    })
    .join('');
  const subject = oneLine(f.subject);
  const hide = 'display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all';
  const logo = (theme: 'light' | 'dark', style: string) =>
    `<img class="logo-${theme}" src="${escapeHtml(`${origin}${LOGO.path}-${theme}.png`)}" width="${LOGO.width}" height="${LOGO.height}" alt="CycleUni" ` +
    `style="${style}height:${LOGO.height}px;border:0;outline:none;text-decoration:none;font-size:20px;font-weight:800;line-height:32px;color:${C.ink}">`;
  // The dark wordmark is hidden unless the dark rules apply; Outlook for Windows never sees it.
  const mark =
    logo('light', `display:block;width:${LOGO.width}px;`) +
    `<!--[if !mso]><!-->${logo('dark', `display:none;width:0;max-height:0;overflow:hidden;mso-hide:all;`)}<!--<![endif]-->`;
  // Tables, not flex/grid: it must look right in clients without modern CSS. Every cell carries its own colours, so a client
  // that ignores the <style> block (Gmail) shows the light theme as written, and one that darkens the page on its own still
  // has text and ground far apart. With images blocked, the wordmark's alt text stands in.
  const html =
    `<!DOCTYPE html><html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="UTF-8">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    `<title>${escapeHtml(subject)}</title>${darkStyle()}</head>` +
    `<body class="bg" bgcolor="${C.paper}" style="margin:0;padding:0;background-color:${C.paper};color:${C.ink};font-family:${FONTS[lang]};font-size:15px;line-height:1.6">` +
    `<div style="${hide}">${escapeHtml(f.preheader)}</div>` +
    `<table class="bg" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.paper}" style="background-color:${C.paper}"><tr><td class="bg" align="center" bgcolor="${C.paper}" style="padding:32px 16px 40px;background-color:${C.paper}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">` +
    `<tr><td class="bg" bgcolor="${C.paper}" style="padding:0 0 20px;background-color:${C.paper}">${mark}</td></tr>` +
    `<tr><td class="card" bgcolor="${C.surface}" style="background-color:${C.surface};border:1px solid ${C.line};border-radius:4px;padding:32px 32px 28px;color:${C.ink}">` +
    `<h1 class="c-ink" style="margin:0 0 16px;font-size:22px;line-height:1.3;font-weight:700;letter-spacing:-0.01em;color:${C.ink}">${escapeHtml(headline(subject))}</h1>` +
    `${body}</td></tr>` +
    `<tr><td class="bg" bgcolor="${C.paper}" style="padding:24px 4px 0;background-color:${C.paper}">${footer(f)}</td></tr>` +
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
        ...(reason ? [{ detail: t(lang, 'schoolNotice.reason').replace('{reason}', reason) }] : []),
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
        { detail: oneLine(msg.passkeyName) },
        '',
        t(lang, 'passkeyAdded.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    case 'security_notice': {
      if (!msg.to) return null;
      return frame(t(lang, `notice.${msg.kind}.subject`), `notice.${msg.kind}.preheader`, [
        t(lang, `notice.${msg.kind}.intro`),
        ...(msg.detail ? [{ detail: oneLine(msg.detail) }] : []),
        '',
        t(lang, 'notice.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    default:
      return null;
  }
}
