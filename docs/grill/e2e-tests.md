# Grill: end-to-end test scenarios

Decision log for the e2e suite. The suite is for the user only: agents never run or edit it.

## Already decided (before the grilling)

1. E2E tests live in their own suite and target, outside `pnpm test` and `nx test`.
2. Every e2e suite skips unless `GX_E2E=1` is set.
3. `.claude/settings.json` blocks agents from running the e2e target and from editing the e2e folder.
4. AGENTS.md explains why the folder exists and that agents leave it alone.
5. Later, not now: a CI job (nightly or on PRs).

## Candidate scenarios

The scenarios that looked broken today were removed (decision 2). Each item below says what should happen.

### A. Happy paths
- A1. One-slice run with an API key: plan → build → PR opened → `done`.
- A2. Sliced run: independent slices build in parallel in their own sandboxes, children wait for their parent, and stacked PRs open.
- A3. Multi-repo run (2+ repos): one PR per repo per slice, joint tests across repos.
- A4. Claude subscription run: sign in with a code, slices reach Claude through the relay, finishes `done`.
- A5. Codex subscription run: device sign-in, everything builds in the main sandbox.
- A6. Task approval on: the user approves the task list, sends feedback once, then approves.

### B. A sandbox dies
- B1. Slice 1 passed, the slice 2 sandbox is destroyed mid-build: slice 2 shows "Recovering", restarts from its last checkpoint, slice 1's PR is untouched.
- B2. The same slice sandbox dies 3 times: slice 2 fails as our fault, its children are skipped, the run ends `partial`, refunded.
- B3. The main sandbox dies during setup, planning or building: run goes `recovering`, restores its checkpoint and continues; after 2 replacements it ends `failed`, "our fault", refunded.
- B4. The main sandbox dies on a subscription run: the user has to sign in again.
- B5. The demo sandbox dies: counts as a failed demo attempt; after 2 the PR says "No demo".
- B6. A slice sandbox dies after its work was already saved: the slice simply counts as finished.
- B9. A sandbox hangs without dying (no messages for 2 min): it is treated as dead and replaced.

### C. Deploys and server restarts while users have runs
- C1. Short deploy during building: runners retry, runs continue, nothing replaced.
- C5. A deploy while a user is signing in: the pasted code survives the restart (decision 5).
- C6. A deploy while an API-key run's agents talk to the AI: agents wait and retry, no attempt lost (decision 6).
- C7. A deploy while a run waits for an answer: the answer is given after the restart and the run continues.
- C8. A deploy with a migration that changes run tables while runs are active.

### D. User actions
- D1. Cancel in each phase (signing in, setup, planning, waiting, building, opening PRs).
- D2. Resume a cancelled run: continues from its checkpoint.
- D4. A question is never answered: the recommended option is applied when the window closes.
- D5. An approval is never answered: run ends `cancelled`, refunded, can't be resumed.
- D7. Starting a run when at the active-run limit, with no hours, or with ≤ 2 h left.
- D8. Two runs on the same repo at the same time (same user or two users).
- D9. The user closes the browser and comes back: the run view shows the right state.

### E. Daily hours
- E1. Hours run out mid-run: building stops, merged work is published, run ends `partial`, charged.
- E2. Hours run out while a run is waiting or planning: it stops as soon as it starts building.
- E3. 80% warning is sent once per day.

### F. GitHub
- F1. GitHub access revoked mid-run: the run waits up to 7 days with reminders; reconnecting publishes the PRs.
- F2. Nobody reconnects for 7 days: `partial`, refunded.
- F3. GitHub is down (5xx) while opening PRs: retries for up to 6 h, then gives up.
- F4. Someone pushes to the gx branch: gx never force-pushes and publishes to a new branch.
- F5. A parent slice's commit was deleted: the child PR stacks on the base branch.
- F6. The repo is deleted or the user loses push access mid-run.

### G. The work itself fails
- G1. A task fails 3 times: the slice fails, the run ends `partial`.
- G2. The repo doesn't install or build: `failed`, "setup failed", the user's problem.
- G4. A parent slice changed after its child started: the child merges it, with AI conflict resolution.
- G5. Tests already failing before the run (baseline): not blamed on the run.

### H. Credentials
- H3. The LLM provider returns rate limits (429).

## Product decisions

