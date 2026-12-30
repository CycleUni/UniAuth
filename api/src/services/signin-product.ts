/**
 * The product a sign-in on the hosted page leads to: `client_id` of the `auth.login` audit row, the one row a sign-in writes (docs/09
 * Q7). It is what the page says, recorded and nothing else: it opens nothing, and a name that is no product is dropped, never refused.
 */
import * as z from 'zod';
import { PRODUCTS } from './standing';
import type { ClientId } from '../rpc/types';

export const signInProduct = z.enum(PRODUCTS).optional().catch(undefined);

/** The same, from where the browser goes after the sign-in: the authorize page names its product. */
export function productOfReturn(path: string): ClientId | undefined {
  const [page, query] = path.split('?', 2);
  return page === '/account/authorize' ? signInProduct.parse(new URLSearchParams(query).get('client_id') ?? undefined) : undefined;
}
