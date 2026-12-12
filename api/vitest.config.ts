import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const migrations = await readD1Migrations('src/db/migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // A second, empty database for test/migration-copy.test.ts: old migrations are applied by hand, data seeded, then the new ones.
        d1Databases: { MIGRATION_DB: 'migration-copy-test-db' },
        bindings: {
          ENVIRONMENT: 'test',
          SECRET_KEY: 'test-secret-key-0123456789abcdef-0123456789abcdef',
          TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
          ABOUT_CYCLEUNI: 'https://cycleuni.com/about/',
          ABOUT_UNIBOOKS: 'https://unibooks.app/about/',
          ABOUT_UNICOU: 'https://unicou.app/about/',
          MAIL_SUPPORT: 'support@cycleuni.com',
          TURNSTILE_SECRET: 'test-turnstile-secret',
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['test/setup.ts'], testTimeout: 30_000 },
});
