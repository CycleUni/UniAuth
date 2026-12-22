import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMail } from '../src/mail/render';
import { handleMailQueue, MailjetRejected, MailNotConfigured, processMailMessage } from '../src/mail/queue';
import type { MailMessage } from '../src/mail/types';
import { d1 } from './pg';

const link: MailMessage = {
  type: 'account_link',
  kind: 'verifyEmail',
  to: 'a@example.com',
  name: 'Ann',
  lang: 'en',
  path: '/account/verify-email?id=1&token=abc',
};
const site = { ...env, SITE_ORIGIN: 'https://cycleuni.com', ABOUT_CYCLEUNI: 'https://cycleuni.com/about/' };
const live = { ...env, MAILJET_API_KEY: 'key', MAILJET_SECRET_KEY: 'secret' };

describe('mail rendering', () => {
  it('builds the link against the site origin, in the recipient language', () => {
    const en = buildMail(link, site);
    expect(en?.subject).toBe('CycleUni — confirm your email address');
    expect(en?.text).toContain('https://cycleuni.com/account/verify-email?id=1&token=abc');
    const zh = buildMail({ ...link, lang: 'zh-TW' }, site);
    expect(zh?.subject).toBe('CycleUni：請驗證你的 Email');
  });

  it('escapes every interpolated value in the HTML part and strips line breaks from header fields', () => {
    const m = buildMail({ ...link, name: 'Ann\r\nBcc: x@evil.test', path: '/account/x?a=1&b="><script>' }, site);
    expect(m?.name).toBe('Ann Bcc: x@evil.test');
    expect(m?.html).not.toContain('<script>');
    expect(m?.html).toContain('&amp;b=&quot;&gt;&lt;script&gt;');
  });

  it('refuses a link path that could leave the site', () => {
    expect(buildMail({ ...link, path: '//evil.test/x' }, site)).toBeNull();
    expect(buildMail({ ...link, path: 'https://evil.test/x' }, site)).toBeNull();
  });

  it('renders the "you already have an account" notice with sign-in and reset links', () => {
    const m = buildMail({ type: 'account_exists', to: 'a@example.com', name: '', lang: 'en' }, site);
    expect(m?.text).toContain('https://cycleuni.com/account/login');
    expect(m?.text).toContain('https://cycleuni.com/account/forgot-password');
  });

  it('renders a school sign-in detail from the catalog in the mail language', () => {
    const notice = (lang: 'en' | 'zh-TW' | 'zh-HK') =>
      buildMail(
        {
          type: 'security_notice',
          kind: 'identityLinked',
          to: 'a@example.com',
          name: '',
          lang,
          detail: 'TW-ONU',
          detailKey: 'schoolSignIn',
        },
        site,
      );
    expect(notice('en')?.text).toContain('School sign-in (TW-ONU)');
    expect(notice('zh-TW')?.text).toContain('學校登入（TW-ONU）');
    expect(notice('zh-TW')?.text).not.toContain('School sign-in');
    expect(notice('zh-HK')?.text).toContain('學校登入（TW-ONU）');
    // A provider name stays as it is in every language.
    const google = buildMail(
      { type: 'security_notice', kind: 'identityLinked', to: 'a@example.com', name: '', lang: 'zh-HK', detail: 'Google' },
      site,
    );
    expect(google?.text).toContain('Google');
  });

  it('keeps an admin-written reason verbatim inside a frame in the recipient language', () => {
    const m = buildMail(
      {
        type: 'school_notice',
        kind: 'studentIdRejected',
        to: 'a@example.com',
        name: '',
        lang: 'en',
        schoolName: 'On University',
        reason: '照片不清楚，請重新上傳',
      },
      site,
    );
    expect(m?.subject).toBe('CycleUni — your student ID was not approved');
    expect(m?.text).toContain('Reason: 照片不清楚，請重新上傳');
  });
});

