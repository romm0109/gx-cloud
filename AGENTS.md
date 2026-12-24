# Agent rules

How to check your work in this repo without wasting time. The full test suite takes 10+ minutes; a targeted spec takes seconds.

## The Nx cache: never pass `--skip-nx-cache`

Nx remembers the result of every typecheck and test run and replays it when nothing that run depends on has changed. That is what makes running the same check twice cheap. `--skip-nx-cache` turns it off and redoes everything, so never pass it, not even after a failure. The cache can't hide your work: when you change a file, Nx runs every check that depends on it again. If you think a cached result is wrong, say so in your summary instead.

## Which page the owner means

- "The onboarding page", "the first page" or "the home page" is the public landing page at `/` (`apps/client/src/pages/landing/`, router entry `HomePage`). Its intro scene, with the terminal that glitches and cracks open, is `landing/scenes/Opener.tsx` and `Scenes.css`.
- It is not the post-login setup checklist at `/onboarding` (`apps/client/src/pages/Onboarding.tsx`). Change that page only when the owner names `/onboarding`, the setup steps or the checklist.
- If a request could mean either, ask before you edit.

## Tests

`pnpm test` runs every project once and exits (`vitest run`, not watch mode). Don't run it while you work.

1. **While working, run only the specs you touched or that cover the code you changed:**

   ```bash
   pnpm nx test server -- src/modules/runs/service.spec.ts   # one file
   pnpm nx test server -- src/modules/runs                   # one folder
   pnpm nx test client -- src/pages/run                      # projects: server, runner, client, db, contracts, shared, testing
   ```

2. **Before the first full run, update every test you know your change breaks.** When you rename or remove something (a field, a status, a route, a UI string, a feature), grep the specs and snapshots for it first and fix them all in one pass:

   ```bash
   grep -rn "oldName" --include='*.spec.ts' --include='*.spec.tsx' --include='*.snap' apps packages
   ```

   Update snapshots with `-u` on the targeted spec (`pnpm nx test client -- src/x.spec.tsx -u`), never on the whole suite.

3. **Run the full suite once, at the end of the task**, with `pnpm test`, not after each change, even if your task's instructions list `pnpm test` among their commands. If it fails, fix the failures and re-run only the failing specs; run `pnpm test` again only if your fixes touched shared code.

## End-to-end tests are the owner's

`apps/e2e/` holds the end-to-end suite. Only the owner runs or changes it. Don't run it (`pnpm e2e`, `pnpm e2e:real`, Playwright, `GX_E2E=1`), don't edit it, and don't add tests to it, even if your task asks you to. Claude Code blocks these commands and edits, and every test there skips without `GX_E2E=1`.

Don't write end-to-end tests anywhere else either: no test that starts the runner, drives a whole run, or waits on real time. Cover the behaviour with unit or integration specs that call the module directly, with the fakes and the test clock (`deps.clock`, `vi.useFakeTimers()`).

The client's layout specs in `apps/client/e2e/` are not part of the owner's suite and these rules aren't aimed at them, though Claude Code's Playwright block also stops agents from running them.

## No slow tests

Never add a test that makes `pnpm test` or a targeted spec slower. A spec must not run heavy outside programs (ffmpeg, ffprobe, tesseract, a browser, Docker, a real agent CLI) or do real media, network or large-file work. Test that code through its fake (`FakeMedia`, the fake engine, the fake clients) or by checking the command and arguments it would run, never by running the program. If a behaviour can only be checked by running the real program, leave it untested and say so in your summary instead of adding the test.

Don't assert on how long something took, and don't sleep for a fixed time. Wait for the condition itself (`vi.waitFor`), or use fake timers.

## Typecheck

- While working, typecheck only the project you changed: `pnpm nx typecheck server` (or `client`, `runner`, `db`, …).
- Read the whole error list and fix every error in one pass (unused imports, renamed types, removed fields) before running it again. Don't re-run typecheck after each single fix.
- When you remove code, also remove the imports, helpers and types it was the last user of.
- Run `pnpm typecheck` (every project) once at the end, together with `pnpm test`. Always run it before you finish: the run's validation runs it too, and an unused import fails it.

## Database

Schema changes: edit `packages/db/src/schema/*.ts`, then `pnpm --filter @graph-execution-cloud/db db:generate`. After a migration, run the targeted server specs that read or write the changed tables before the full suite.
