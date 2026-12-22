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

/* The hosted pages' design tokens (web/src/styles/tokens.css), inlined: mail clients take no external CSS.
   Ink navy carries text and the primary button, tomato is a graphic accent only, corners are 4px, and depth is a
   hairline, not a shadow. The dark values live in the <style> block in render() for clients that honor it. */
const BRAND = {
  ink: '#1c2140',
  ink2: '#454b66',
  muted: '#5a6078',
  paper: '#f5f6f8',
  surface: '#ffffff',
  line: '#dfe2ea',
  lineStrong: '#868ca3',
  signal: '#e5533c',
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
  const { lang, lines } = f;
  const text = lines.map((l) => (typeof l === 'string' ? l : l.url)).join('\n');
  const body = lines
    .map((l) => {
      if (typeof l === 'string') {
        return l
          ? `<p class="ink" style="margin:0 0 6px;color:${BRAND.ink}">${escapeHtml(l)}</p>`
          : '<div style="height:10px;line-height:10px;font-size:1px">&nbsp;</div>';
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
  // Tables, not flex/grid, and no image: it must look right in clients without modern CSS or with images blocked. Every cell
  // carries its own colors so a dark-mode client that inverts the page keeps the text readable. The frame mirrors the hosted
  // pages: paper ground, a white card with a hairline edge and 4px corners, a white header row over a hairline, and the
  // footer below the card. The header carries the brand mark as inline SVG (the open C arc and tomato dot from
  // vendor/cycleuni-logo/cycleuni-icon-transparent-light.svg) beside a text wordmark set in the logo's own type:
  // Plus Jakarta Sans, "Cycle" ExtraBold 800 and "Uni" Medium 500 (vendor/cycleuni-logo/README.md). The complete
  // lockup SVG is outlined paths, but email offers no reliable way to detect SVG support: hiding a text fallback
  // in CSS would leave Gmail (which strips SVG yet honors CSS) with an empty header, and showing it would duplicate
  // the wordmark in Apple Mail. So the mark is SVG and the wordmark is text in the logo font, which renders the
  // same in every client; clients that strip SVG (Gmail, Outlook) lose only the decorative, aria-hidden mark and
  // keep the complete wordmark, with no broken image and no leftover gap. The <style> block only adds the
  // dark tokens and narrow-screen padding for clients that honor it; inline styles stay the light default.
  const dark =
    '<style>@media (prefers-color-scheme:dark){' +
    '.paper{background-color:#0f1226!important}.card,.head,.body-cell{background-color:#171a33!important}' +
    '.card{border-color:#2a2f4d!important}.head{border-bottom-color:#2a2f4d!important}' +
    '.ink,.lnk,.brand{color:#f5f1e8!important}.muted{color:#9ea3ba!important}.foot-lnk{color:#c5c8d6!important}' +
    // Dark mark: the arc takes the dark icon's stroke (cycleuni-icon-transparent-dark.svg); the tomato dot is unchanged.
    '.logo-arc{stroke:#f5f1e8!important}' +
    'td.btn1,a.btn1{background-color:#f5f1e8!important;color:#1c2140!important;border-color:#f5f1e8!important}' +
    'td.btn2,a.btn2{background-color:#171a33!important;color:#f5f1e8!important;border-color:#6f7596!important}' +
    '}' +
    '@media only screen and (max-width:600px){.body-cell{padding:16px!important}.head{padding:14px 16px!important}.foot{padding:16px 4px 0!important}}' +
    '</style>';
  const html =
    `<!DOCTYPE html><html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="UTF-8">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">' +
    `<title>${escapeHtml(subject)}</title>${dark}</head>` +
    `<body class="paper" bgcolor="${BRAND.paper}" style="margin:0;padding:0;background-color:${BRAND.paper};color:${BRAND.ink};font-family:${FONTS[lang]};font-size:14px;line-height:1.6">` +
    `<div style="${hide}">${escapeHtml(f.preheader)}</div>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.paper}" style="background-color:${BRAND.paper}"><tr><td class="paper" align="center" bgcolor="${BRAND.paper}" style="padding:32px 16px;background-color:${BRAND.paper}">` +
    `<table class="card" role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${BRAND.surface}" style="max-width:560px;background-color:${BRAND.surface};border:1px solid ${BRAND.line};border-radius:4px">` +
    `<tr><td class="head" bgcolor="${BRAND.surface}" style="background-color:${BRAND.surface};border-bottom:1px solid ${BRAND.line};padding:16px 24px">` +
    // Inline brand mark, geometry verbatim from vendor/cycleuni-logo/cycleuni-icon-transparent-light.svg, with the
    // viewBox cropped to the ink (as the served web files are) so 32px is the visible height, matching --logo-h on
    // the hosted pages. Decorative only: the text wordmark beside it is the readable brand name, set in the logo
    // font (Plus Jakarta Sans; "Cycle" 800, "Uni" 500) and complete where a client strips the SVG. No @font-face:
    // most mail clients ignore it, so the stack names the logo font first and falls back to system faces, where the
    // 800/500 weight split still carries the wordmark's shape.
    '<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="25 25 70 70" width="32" height="32" role="presentation" aria-hidden="true" focusable="false" style="vertical-align:middle;margin-right:8px">' +
    `<path class="logo-arc" d="M76.01 39.51 A26 26 0 1 0 76.01 80.49" fill="none" stroke="${BRAND.ink}" stroke-width="14" stroke-linecap="round"/>` +
    `<circle cx="86" cy="60" r="7" fill="${BRAND.signal}"/></svg>` +
    `<span class="brand" style="color:${BRAND.ink};font-family:'Plus Jakarta Sans',ui-sans-serif,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:22px;vertical-align:middle">` +
    '<span style="font-weight:800">Cycle</span><span style="font-weight:500">Uni</span></span></td></tr>' +
    `<tr><td class="body-cell" bgcolor="${BRAND.surface}" style="background-color:${BRAND.surface};padding:24px;color:${BRAND.ink}">${body}</td></tr>` +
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
        ...(detail ? [detail] : []),
        '',
        t(lang, 'notice.notYou'),
        { button: t(lang, 'notice.resetButton'), url: `${origin}/account/forgot-password`, outline: true },
      ]);
    }
    default:
      return null;
  }
}
