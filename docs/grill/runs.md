# Grill: how runs work

Status: grilling, step by step through a run.

## What a run does today (in order)

1. **Starting**: we create a sandbox (a private cloud machine) for the run.
2. **Sign-in**: the user signs in to Claude (paste a code) or Codex (device code). 30 min limit.
3. **PRD check**: an AI reads the PRD and may reject it (run ends "Rejected", refunded).
4. **Clone + setup**: clone repos, find or invent install/build/test commands (setup agent), run them.
5. **Planning**: planner AI splits the PRD into tasks, optionally into "slices" (one PR each). May ask the user questions (up to 3 rounds). Optional task approval by the user.
6. **Running**: the graph-execution engine runs coding agents, checks, reviewers, fixer, tester. When an agent is stuck it escalates to the arbiter AI or to the user (questions with an expiry).
7. **Wrap-up**: merge the latest base branch, bundle the code, send it to the server.
8. **Opening PRs**: server pushes branches and opens one PR per repo, or one PR per slice per repo (stacked).
9. **Demo**: a demo agent records a video/GIF; PR descriptions are rewritten with it.
10. **End**: Done / Partly done / Cancelled / Failed / Rejected.

## Count of moving parts

- 16 run statuses (9 active, 2 "holding", 5 ended) + overlays ("Needs your input", "Paused", "Waiting for a retry").
- 8 task states, 6 slice states, 4 publish states, 4 question states, 3 attempt types, 11 end reasons, 6 refund reasons.
- 7 AI roles: PRD checker, setup agent, planner, arbiter, coding/review/fix/test agents (engine), joint tester, demo agent.
- 5 ways to bring a run back: recovery (sandbox died), live retry, retry after the end, continue (new run, costs 1), retry publishing / GitHub reconnect.
- 2 publish engines: one PR per repo, and stacked slices.
- 8 timers: reminders, question expiry, sign-in 30 min, sign-in link 10 min, compute 80% / soft stop / hard stop, demo deadline, GitHub hold 7 days, dead-sandbox check.

## Bugs found while reading (verified in code)

- Runner freezes its event channel if the server refuses one batch: it resends the same batch forever, so later events (including the error) never arrive. `apps/runner/src/api.ts:225-258`. Likely trigger: progress messages over 300 chars.
- Merge conflicts are "resolved" by a stand-in that keeps our side and drops theirs (`git checkout --ours`). `apps/runner/src/agents/index.ts:72`.
- After a retry, the compute hard stop never fires again (it checks "was a stop ever sent for this run", not "this attempt"). `apps/server/src/modules/deadlines/compute.ts:41`.

## Likely bugs (reported by research, not yet verified)

- One bad arbiter reply during an escalation kills the whole run (no try/catch), and all other tasks stall while the arbiter thinks (up to 15 min).
- A run can stay in "Opening pull requests" forever if publishing fails with a non-GitHub-auth error (no final handler, no timeout, Cancel hidden).
- If the final fast-forward of the engine's branch fails it only logs a warning: tasks show merged but the PR has none of the work.
- Notifications are deduped per run, not per attempt: a retried run sends no second "done/partial/failed".
- `recoveryCount` is not reset on retry: a retried run may fail on its first sandbox loss.
- Slice scheduler swallows its own errors and can hang; an expired approval waits forever.
- Checkpoints tar the whole workdir (node_modules included) every 5 min into memory; breaks above 2 GB, failures only logged.
- Continue and Retry can both be used on the same run and push to the same branch.
- Every non-infrastructure runner error is labelled "setup_failed".

## The run, new version (product summary)

1. **Start**: heading check on the PRD (refused at once if a section is missing). Checks for runs left, slot, GitHub, repos.
2. **Sign in** to Claude or Codex in the sandbox (30 min, reminder at 15). No link -> new sandbox, up to 2 times.
3. **Setup**: find and test the commands (install, build, lint, test, always in that order). Record tests that already fail. Missing-secret tests skipped. Repo can't build -> setup AI tries once more -> clear message, refunded.
4. **Plan**: tasks, tests, slices (siblings never touch the same files). Up to 3 rounds of questions. Optional approval (expiry cancels, refunded).
5. **Run**: each task: code -> checks -> review/fix (3 rounds) -> merge; failed task restarts up to 3 times while budget lasts. Each slice: all tests must pass (3 fix rounds), then its demo, then its PR. Failed slice -> its children skipped. Questions wait 3 h, then the AI picks the recommended answer. Compute: 80% notice, stop at the limit.
6. **Publish** from our storage, on the start base (no base merge). GitHub errors retried for ~6 h; lost access waits 7 days for reconnect.
7. **End**: Done / Partly done (charged) / Failed (our fault, refunded, alerted) / Cancelled (resumable for 7 days, free). No Retry, no Continue.

