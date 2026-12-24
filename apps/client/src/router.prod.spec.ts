import { matchRoutes } from 'react-router';
import { expect, it, vi } from 'vitest';
import { router } from './router';

// Before the import above runs, as in a production build.
vi.hoisted(() => vi.stubEnv('DEV', false));

it('answers /dev/emails with the not-found page in production', () => {
  expect(matchRoutes(router.routes, '/dev/emails')?.at(-1)?.route.path).toBe('*');
});
