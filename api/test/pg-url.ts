/** The local Postgres the tests use (see test/global-setup.ts). */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://dev:dev@127.0.0.1:5432/uniauth_test';
