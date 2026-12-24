import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// The full suite runs many jsdom files at once, and other work shares the machine:
// the default 1 s for `waitFor`/`findBy*` runs out before a first fetch has rendered.
// They still return as soon as the condition holds.
configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