1. Two tiers. The fake tier uses a real server, real runner processes, real Postgres and real restarts, with fake AI and fake GitHub plus fault injection. The real tier uses real GitHub, real Claude and self-hosted sandboxes; it runs by hand before releases.
2. The scenarios that look broken today are removed from the list, and we start fresh. Bugs are not tracked in this suite.
3. A slice sandbox dies (B1, B2): keep today's behaviour.
4. Deploys: a user with an active run notices nothing. There are no replacements, no new sign-in and no burned task attempts.
5. A sign-in code pasted during a deploy survives the restart. It is stored in the DB and deleted as soon as the sandbox picks it up.
6. During a deploy, agents in API-key runs wait for the AI gateway and retry. The task does not restart and no attempt is used.
7. The real tier runs all four happy paths: one-slice API-key run → PR, sliced run with parallel slices, Claude subscription run, multi-repo run.
8. No E2B. Sandboxes will be self-hosted, later on AWS or OpenShift. For now the real tier runs the docker provider on your laptop. Follow-up: remove E2B from the repo's docs.
9. Deploy tests cover short deploys and long ones (server down more than 2 minutes). The long-deploy test is expected to fail until the server gets a grace period after it boots.
10. Cancel while building: building stops, merged work is published as PRs (draft for unfinished slices), and the run ends `cancelled` and can be resumed for 7 days.
11. Two runs on the same repo at the same time are allowed. Tests check that their branches and PRs stay separate and that one run's setup change doesn't break the other.
12. Hours run out mid-run: keep today's behaviour. Building stops, merged work is published, and the run ends `partial`, charged.
13. GitHub access revoked mid-run: keep today's behaviour. The run waits up to 7 days with reminders on days 1, 3 and 6; reconnecting publishes the PRs; after 7 days it ends `partial`, refunded.
14. The repo is deleted or renamed, or push access is lost mid-run: same as GitHub revoked. The run holds the work and says which repo it lost access to, and the user has 7 days to fix it.
15. The AI provider rate-limits or is overloaded (429/529): agents back off and retry, and no attempt is lost. If the run still has to give up, it stays resumable.
16. The AI provider rate-limits: agents wait up to 1 h, showing "Waiting for the AI provider", and no hours count while they wait. After that the run stops and stays resumable for 7 days.
17. Resume: keep today's behaviour (it continues from the checkpoint, and a subscription run signs in again). Resume now also checks the start limits: active runs and hours left.
18. Active-run limit: Free stays at 3. Pro and Max are disabled for now; leave a comment saying so next to their limits.
19. Unanswered question: the recommended option is applied. Unanswered approval: the run is cancelled, refunded, and can't be resumed. Keep both.
20. The e2e suite drives the web app in a browser for every scenario. Note: slower and flakier; to revisit in the technical phase.
21. The main sandbox dies on a subscription run: ask the user to sign in again. The login is never stored outside the sandbox.
22. Deploys: a release redeploys only the web API and the worker. Sandboxes stay up through a release.
23. The repo doesn't install or build: the run ends `failed` with the failing command and its output, and setup time is refunded.
24. A task fails all 3 attempts: keep today's behaviour. The slice fails with a draft PR, its children are skipped, its siblings finish, and the run ends `partial`, charged.

Product summary confirmed by the user.

## Tiers

- **Real tier.** Run by hand before releases: Docker sandboxes on your laptop, a real GitHub test repo, real Claude, and the browser. It covers A1 (one slice → PR), A2 (parallel and stacked slices), A3 (multi-repo) and A4 (Claude subscription; someone has to paste the code).
- **Fake tier.** Everything else, plus the same happy paths again with fakes: A1–A6, B, C, D, E, F, G and H3. It uses a real server, real runner processes, real Postgres, real restarts and the browser, with fake AI and fake GitHub that inject the failures.

## Depth level

Technical phase skipped at the user's request.

## Open questions


## Follow-ups (not tests)

- Remove E2B from the repo's docs.
- Store sign-in codes in the DB until the sandbox picks them up (decision 5).
- Agents wait through gateway downtime without losing an attempt (decision 6).
- Handle GitHub 404/403 (repo gone, no push access) like a revoked connection (decision 14).
- Retry when the AI provider rate-limits, and leave the run resumable if it gives up (decision 15).
- Resume runs the start checks (decision 17).
- A comment next to the Pro and Max limits saying they're disabled (decision 18).
- Refund setup time when the repo doesn't install or build (decision 23).
- A grace period after the server boots, so that long deploys don't replace healthy sandboxes (decision 9).

## Dropped

- All the scenarios that look broken today: a paused sandbox that can't resume (B7), a sandbox dying during cancel (B8), a long deploy replacing healthy sandboxes (C2), a deploy mid-publish locking the run (C3), hello giving up after 2 min (C4), resume skipping the start checks (D3), a late answer counted against the step limit (D6), the planner asking more than 3 rounds (G3), a revoked API key or expired login shown as our fault (H1, H2).
- E2B in the real tier.

## Spec decisions (before writing docs/prd/e2e-suite.md)

25. Agents of the spec's run write and run the e2e suite. The lock is added by the last task.
26. One spec covers the suite, the behaviour changes and the E2B removal.
27. The 9 old server e2e specs are deleted. MCP OAuth moves to a normal integration spec. The client layout specs stay.
28. E2B is removed from the docs and from the code. Production uses the docker provider with a self-hosted `DOCKER_HOST`.
