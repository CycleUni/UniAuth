import type { z } from 'zod';
import { AppError } from './errors';

/** Parse untrusted input; a failure becomes common.errValidation with per-field codes (the first issue per field). */
export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields: Record<string, string> = {};
  for (const issue of result.error.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issue.code;
  }
  throw new AppError('common.errValidation', fields);
}

/** Ids per `IN (...)` query: Postgres would take far more (65535 parameters), this keeps one statement small. */
export const IN_LIST_CHUNK = 100;
export function chunk<T>(items: readonly T[], size: number = IN_LIST_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
