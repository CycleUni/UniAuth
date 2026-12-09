import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildMail } from '../src/mail/render';
import { handleMailQueue, MailjetRejected, processMailMessage } from '../src/mail/queue';
import type { MailMessage } from '../src/mail/types';

const link: MailMessage = {
  type: 'account_link',
  kind: 'verifyEmail',
  to: 'a@example.com',
  name: 'Ann',
  lang: 'en',
  path: '/account/verify-email?id=1&token=abc',
};
const live = { ...env, MAILJET_API_KEY: 'key', MAILJET_SECRET_KEY: 'secret' };

describe('mail rendering', () => {
  it('builds the link against the site origin, in the recipient language', () => {
    const en = buildMail(link, env);
    expect(en?.subject).toBe('CycleUni — confirm your email address');
    expect(en?.text).toContain('https://cycleuni.com/account/verify-email?id=1&token=abc');
    const zh = buildMail({ ...link, lang: 'zh-TW' }, env);
    expect(zh?.subject).toBe('CycleUni：請驗證你的 Email');
  });

  it('escapes every interpolated value in the HTML part and strips line breaks from header fields', () => {
    const m = buildMail({ ...link, name: 'Ann\r\nBcc: x@evil.test', path: '/account/x?a=1&b="><script>' }, env);
    expect(m?.name).toBe('Ann Bcc: x@evil.test');
    expect(m?.html).not.toContain('<script>');
    expect(m?.html).toContain('&amp;b=&quot;&gt;&lt;script&gt;');
  });

  it('refuses a link path that could leave the site', () => {
    expect(buildMail({ ...link, path: '//evil.test/x' }, env)).toBeNull();
    expect(buildMail({ ...link, path: 'https://evil.test/x' }, env)).toBeNull();
  });

  it('renders the "you already have an account" notice with sign-in and reset links', () => {
    const m = buildMail({ type: 'account_exists', to: 'a@example.com', name: '', lang: 'en' }, env);
    expect(m?.text).toContain('https://cycleuni.com/account/login');
    expect(m?.text).toContain('https://cycleuni.com/account/forgot-password');
  });
});

describe('mail delivery', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends from account@cycleuni.com through Mailjet', async () => {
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
      From: { Email: 'account@cycleuni.com', Name: 'CycleUni' },
      To: [{ Email: 'a@example.com' }],
    });
  });

  it('sends nothing, and logs no body, when Mailjet is not configured', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await processMailMessage(link, env);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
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
