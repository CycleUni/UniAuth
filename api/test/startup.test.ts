/** What is done when an isolate starts instead of in its first request: start-up is not part of any request's CPU time. */
import { expect, it } from 'vitest';
import { app } from '../src/app';

it('has filed the routes before the first request', () => {
  // "SmartRouter + TrieRouter" once built, "SmartRouter" before.
  expect(app.router.name).toMatch(/^SmartRouter \+ /);
});
