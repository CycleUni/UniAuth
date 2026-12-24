import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { TEST_DATABASE_URL } from './test/pg-url.ts';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // The tests run against a local Postgres (test/global-setup.ts creates it), reached through the same Hyperdrive binding as production.
        hyperdrives: { UNIAUTH_DB: TEST_DATABASE_URL },
        bindings: {
          ENVIRONMENT: 'test',
          SECRET_KEY: 'test-secret-key-0123456789abcdef-0123456789abcdef',
          TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
          ABOUT_CYCLEUNI: 'https://cycleuni.com/about/',
          ABOUT_UNIBOOKS: 'https://unibooks.app/about/',
          ABOUT_UNICOU: 'https://unicou.app/about/',
          MAIL_SUPPORT: 'support@cycleuni.com',
          TURNSTILE_SECRET: 'test-turnstile-secret',
          // wrangler.jsonc carries the production ids, and .dev.vars may carry local overrides; pin all test bindings here.
          SITE_ORIGIN: 'https://cycleuni.com',
          RP_ID: 'cycleuni.com',
          // A test sets what it needs (test/helpers.ts setClient, setOff).
          CLIENT_ORIGINS: '',
          CLIENT_REDIRECT_URIS: '',
          CLIENT_GOOGLE_AUDIENCES: '',
          CLIENT_APPLE_AUDIENCES: '',
          CLIENTS_OFF: '',
          MAIL_FROM: 'services@cycleuni.com',
          MAIL_FROM_NAME: 'CycleUni',
          MAILJET_API_KEY: '',
          MAILJET_SECRET_KEY: '',
          MAILJET_SANDBOX: '',
          SECRET_KEY_ID: 'k1',
          SECRET_KEY_PREVIOUS: '',
          SECRET_KEY_PREVIOUS_ID: '',
          GOOGLE_CLIENT_IDS: '',
          // The suite's Google tokens carry no nonce (they play the native app flow); test/oidc-nonce.test.ts turns the exemption off.
          // Reads after a database write are never stale in the suite (test/edge-cache.test.ts turns the cache on).
          EDGE_CACHE: '0',
          GOOGLE_NATIVE_CLIENT_IDS: 'gid.apps.googleusercontent.com',
          APPLE_CLIENT_IDS: '',
          APPLE_SERVICES_ID: '',
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    setupFiles: ['test/setup.ts'],
    // One database for every file: files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    // postgres.js' Workers socket shim reports a socket it closed itself ("This socket has been closed.", "Stream was cancelled.") as
    // an error after the client stopped listening. Noise from closing a client, never a failed query (that rejects the query itself).
    onUnhandledError: (error) => !socketShimNoise(error),
  },
});

function socketShimNoise(error: { message?: unknown; stack?: unknown }): boolean {
  const message = typeof error.message === 'string' ? error.message : '';
  const stack = typeof error.stack === 'string' ? error.stack : '';
  return ['This socket has been closed.', 'Stream was cancelled.'].includes(message) && stack.includes('postgres/cf/polyfills.js');
}