## Product decisions

1. Cancelled or partly done sliced run: finished slices get normal PRs; the done tasks of the unfinished slice go into one draft PR.
2. Slices stay on by default. A plan with a single slice behaves exactly like a plain run: no "Slice 1 (1/1)", no `-s1` branch, no slice wording.
3. "Needs you" lists only open items. Answering marks the notification read and removes it; the badge counts only open actions.
4. No notification when the user cancelled the run themselves.
5. Send a "no demo" notification when a demo was skipped.
7. **Failure rule (every step):** our failures are retried by the system quietly; if still failing, the run ends Failed, refunded, and we get an alert with the real cause. No user Retry button for system failures. User problems get a clear "fix this" message.
8. Step 1: keep per-run sign-in.
9. Step 1: sign-in link missing -> new sandbox automatically, up to 2 times, then Failed + refund + alert.
10. Step 1: both providers (Claude, Codex) stay.
11. Step 1: one sign-in reminder at 15 min (of the 30).
12. Step 2: keep the server heading check at start (stage 1). Drop the AI quality check (stage 2) and the `checking_prd` status.
13. Step 2: remove the `rejected` status; a bad PRD is just a refused start.
14. Step 2: drop PRD notes everywhere.
15. Step 2: remove the "Check PRDs before a run" toggle; the heading check is always on.
16. Step 3: setup stays: it finds and test-runs the commands that become the checks after every task.
17. Step 3: record tests failing on the untouched base; judge only new failures; show the list on the run page and PR. No silent light-checks fallback.
18. Step 3: install/build fails on the untouched repo -> setup AI fixes once -> still failing: end with the command + output and "add .gx/setup.json", refunded.
19. Step 3: checks always run in order install, build, lint, test.
20. Step 3: keep committing `.gx/setup.json` to the PR when the setup AI wrote it.
21. Step 3: tests needing a missing secret are skipped (no question); the PR says which and which secret enables them.
22. Step 4: two autonomy levels: "Ask me" (every real decision to the user) and "Decide for me" (arbiter decides, logs why). Drop "Balanced".
23. Step 4: planner keeps up to 3 rounds of clarifying questions.
24. Step 4: task approval stays, off by default; fix the hang on expiry.
25. Any question that expires: the arbiter picks the recommended option and the run goes on; the PR lists it. No run cancelled, no tasks dropped by expiry.
26. Step 4: exception to 25: an expired task approval cancels the run with a refund.
27. Step 4: questions wait 3 hours (sandbox paused, compute not counted), with reminders as today.
28. Step 4: remove the slices toggle for now (it existed for users who want one PR). Reversed by `docs/grill/slices-toggle.md`.
29. Step 5: a task that fails after all rounds restarts from scratch (with the earlier failure reasons) while compute budget remains, up to 3 attempts; then "not done", the PR explains why. No user retry.
30. Step 5: a failed slice skips its child slices; run ends Partly done (passed slices -> PRs, failed slice's done tasks -> draft PR, skipped ones listed).
31. Step 5: drop the retry hold (retry question, "Waiting for a retry", live retry, attempts list).
32. Step 5: compute limit: 80% notification, one stop at the limit that wraps up merged work as Partly done. Drop the soft stop. Fix the stop-after-retry bug.
33. Step 5: sandbox dies -> automatic recovery from the last checkpoint, shown as a quiet "Recovering"; after 2 failed recoveries -> Failed, refunded, alert.
34. Step 5: cancel keeps merged work (passed slices -> PRs, rest -> draft). A cancelled run with changes is not refunded.
35. Step 5: multi-repo runs stay.
36. Step 5: a failing end-to-end test gets up to 3 fix rounds, then its slice fails.
37. Step 5: multi-repo joint tests get the same 3 fix rounds (today: none).
38. Step 5: no test priorities. Drop `must`/`should`: every test in the test plan must pass (affects /gx-prd format and the planner).
39. Step 6: never merge the newer base into our work. PRs are built on the base the run started from; GitHub shows conflicts. Remove the base merge and the fake conflict resolver.
40. Step 7: publishing runs on our server from the code saved in storage (no sandbox). GitHub errors -> retry with growing waits for up to ~6 hours ("GitHub is having trouble, retrying"), then Failed, refunded, alert.
41. Step 7: GitHub access lost -> "Waiting for GitHub" up to 7 days, sandbox already gone; reconnecting is the only action and publishes automatically; reminders during the wait. Drop the "Retry publishing" button/tool.
42. Step 7: someone else pushed to the run's branch -> never overwrite; publish to a new branch and PR that says why.
43. Slices: the planner must make slices that touch the same files parent/child, not siblings. If siblings still conflict, a real AI resolver merges them (checks re-run) before continuing. Replace the fake resolver; drop the 120-order merge simulation.
44. Step 8: keep the demo.
45. Step 8: record the demo first, then open the PRs with it already in them. Drop the `recording_demo` status, the second PR-body rewrite and the second notification.
46. Step 8: sliced runs keep one demo per slice (needs the port fix).
47. Step 8: a failed demo retries once quietly, then the PR says "no demo: <reason>" and the user gets the "no demo" notification. The run is still Done.
48. Sliced runs: each slice's PR opens as soon as the slice passes and its demo is recorded, while later slices build.
49. Payment: charged only when we delivered work. Refund: Failed (our fault), cancelled/expired before any change, sign-in timeout, approval expired. Charge: Done, Partly done, cancelled with changes.
50. Run statuses (13): Starting, Signing in, Setting up, Planning, Waiting for you, Running, Recovering, Opening PRs, Waiting for GitHub, Done, Partly done, Cancelled, Failed. Gone: checking_prd, rejected, recording_demo, awaiting_approval (merged into Waiting for you).
51. Drop Continue entirely (no new run that updates old PRs, no follow-up changes on any run). New work = new run. Unfinished work is handled inside the same run while its budget lasts.
52. Ended runs are read-only results (view, open PRs, delete). Partly done = budget ran out or tasks couldn't be done; Failed = our system failed (refunded, alerted). Exception: a Cancelled run can be continued.
53. Continuing a cancelled run: same run, resumed from its last checkpoint in a new sandbox, with its remaining budget, same PRs, free. Available up to 7 days after cancelling (then the checkpoint is deleted). No note.
54. Run page: remove the `?preview=` switcher and the mock-data fallback from real runs.
55. Drop the sample-run tour.
56. MCP tools: whoami, start_run, get_run_status, list_runs, submit_sign_in_code, answer_questions, cancel_run, resume_run (cancelled runs only). Gone: retry_run, continue_run, retry_publishing.
6. Phone and one-column layouts: tapping a task opens a full-screen task view (graph with the task highlighted, transcript, diff, decisions). The run page stays a summary.

## Causes of failed runs (from the user's error report)

1. Slices, the tester and the demo agent share one sandbox and the same fixed ports (3000, 4200, 5433, 4100-4102). Stopping "their" server kills the others (SIGTERM, exit 143): builds killed mid-check, an engine died in validation, 5 demos skipped (`agent_failed`). Fix in the runner: own ports per slice/tester/demo, or one app user at a time; agents kill only what they started.
2. A fix with nothing to change counts as a failure (engine `run.ts:1172`, `fixer.ts:306`). A killed build -> failed task -> failed slice -> every later slice skipped. Fix: no commit -> re-run checks, pass if they pass.
3. Each slice's reviewer sees the whole PRD and reports other slices' work as missing -> 3-round review limit -> slice failed. Fix: reviewer and fixer get only their slice's part.
4. Setup checks fail in every run on this repo: `pnpm test` fails in the sandbox -> "light" checks; typecheck fails in worktrees until `pnpm build` (TS6305). Fix in this repo: make `pnpm test` pass in the sandbox, build before typecheck.
5. Connector noise: sandbox agents try to load claude.ai connectors (proxy 403). Harmless; turn them off in sandbox agents.

## Technical decisions

Depth: **Mechanics** (states, data, order, who catches failures; no file names).

T1. One server state machine. One function moves the status; a refused move is an error + alert, never a silent log. Facts like "cancel requested" or "resume at step X" are real columns, not searches of the event log. The event log is history only. The sandbox reports facts; the server decides. The sandbox's state file is only its checkpoint.
T2. Three error kinds, routed by the server. OURS (crash, bad AI reply, GitHub 5xx, killed process): retry the step, then a new sandbox from the checkpoint (max 2), then Failed + refund + alert. USER'S (repo won't build, GitHub access lost): clear message. WORK (task couldn't be done): attempts, then not done. Every error carries its kind and real cause.
T3. Sandbox -> server messages never block: the sandbox validates/shortens events before queueing; the server applies each event on its own (a bad one is recorded as our error + alert and skipped); heartbeats go on a separate path.
T4. Step deadlines, checked every minute by a server watchdog: starting 5 min, signing in 30 min (reminder 15), setting up 60 min, planning 45 min (excluding time waiting for the user), waiting for you 3 h, running = compute budget, no progress while running 20 min, recovering 20 min, opening PRs 6 h, waiting for GitHub 7 days. Every AI call has its own time limit. A trip (sandbox silent 2 min, step over its time, no progress) = OURS error -> recover (max 2) -> Failed + refund + alert naming the check and step.
T6. Budget meter: wall time while at least one slice's graph is building; demos/setup/planning alone never count.
T7. Isolation: each slice gets its own sandbox, and so does each demo. (Open: sign-in and orchestration consequences.)
T8. One publishing path: a run is always slices; an unsliced run is one slice (no slice wording).
T9. Checkpoints = git bundles of the branches (streamed to our storage) + a small state file; never dependencies or build output. Recovery: clone, apply bundle, reinstall, continue. A failed checkpoint is an OURS error (alert).
T10. Login stays in the main sandbox for the whole run and is never stored by our server. Slice and demo sandboxes call Claude/Codex through the main sandbox (relay). Main sandbox destroyed at the end. If it dies, the user signs in again (slices pause).
T11. The server orchestrates slices: when a slice passes it starts its children's sandboxes (with the parent's code from storage) and the slice's demo sandbox. Each sandbox does one job and exits.
T12. Sandbox layout: first sandbox = sign-in, setup, planning (saves commands and plan to the server). Each slice and each demo gets a fresh sandbox reusing the saved commands. (Login storage: see open question; user says a DB copy is not acceptable.)
T13. Escalations are handled each on its own (other tasks keep going). A bad arbiter reply is an OURS error: retried; never kills the run.
T14. Alerts for our failures: structured logs only (event `ops_alert`), no email. Loki/Grafana later.
T15. The main sandbox = sign-in, setup, planning, then stays up only as the login relay.
T16. Arbiter fails twice -> a question built without AI from the engine's reason (Continue as planned / Drop this task / Something else) goes to the user even under "Decide for me"; if it expires, the task is dropped (not done).
T17. Flow locked: the server manages and sends commands; the main sandbox does sign-in, setup, planning, then holds the login; slice/demo sandboxes call the provider via our gateway -> tunnel (opened outward by the main sandbox) -> main sandbox, which adds the login. Slice sandbox dies -> restart from its checkpoint (max 2). Main sandbox dies -> slices pause, new main sandbox, user signs in again (30 min).
T18. API-key mode: the gateway adds the key, so no relay; the main sandbox exits after planning.
T19. Watchdog locked: one server job every minute checks each sandbox (alive 2 min, hello 5 min, its job's time limit, relay test call for the main one) and each run (step deadline, someone is working on it, no leftover sandboxes on ended runs). Trips: restart that sandbox from its checkpoint (max 2), or re-sign-in for the main one; then fail + refund + email.
T20. A slice lost to our failure while other slices passed: the run ends Partly done but refunded; alert.
T21. Sandbox agents run with claude.ai connectors turned off (cause 5).
T22. State ownership locked: the server's DB holds all state (run, slices, tasks, each sandbox's job/state/deadline/last report). Sandboxes hold only temporary working files (main: also the login), decide nothing, report facts; a replacement sandbox is told by the server what it is and which checkpoint to resume.
T23. Engine fixes (no-change fix = pass after re-running checks; slice-scoped PRD for reviewer/fixer) are done in the owner's graph-execution repo, outside this run.
T24. Build everything in one big graph-execution run from one thorough PRD.
T5. The compute budget counts only the graph (Running), not setup, planning, demo or anything else. Those are bounded by their step deadlines.

_None yet._

## Open questions

_To be written after the reports._
