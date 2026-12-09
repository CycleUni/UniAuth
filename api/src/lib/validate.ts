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

/** D1 allows at most 100 bound parameters per query, so big IN (...) lists go in slices. */
export const D1_MAX_PARAMS = 100;
export function chunk<T>(items: readonly T[], size: number = D1_MAX_PARAMS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();
