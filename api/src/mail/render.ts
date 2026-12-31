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

/** Plain-text lines; a `{ url }` line becomes a link in the HTML part, a `{ button }` a bulletproof button (a bare URL in the text),
 *  a `{ detail }` a quiet panel for the value the mail is about (a passkey name, a masked address, a reason). */
type Line = string | { url: string } | { button: string; url: string; outline?: boolean } | { detail: string };

/* The hosted pages' design tokens (web/src/styles/tokens.css), inlined: mail clients take no external CSS.
   Ink navy carries text and the primary button, corners are 4px, and depth is a hairline, not a shadow. The dark
   values live in the <style> block in render() for clients that honor it. */
const BRAND = {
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

const FONTS: Record<MailLang, string> = {
  en: "'Plus Jakarta Sans',ui-sans-serif,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  'zh-TW':
    "'Plus Jakarta Sans',ui-sans-serif,-apple-system,'PingFang TC','Noto Sans TC','Microsoft JhengHei','Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  'zh-HK':
    "'Plus Jakarta Sans',ui-sans-serif,-apple-system,'PingFang HK','Noto Sans HK','Microsoft JhengHei','Segoe UI',Roboto,Helvetica,Arial,sans-serif",
};

/** One line, no control characters: for display names and subjects (blocks header injection). */
export function oneLine(value: string | null | undefined): string {
  return (value ?? '').split(/\s+/).filter(Boolean).join(' ');
}

/** The card's title: the subject without its "CycleUni — " / "CycleUni：" prefix (the wordmark above already says it). */
export function headline(subject: string): string {
  const rest = subject.replace(/^CycleUni\s*(?:—|-|：|:)\s*/, '');
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** The wordmark as PNG (mail clients such as Gmail and Outlook show no SVG), drawn on each theme's paper color so it stays readable
 *  on its own ground. Files: web/public/account/brand/mail/. */
const LOGO = { path: '/account/brand/mail/cycleuni-wordmark', width: 120, height: 32 };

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

/* Links are ink and underlined, as on the hosted pages: the underline, not a hue, says "link". */
const link = (href: string, label: string, cls = 'lnk', style = `color:${BRAND.ink}`) =>
  `<a class="${cls}" href="${escapeHtml(href)}" style="${style};text-decoration:underline;text-underline-offset:3px">${escapeHtml(label)}</a>`;

/** Table-cell button: colored cell + a link that fills it, so it holds up in Outlook, Gmail and Apple Mail without modern CSS.
 *  Primary is the ink fill with off-white text; the outline form is the hosted pages' bordered secondary button. */
function button(label: string, url: string, outline: boolean): string {
  const fg = outline ? BRAND.ink : BRAND.onInk;
  const bg = outline ? BRAND.surface : BRAND.ink;
  const border = outline ? `border:1px solid ${BRAND.lineStrong};` : `border:1px solid ${BRAND.ink};`;
  const pad = outline ? '9px 20px' : '10px 20px';
  const cls = outline ? 'btn2' : 'btn1';
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 4px"><tr>` +
    `<td class="${cls}" align="center" bgcolor="${bg}" style="background-color:${bg};border-radius:4px;${border}mso-padding-alt:${pad}">` +
    `<a class="${cls}" href="${escapeHtml(url)}" style="display:inline-block;padding:${pad};min-height:20px;line-height:20px;font-size:14px;font-weight:600;` +
    `color:${fg};background-color:${bg};border-radius:4px;text-decoration:none">${escapeHtml(label)}</a>` +
    `</td></tr></table>`
  );
}

const MAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function footer({ lang, to, env, origin }: Pick<Frame, 'lang' | 'to' | 'env' | 'origin'>): string {
  const cell = `font-size:13px;line-height:1.6;color:${BRAND.muted}`;
  const auto = escapeHtml(t(lang, 'mail.footer.auto')).replace(
    '{email}',
    `<strong class="ink" style="color:${BRAND.ink}">${escapeHtml(to)}</strong>`,
  );
  const about = env.ABOUT_CYCLEUNI.startsWith('https://') ? env.ABOUT_CYCLEUNI.replace(/\/*$/, '/') : null;
  // The About site publishes the documents in English (en/) and Chinese at the root; there is no zh-HK document, so a zh-HK
  // mail links to the root (zh-TW) document as an explicit fallback rather than to a zh-HK path that does not exist.
  const docs = about
    ? `<p class="muted" style="margin:6px 0 0;${cell}">${[
        ['terms', 'mail.footer.terms'],
        ['privacy', 'mail.footer.privacy'],
      ]
        .map(([page, key]) =>
          link(`${about}${lang === 'en' ? 'en/' : ''}${page}`, t(lang, key as string), 'foot-lnk', `color:${BRAND.ink2}`),
        )
        .join(' · ')}</p>`
    : '';
  const support = oneLine(env.MAIL_SUPPORT);
  const supportLine = support
    ? `<p class="muted" style="margin:6px 0 0;${cell}">${escapeHtml(t(lang, 'mail.footer.support')).replace(
        '{address}',
        MAIL_RE.test(support) ? link(`mailto:${support}`, support, 'foot-lnk', `color:${BRAND.ink2}`) : escapeHtml(support),
      )}</p>`
    : '';
  return (
    `<p class="muted" style="margin:0;${cell}">${auto}</p>${docs}${supportLine}` +
    `<p class="muted" style="margin:6px 0 0;${cell}">${escapeHtml(origin.replace(/^https?:\/\//, ''))}</p>`
  );
}

function render(f: Frame): RenderedMail {
  const { lang, lines, origin } = f;
  const text = lines.map((l) => (typeof l === 'string' ? l : 'detail' in l ? l.detail : l.url)).join('\n');
  const body = lines
    .map((l) => {
      if (typeof l === 'string') {
        return l
          ? `<p class="ink" style="margin:0 0 6px;color:${BRAND.ink}">${escapeHtml(l)}</p>`
          : '<div style="height:10px;line-height:10px;font-size:1px">&nbsp;</div>';
      }
      if ('detail' in l) {
        return (
          `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 6px"><tr>` +
          `<td class="sunken" bgcolor="${BRAND.sunken}" style="background-color:${BRAND.sunken};border-radius:4px;padding:10px 14px;color:${BRAND.ink};font-weight:600;word-break:break-word">` +
          `${escapeHtml(l.detail)}</td></tr></table>`
        );
      }
      if ('button' in l) {
        const fallback =
          `<p class="muted" style="margin:6px 0 0;font-size:12px;line-height:1.5;color:${BRAND.muted}">${escapeHtml(t(lang, 'mail.fallback'))}<br>` +
          `<a class="lnk" href="${escapeHtml(l.url)}" style="color:${BRAND.ink};text-decoration:underline;text-underline-offset:3px;word-break:break-all">${escapeHtml(l.url)}</a></p>`;
        return button(l.button, l.url, l.outline === true) + fallback;
      }
      const href = escapeHtml(l.url);
      return `<p style="margin:0 0 6px"><a class="lnk" href="${href}" style="color:${BRAND.ink};text-decoration:underline;text-underline-offset:3px;word-break:break-all">${href}</a></p>`;
    })
    .join('');
  const subject = oneLine(f.subject);
  const hide = 'display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all';
  const logo = (theme: 'light' | 'dark', style: string) =>
    `<img class="logo-${theme}" src="${escapeHtml(`${origin}${LOGO.path}-${theme}.png`)}" width="${LOGO.width}" height="${LOGO.height}" alt="CycleUni" ` +
    `style="${style}height:${LOGO.height}px;border:0;outline:none;text-decoration:none;font-size:20px;font-weight:800;line-height:${LOGO.height}px;color:${BRAND.ink}">`;
  // The dark wordmark stays hidden unless the dark rules apply; Outlook for Windows never sees it.
  const mark =
    logo('light', `display:block;width:${LOGO.width}px;`) +
    `<!--[if !mso]><!-->${logo('dark', 'display:none;width:0;max-height:0;overflow:hidden;mso-hide:all;')}<!--<![endif]-->`;
  // Tables, not flex/grid: it must look right in clients without modern CSS. With images blocked, the wordmark's alt text stands in.
  // Every cell carries its own colors so a dark-mode client that inverts the page keeps the text readable. The frame mirrors the
  // hosted pages: paper ground, the wordmark, a white card with a hairline edge and 4px corners, and the footer below the card.
  // The <style> block only adds the dark tokens and narrow-screen padding for clients that honor it; inline styles stay the light default.
  const dark =
    '<style>@media (prefers-color-scheme:dark){' +
    '.paper{background-color:#0f1226!important}.card,.body-cell{background-color:#171a33!important}' +
    '.card{border-color:#2a2f4d!important}.sunken{background-color:#1f2340!important;color:#f5f1e8!important}' +
    '.ink,.lnk{color:#f5f1e8!important}.muted{color:#9ea3ba!important}.foot-lnk{color:#c5c8d6!important}' +
    '.logo-light{display:none!important}' +
    `.logo-dark{display:block!important;width:${LOGO.width}px!important;max-height:none!important;overflow:visible!important;color:#f5f1e8!important}` +
    'td.btn1,a.btn1{background-color:#f5f1e8!important;color:#1c2140!important;border-color:#f5f1e8!important}' +
    'td.btn2,a.btn2{background-color:#171a33!important;color:#f5f1e8!important;border-color:#6f7596!important}' +
    '}' +
    '@media only screen and (max-width:600px){.body-cell{padding:16px!important}.foot{padding:16px 4px 0!important}}' +
    '</style>';
  const html =
    `<!DOCTYPE html><html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="UTF-8">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    `<title>${escapeHtml(subject)}</title>${dark}</head>` +
    `<body class="paper" bgcolor="${BRAND.paper}" style="margin:0;padding:0;background-color:${BRAND.paper};color:${BRAND.ink};font-family:${FONTS[lang]};font-size:14px;line-height:1.6">` +
    `<div style="${hide}">${escapeHtml(f.preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.paper}" style="background-color:${BRAND.paper}"><tr><td class="paper" align="center" bgcolor="${BRAND.paper}" style="padding:32px 16px;background-color:${BRAND.paper}">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.paper}" style="max-width:560px;background-color:${BRAND.paper}">` +
    `<tr><td class="paper" bgcolor="${BRAND.paper}" style="background-color:${BRAND.paper};padding:0 0 20px">${mark}</td></tr></table>` +
    `<table class="card" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.surface}" style="max-width:560px;background-color:${BRAND.surface};border:1px solid ${BRAND.line};border-radius:4px">` +
    `<tr><td class="body-cell" bgcolor="${BRAND.surface}" style="background-color:${BRAND.surface};padding:24px;color:${BRAND.ink}">` +
    `<h1 class="ink" style="margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:700;color:${BRAND.ink}">${escapeHtml(headline(subject))}</h1>` +
    `${body}</td></tr>` +
    '</table>' +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.paper}" style="max-width:560px;background-color:${BRAND.paper}">` +
    `<tr><td class="paper foot" bgcolor="${BRAND.paper}" style="background-color:${BRAND.paper};padding:24px 4px 0">${footer(f)}</td></tr></table>` +
    '</td></tr></table></body></html>';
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
      const school = oneLine(msg.schoolName);
      const words = (key: string) =>
        school && msg.kind === 'verifyEmail'
          ? t(lang, `verifyEmail.school.${key}`).replace('{school}', school)
          : t(lang, `${msg.kind}.${key}`);
      return frame(t(lang, `${msg.kind}.subject`), `${msg.kind}.preheader`, [
        words('intro'),
        '',
        { button: t(lang, `${msg.kind}.button`), url: `${origin}${msg.path}` },
        '',
        ...(msg.schoolPassword && msg.kind === 'passwordReset' ? [t(lang, 'passwordReset.school'), ''] : []),
        words('ignore'),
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
    case 'school_staff': {
      if (!msg.to) return null;
      const school = oneLine(msg.schoolName);
      const fill = (key: string) => t(lang, `schoolStaff.${msg.kind}.${key}`).replace('{school}', school);
      const link: Line[] = [];
      if (msg.kind === 'invite') {
        if (!msg.path?.startsWith('/') || msg.path.startsWith('//')) return null;
        link.push({ button: fill('button'), url: `${origin}${msg.path}` }, '');
      }
      return frame(fill('subject'), `schoolStaff.${msg.kind}.preheader`, [fill('intro'), '', ...link, fill('next')]);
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
      // A school sign-in detail is a school id rendered through the catalog; other details (a masked address, "Google") are
      // language-neutral values shown as they are.
      const detail =
        msg.detail && msg.detailKey === 'schoolSignIn'
          ? t(lang, 'notice.identityLinked.school').replace('{school}', oneLine(msg.detail))
          : msg.detail
            ? oneLine(msg.detail)
            : '';
      return frame(t(lang, `notice.${msg.kind}.subject`), `notice.${msg.kind}.preheader`, [
        t(lang, `notice.${msg.kind}.intro`),
        ...(detail ? [{ detail }] : []),
        '',
        t(lang, 'notice.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    default:
      return null;
  }
}