describe('mail layout', () => {
  const html = (m: MailMessage, over: Partial<typeof env> = {}) => buildMail(m, { ...site, ...over })?.html ?? '';

  it('renders the three languages, with html lang and a localised subject, preheader and button', () => {
    const hk = buildMail({ ...link, lang: 'zh-HK' }, site);
    expect(hk?.subject).toBe('CycleUni：請驗證你的電郵地址');
    expect(hk?.html).toContain('<html lang="zh-HK"');
    expect(hk?.html).toContain('<title>CycleUni：請驗證你的電郵地址</title>');
    expect(hk?.html).toContain('驗證電郵</a>');
    expect(hk?.html).toContain('驗證你的電郵地址，完成建立帳戶。');
    expect(buildMail({ ...link, lang: 'zh-TW' }, site)?.html).toContain('<html lang="zh-TW"');
    expect(html(link)).toContain('<html lang="en"');
  });

  it('puts the main action in a bulletproof button, repeats the full URL, and keeps the text part link-based', () => {
    const url = 'https://cycleuni.com/account/verify-email?id=1&token=abc';
    const m = buildMail(link, site);
    expect(m?.html).toContain('bgcolor="#1c2140"');
    expect(m?.html).toContain(`<a class="btn1" href="${url.replace('&', '&amp;')}" style="display:inline-block;padding:10px 20px`);
    expect(m?.html).toContain('If the button does not work, copy this link');
    expect(m?.html).toContain(`>${url.replace('&', '&amp;')}</a></p>`);
    expect(m?.text).toBe(
      [
        'Thanks for creating a CycleUni account! Follow the link below to confirm this email address (valid for 24 hours):',
        '',
        url,
        '',
        'If you did not sign up, ignore this email — nothing will happen.',
      ].join('\n'),
    );
    expect(m?.text).not.toContain('<');
  });

  it('gives security notices an outline reset button and account_exists a primary sign-in button', () => {
    const notice = html({ type: 'security_notice', kind: 'passwordChanged', to: 'a@example.com', name: '', lang: 'en' });
    expect(notice).toContain('border:1px solid #868ca3');
    expect(notice).toContain('class="btn2"');
    expect(notice).not.toContain('#1E5C46'); // the old green frame is gone
    expect(notice).toContain('Reset password</a>');
    const exists = html({ type: 'account_exists', to: 'a@example.com', name: '', lang: 'zh-HK' });
    expect(exists).toContain('登入</a>');
    expect(exists).toContain('https://cycleuni.com/account/login');
  });

  it('has a footer with the recipient, terms and privacy links per language, and no support line unless configured', () => {
    const en = html(link);
    expect(en).toContain('sent to <strong');
    expect(en).toContain('a@example.com</strong>');
    expect(en).toContain('href="https://cycleuni.com/about/en/terms"');
    expect(en).toContain('href="https://cycleuni.com/about/en/privacy"');
    expect(html(link, { MAIL_SUPPORT: '' })).not.toContain('Questions?');
    const hk = html({ ...link, lang: 'zh-HK' });
    // No zh-HK terms/privacy document exists: the zh-HK footer label links to the root Chinese document as a fallback.
    expect(hk).toContain('href="https://cycleuni.com/about/terms"');
    expect(hk).toContain('href="https://cycleuni.com/about/privacy"');
    expect(hk).not.toContain('/about/zh-HK/');
    expect(hk).toContain('私隱聲明</a>');
    const tw = html({ ...link, lang: 'zh-TW' });
    expect(tw).toContain('href="https://cycleuni.com/about/terms"');
    expect(tw).toContain('隱私權政策</a>');
    expect(html(link, { MAIL_SUPPORT: 'help@cycleuni.com' })).toContain('Questions? <a class="foot-lnk" href="mailto:help@cycleuni.com"');
    expect(html(link, { ABOUT_CYCLEUNI: 'http://insecure.test/about/' })).not.toContain('insecure.test');
  });

  it('the configured support mailbox (wrangler vars: support@cycleuni.com) shows in every language', () => {
    expect(env.MAIL_SUPPORT).toBe('support@cycleuni.com');
    for (const lang of ['en', 'zh-TW', 'zh-HK'] as const) {
      expect(html({ ...link, lang })).toContain('<a class="foot-lnk" href="mailto:support@cycleuni.com"');
    }
  });

  it('an empty, blank or missing MAIL_SUPPORT leaves no support line and no dangling "Questions?" in any language', () => {
    for (const MAIL_SUPPORT of [undefined, '', '   ', '\n']) {
      for (const lang of ['en', 'zh-TW', 'zh-HK'] as const) {
        const out = html({ ...link, lang }, { MAIL_SUPPORT });
        expect(out).not.toMatch(/Questions\?|有問題|有查詢|mailto:|\{address\}/);
        expect(out).toContain('cycleuni.com</p>'); // the footer still ends with the site domain
      }
    }
  });

  it('escapes the recipient address, the passkey name and the support text in the HTML', () => {
    const m = buildMail(
      { type: 'passkey_added', to: '"><img src=x>@example.com', name: '', lang: 'en', passkeyName: '<b>key</b>' },
      { ...site, MAIL_SUPPORT: '<i>us</i>' },
    );
    expect(m?.html).not.toContain('<img');
    expect(m?.html).not.toContain('<b>key');
    expect(m?.html).not.toContain('<i>us');
    expect(m?.html).toContain('&lt;b&gt;key&lt;/b&gt;');
  });

  it('has a hidden preheader and colours on every cell', () => {
    const m = html(link);
    expect(m).toContain('display:none');
    expect(m).toContain('Confirm your email address to finish creating your account.');
    expect(m).toContain('content="light dark"');
    // The hosted pages' design language: paper ground, white hairline card, brand mark beside the ink wordmark.
    expect(m).toContain('bgcolor="#f5f6f8"');
    expect(m).toContain('border:1px solid #dfe2ea;border-radius:4px');
    // Inline SVG mark, geometry verbatim from vendor/cycleuni-logo/cycleuni-icon-transparent-light.svg: the open C arc
    // and the tomato dot, viewBox cropped to the ink so 32px is the visible height (--logo-h on the hosted pages).
    // Decorative (aria-hidden); the text wordmark is the readable brand name and stays complete in clients that
    // strip inline SVG. It is set in the logo's own type (vendor/cycleuni-logo/README.md): Plus Jakarta Sans first
    // in the stack, "Cycle" ExtraBold 800 and "Uni" Medium 500, as in the outlined lockup.
    expect(m).toContain('<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="25 25 70 70" width="32" height="32"');
    expect(m).toContain('role="presentation" aria-hidden="true"');
    expect(m).toContain(
      '<path class="logo-arc" d="M76.01 39.51 A26 26 0 1 0 76.01 80.49" fill="none" stroke="#1c2140" stroke-width="14" stroke-linecap="round"/>',
    );
    expect(m).toContain('<circle cx="86" cy="60" r="7" fill="#e5533c"/></svg>');
    expect(m).toContain("font-family:'Plus Jakarta Sans',ui-sans-serif");
    expect(m).toContain('<span style="font-weight:800">Cycle</span><span style="font-weight:500">Uni</span></span></td></tr>');
    expect(m).not.toContain('font-weight:700;letter-spacing:-0.01em'); // the old uniform-weight wordmark is gone
    expect(m).toContain('.logo-arc{stroke:#f5f1e8!important}'); // dark mark arc, from the dark icon
    expect(m).toContain('@media (prefers-color-scheme:dark)');
    expect(m).toContain('.paper{background-color:#0f1226!important}');
    expect(m).not.toContain('#1E5C46');
    expect(m).not.toContain('border-radius:14px');
    expect(m.match(/<td /g)?.length).toBe(m.match(/<td [^>]*bgcolor=/g)?.length);
  });
});

