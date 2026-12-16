import type { Sql } from 'postgres';

export const MIGRATIONS_DIR: string;
export function applyMigrations(sql: Sql, dir?: string, log?: (line: string) => void): Promise<void>;
