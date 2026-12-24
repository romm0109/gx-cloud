// ESLint for the whole workspace: `pnpm lint` (CI runs it on every pull request).
// Rules that today's code breaks in a few places are warnings for now, so CI stays green;
// turn each back to an error once its warnings are fixed (`pnpm lint` lists them).
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    // Build and test output, as in .gitignore (typecheck writes out-tsc before CI lints).
    '**/dist/',
    '**/out-tsc/',
    '**/tmp/',
    '**/coverage/',
    '**/.nx/',
    '**/.data/',
    '**/.vitest/',
    '**/test-results/',
    '**/playwright-report/',
    '**/.terraform/',
    // The owner's end-to-end suite.
    'apps/e2e/',
    'packages/db/migrations/',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      // A leading underscore marks a value that is unused on purpose.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
      // Stripping terminal colour codes (ANSI escapes) needs control characters in regexes.
      'no-control-regex': 'off',
      // Warnings until today's few cases are fixed.
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
      'prefer-const': 'warn',
      'no-empty': 'warn',
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['apps/client/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
    plugins: { 'react-hooks': reactHooks },
    // The classic hooks rules. The React Compiler rules in the plugin's `recommended`
    // (refs, purity, set-state-in-effect) are left out: the client doesn't use the compiler.
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['apps/client/public/sw.js'],
    languageOptions: { globals: globals.serviceworker },
  },
);
