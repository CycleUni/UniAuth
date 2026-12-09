import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('schema', () => {
  it('seeds the two products', async () => {
    const { results } = await env.UNIAUTH_DB.prepare('SELECT id FROM clients ORDER BY id').all<{ id: string }>();
    expect(results.map((r) => r.id)).toEqual(['unibooks', 'unicou']);
  });

  it('keeps e-mail unique only among live accounts', async () => {
    const insert = (id: string, deleted: number | null) =>
      env.UNIAUTH_DB.prepare(
        'INSERT INTO users (id, email, display_name, created_at, updated_at, deleted_at) VALUES (?, ?, ?, 1, 1, ?)',
      ).bind(id, 'a@example.com', 'A', deleted);
    await insert('u1', 1).run();
    await insert('u2', null).run();
    await expect(insert('u3', null).run()).rejects.toThrow();
  });

  it('rejects an e-mail that is not lower-case', async () => {
    await expect(
      env.UNIAUTH_DB.prepare('INSERT INTO users (id, email, display_name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)')
        .bind('u9', 'Mixed@Example.com', 'M')
        .run(),
    ).rejects.toThrow();
  });

  it('requires a school id to be <region>-<code>', async () => {
    await env.UNIAUTH_DB.prepare("INSERT INTO regions (code, name) VALUES ('TW', 'Taiwan')").run();
    const insert = (id: string) =>
      env.UNIAUTH_DB.prepare(
        "INSERT INTO schools (id, region_code, code, name, email_domain, created_at, updated_at) VALUES (?, 'TW', 'NTU', 'NTU', ?, 1, 1)",
      ).bind(id, `${id}.edu.tw`);
    await expect(insert('WRONG').run()).rejects.toThrow();
    await insert('TW-NTU').run();
  });
});