describe('mail delivery', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends from services@cycleuni.com through Mailjet', async () => {
    const calls: {
      url: string;
      body: { Messages: { From: { Email: string; Name: string }; To: { Email: string }[]; Subject: string }[] };
    }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      const body = typeof init?.body === 'string' ? init.body : '{}';
      calls.push({ url, body: JSON.parse(body) as (typeof calls)[number]['body'] });
      return Promise.resolve(Response.json({}));
    });
    await processMailMessage(link, live);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.mailjet.com/v3.1/send');
    expect(calls[0]?.body.Messages[0]).toMatchObject({
      From: { Email: 'services@cycleuni.com', Name: 'CycleUni' },
      To: [{ Email: 'a@example.com' }],
    });
  });

  it('development without Mailjet keys prints the mail and sends nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await processMailMessage(link, { ...env, ENVIRONMENT: 'development' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
  });

  it('outside development a missing Mailjet key throws (retry / DLQ), sends nothing and logs no body', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log');
    for (const ENVIRONMENT of ['production', 'test'] as const) {
      await expect(processMailMessage(link, { ...env, ENVIRONMENT })).rejects.toBeInstanceOf(MailNotConfigured);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('a production message without keys is retried, not acked, and not recorded as sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = { id: 'nokeys', attempts: 1, body: link, ack: vi.fn(), retry: vi.fn() };
    await handleMailQueue({ messages: [m] } as unknown as MessageBatch<MailMessage>, { ...env, ENVIRONMENT: 'production' });
    expect(m.retry).toHaveBeenCalled();
    expect(m.ack).not.toHaveBeenCalled();
    expect(await d1.prepare('SELECT 1 AS x FROM mail_sent WHERE message_id = ?').bind('nokeys').first()).toBeNull();
  });

  const message = (over: Partial<{ id: string; attempts: number }> = {}) => ({
    id: over.id ?? 'm1',
    attempts: over.attempts ?? 1,
    body: link,
    ack: vi.fn(),
    retry: vi.fn(),
  });
  const batch = (m: ReturnType<typeof message>) => ({ messages: [m] }) as unknown as MessageBatch<MailMessage>;

  it('acks a permanent refusal and retries a transient failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = vi.spyOn(globalThis, 'fetch');
    spy.mockResolvedValueOnce(new Response('bad address', { status: 400 }));
    const refused = message({ id: 'r1' });
    await handleMailQueue(batch(refused), live);
    expect(refused.ack).toHaveBeenCalled();
    expect(refused.retry).not.toHaveBeenCalled();

    spy.mockResolvedValueOnce(new Response('oops', { status: 503 }));
    const flaky = message({ id: 'r2' });
    await handleMailQueue(batch(flaky), live);
    expect(flaky.retry).toHaveBeenCalled();
    expect(flaky.ack).not.toHaveBeenCalled();
  });

  it('does not send a redelivered message twice', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    await handleMailQueue(batch(message({ id: 'dup' })), live);
    expect(spy).toHaveBeenCalledTimes(1);
    const again = message({ id: 'dup', attempts: 2 });
    await handleMailQueue(batch(again), live);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(again.ack).toHaveBeenCalled();
  });

  it('exposes MailjetRejected for permanent refusals', () => {
    expect(new MailjetRejected(422).status).toBe(422);
  });
});
