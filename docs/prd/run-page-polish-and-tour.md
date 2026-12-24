# PRD: Run page polish, live transcripts, PR demo GIFs and the onboarding tour

| | |
| --- | --- |
| Status | Approved |
| Date | 2026-11-24 |
| Rebuilds | Run `run_01a204bd7c007b8ba16faf163bbaf39a` (2026-11-22). Its PRD text was never committed; this PRD is rebuilt from that run's 10 slice summaries and 18 task titles, plus decisions taken on 2026-11-24. |
| Builds on | [`run-retry.md`](run-retry.md) (merged), [`stacked-slices.md`](stacked-slices.md), [`run-demo.md`](run-demo.md), [`pr-before-demo.md`](pr-before-demo.md), [`plans-and-prd-gate.md`](plans-and-prd-gate.md) |

## 1. Problem

The run page and the first-run experience have rough edges that make gx hard to read and hard to learn:

1. **The PRD notes card takes too much room.** A run whose PRD passed the gate with warnings shows the full notes card (`PrdNotesCard` in `apps/client/src/pages/run/RunStateCard.tsx`) above everything else.
2. **Real runs have no live transcript.** Only the fake engine sends `transcript_line` events (`apps/runner/src/engine/fake-engine.ts`); on a real run the Transcript tab stays empty until the task ends, and it can't tell the coder's output from the checks' or the fixer's.
3. **The demo GIF doesn't show in PRs at all, and only the first video gets one.** PR bodies link `https://<host>/media/demo/<token>.gif` (e.g. PR #17). On the deployed host the dashboard and the API share one origin, and its reverse proxy forwards only `/api/…` and `/mcp` to the API; everything else, `/media/…` included, gets the dashboard's HTML page, so GitHub has no image to show. Only the first video gets a GIF anyway (`apps/runner/src/phases/demo-media.ts`, `apps/server/src/modules/prs/description.ts`).
4. **The phone view hides what's happening.** At 375 px the run summary doesn't show the phase, each task's step (coding, checks, fixing, merging), or the Activity feed in a useful place.
5. **The `/gx-prd` install command saves the dashboard's HTML as `SKILL.md`.** It downloads `<origin>/skills/gx-prd/SKILL.md` (`apps/client/src/data/agentSnippets.ts`), and for the same proxy reason as item 3 that path returns the dashboard page; `curl -f` doesn't fail on a 200, so the broken file is saved silently. The snippets also build their URLs from `window.location.origin`, which is wrong when the API lives on another host.
6. **Sliced runs report one PR per repo.** The run view and MCP `get_run_status` still show one `prs` entry per repo with the run's head branch, though a sliced run has one PR per slice per repo on its own branch; the PR list logs duplicate React key warnings.
7. **The run page scrolls sideways on phones**: long API URLs, branch names and CLI blocks in the Demo card push it wider than 375 px.
8. **New users get no guidance.** There is no tour, no sample run to look at, and no help menu.

## 2. Goals

1. Replace the PRD notes card with a small **`PRD notes · n` pill** and a popover, using a new reusable `Popover` component.
2. **Live, labeled transcripts on real runs**: the real engine follows graph-execution's `<runDir>/logs/*.log` files and emits `transcript_line` events with a source label; the Transcript tab shows a header row whenever the source changes.
3. **A GIF and a public mp4 for every demo video**, served without login behind the run's demo token, **under `/api/v1/media/…`** so they reach the API whatever the proxy forwards; the demo GIF then actually shows in PRs.
4. **PR bodies show one GIF block per video**, each linking to its mp4, for run PRs and slice PRs.
5. **Phone view**: the run phase, each in-progress task's step, and the Activity feed once, under the task list.
6. **The skill download works**: the skill is served under `/api/v1/skills/gx-prd/…`, agent snippets take their URLs from a new public `GET /api/v1/meta`, and the `/gx-prd` install commands verify the downloaded file.
7. **Sliced runs report their real PRs and branches** in the REST run view and MCP `get_run_status`.
8. **No horizontal overflow at 375 px** anywhere on the run page.
9. **A sample sliced-run tour** at `/tour/sample-run`: a scripted, client-only replay through the real run page components.
10. **A cinematic intro and a 7-step coach-mark tour**, shown once per user, with a Help (`?`) menu to replay it and to open the sample-run tour.

## 3. Workflow

```mermaid
flowchart TD
  A["User finishes setup"] --> B{"tour_seen_at set?"}
  B -- "no" --> C["Intro: 10 s, Skip after 3 s"]
  C --> D["Coach-mark tour: 7 steps"]
  D --> E["Finish or Skip: PATCH /settings tourSeen"]
  B -- "yes" --> F["Runs list"]
  E --> F
  F --> G["Help menu"]
  G --> H["Replay tour (Skip intro)"]
  G --> I["/tour/sample-run: 120 s replay"]
  H --> D
  F --> J["Run page"]
  J --> K["PRD notes pill and popover"]
  J --> L["Live transcript with source headers"]
  J --> M["Demo: GIF and mp4 per video"]
  M --> N["PR body: one GIF block per video"]
```

## 4. Decisions

| Decision | Why |
| --- | --- |
| Run on `main` (which already has the run-retry work); one run, all 10 slices, sliced (stacked PRs). | Same scope as the original run. The retry work changes the same views, so building on it avoids conflicts. |
| The intro is 10 s and gets a **Skip** button after 3 s. It respects `prefers-reduced-motion` (a static card with the same text instead of the animation). | An unskippable intro annoys returning users; 3 s is long enough to set the tone. |
| The tour is shown **once to every user**, existing accounts included, on their next visit to `/runs` after setup. | Existing users have never seen it either. `users.tour_seen_at` starts null for everyone. |
| The coach-mark tour has the **7 steps** of §7.10, each with a desktop and a phone target; a step whose target isn't on screen shows as a centered card. | One tour for both layouts; no step points at nothing. |
| The sample run is **client-only**: a scripted timeline fed into the real `RunPage` components, with no API calls that change anything. | It shows the real UI without creating a run, a charge or a sandbox. |
| Per-video media routes are **public behind the demo token**, as today's GIF: `/api/v1/media/demo/:token/:n.gif` serves the GIF, `/api/v1/media/demo/:token/:n.mp4` is a 302 to a signed storage URL valid for 7 days. | A reviewer on GitHub without a gx account can watch every video. The token is per run and is cleared at the 30-day purge. |
| Public media and the skill move **under `/api/v1/`** (`/api/v1/media/…`, `/api/v1/skills/gx-prd/…`); the old `/media/…` and `/skills/…` routes stay as aliases. | The deployed proxy forwards `/api/…` to the API but sends other paths to the dashboard, which is why PR GIFs don't show and the skill downloads as HTML. Under `/api` it works whatever the proxy does. PRs opened before this keep their old links. |
| Transcript sources are **Coder**, **Checks round N**, **Fix round N**, **Review round N** and **Merge**; any other log file shows its own label. | Matches graph-execution's log labels (`logs/<label>.log`) and the phone view's task steps. |
| `GET /api/v1/meta` is **public** and returns only URLs built from `PUBLIC_API_URL`. | The dashboard and the install commands need them before login; nothing secret is in them. |
| Slices 7 and 8 failed in the original run without a recorded reason, so this PRD spells out their checks exactly (§8). | Unattended agents need an unambiguous target. |

## 5. Non-goals

- Recording the intro as a video file; it is HTML/CSS animation.
- A server-backed sample run, or using the user's own runs in the tour.
- Changing how demos are recorded (budget, flows, OCR); only how their media is published and shown.
- Translating the tour, or a per-step "don't show again".
- Editing a transcript or downloading it.
- Changing the PRD gate's rules; only how its notes are shown.

## 6. User stories

- As a user, I want the PRD notes as a small pill I can open, so that they don't push the run off the screen.
- As a user watching a real run, I want the live transcript with who is speaking (coder, checks, fixer, reviewer, merge), so that I can follow what the agents are doing.
- As a reviewer without a gx account, I want a GIF of every demo video in the PR, and a link to its full video, so that I can see the change working from GitHub.
- As a user on my phone, I want to see the run's phase, each task's step and the activity, so that I know what's happening without a laptop.
- As a user connecting my coding agent, I want snippets with the server's real URLs, and install commands that fail when the download isn't the skill, so that the setup works the first time.
- As a user of a sliced run, I want the run view and `get_run_status` to list every slice's real PR and branch, so that I and my agent can open the right one.
- As a user on a phone, I want the run page never to scroll sideways, so that I can read it.
- As a new user, I want a short intro and a guided tour, so that I understand runs, questions, PRs, retries and the agent setup.
- As a curious user, I want to watch a sample run play through, so that I see a whole run before I start mine.

## 7. Requirements

### 7.1 PRD notes pill and popover (slice 1)

- New `Popover` component in `apps/client/src/components/ui.tsx`: anchored to a trigger, opens on hover (desktop) and tap (touch), closes on Escape, outside click or blur; `role="dialog"` with `aria-labelledby`; it keeps itself inside the viewport (flips and shifts at the edges), max width `min(360px, 100vw - 32px)`.
- Remove `PrdNotesCard` from `RunStateCard.tsx`. When the run has PRD warnings, a pill **`PRD notes · n`** sits next to the status pill on desktop and in the mobile header on phones; it opens a `Popover` listing every note (section, problem, fix), as the card listed them.

### 7.2 Live transcripts on real runs (slice 2)

- `apps/runner/src/engine/real-engine.ts`: while an engine run is live, follow `<engine run dir>/logs/*.log` (poll every 2 s; new files are picked up; read only new bytes; split lines; strip ANSI). Each line becomes `transcript_line` for the task it belongs to, with a `source` label:
  - `task <id>.log` → `Coder`; a checks log of round N → `Checks round N`; a fixer log of round N → `Fix round N`; a reviewer log of round N → `Review round N`; a merge or resolver log → `Merge`; anything else → the file's own label.
  - Map the log file to the task from graph-execution's naming (read it in the installed `graph-execution` package: `dist/runner/run.js` `writeAgentLogs` and the agents' `label`s); lines of run-level logs (not tied to a task) are dropped.
- `TranscriptLine` (contracts) gains `source: string` (optional for old events).
- `apps/runner/src/transcripts.ts` (`TranscriptWriter`): upload every 10 s while a task is `running`, `validating` or `merging` (today: `running` only, `TRANSCRIPT_UPLOAD_MS` in `apps/runner/src/phases/run.ts`).
- The fake engine sends the same sources (`Coder`, then `Checks round 1`, `Fix round 1` when it fixes), so the feature can be tested locally.
- Client Transcript tab (`TaskPanel.tsx` / `useTranscript`): a source header row whenever the source changes; it refetches live in every in-progress state (`running`, `validating`, `merging`).

### 7.3 A GIF and a public mp4 for every demo video (slice 3)

- `apps/runner/src/phases/demo.ts` / `demo-media.ts`: make and upload a GIF for **every** recorded video (each within `MAX_GIF_BYTES`), not only the first. `DemoView.videos[]` (`packages/contracts/src/demo.ts`) carries each video's `gifKey` (null when its GIF failed or was too big).
- `apps/server/src/modules/media/routes.ts`: `GET /api/v1/media/demo/:token/:n.gif` (the n-th video's GIF, 1-based, `image/gif`, cache 1 day) and `GET /api/v1/media/demo/:token/:n.mp4` (302 to a signed storage URL valid for 7 days). No login; 404 for an unknown token, a missing video or a video without that media. `GET /api/v1/media/demo/:token.gif` serves today's single GIF there too; the existing `/media/demo/<token>.gif` stays as an alias.
- `apps/server/src/modules/media/url.ts`: every URL it builds (`prDemoGifUrl`, new `prDemoVideoGifUrl(config, token, n)`, `prDemoVideoMp4Url(config, token, n)`) uses `${PUBLIC_API_URL}/api/v1/media/demo/…`.
- Check that the `/api` prefix doesn't bring auth, CSRF or rate limits that would block GitHub's image proxy (it sends no cookies): these routes need none.

### 7.4 PR bodies show one GIF block per video (slice 4, after slice 3)

- `apps/server/src/modules/prs/description.ts`: for run PRs and slice PRs, the Demo section has one block per video: its title, the GIF linking to the public mp4 (`[![<title>](<gif url>)](<mp4 url>)`), then a "Watch the full video" link to the mp4. A video without a GIF shows only the link. The API and CLI examples follow the videos as today.

### 7.5 Phone view: phase, task step and activity (slice 5)

- The real and fake engines report each task's step as `task_activity`: **Coding**, **Running the checks round N**, **Fixing the review findings round N**, **Merging**. The same lines go into the run's Activity feed (one per step change).
- `apps/client/src/pages/run/RunMobileSummary.tsx`: a phase line such as `Building · 2/5 tasks` (the phase from `RUN_PHASE_LABELS`, tasks merged / total), every in-progress task with its step, and the Activity feed once, under the task list.

### 7.6 Agent snippets use the server's public URLs (slice 6)

- Server (`apps/server/src/modules/prd/routes.ts`): the skill files are also served at `GET /api/v1/skills/gx-prd/SKILL.md` (`text/markdown`); the old `/skills/…` routes stay as aliases.
- Server: public `GET /api/v1/meta` → `200 { apiUrl, mcpUrl, skillsUrl }`, built from `PUBLIC_API_URL` (`apiUrl` = it, `mcpUrl` = `<it>/mcp`, `skillsUrl` = `<it>/api/v1/skills/gx-prd`). No auth, cache 5 min.
- Client: `apps/client/src/data/agentSnippets.ts`, Settings › Agent (`pages/settings/Sections.tsx`) and onboarding (`pages/Onboarding.tsx`) take their URLs from `/meta` (fall back to today's values while it loads or fails).
- The `/gx-prd` install commands check the downloaded file is the skill (it starts with the skill's front matter `---` and contains `name: gx-prd`) and exit non-zero otherwise, printing "That download isn't the gx-prd skill. Check the URL." so an HTML page can never be saved as `SKILL.md`.

### 7.7 Sliced runs report their real PRs and branches (slice 7)

- REST run view (`RunDetail`) and MCP `get_run_status` on a **sliced** run:
  - `prs`: one entry per non-skipped slice per repo it touches: `{ repo, number, url, state, sliceSeq, headBranch, publishState }` (`headBranch` = `gx/<run-id>-s<seq>`; `publishState` from `slice_repos.publish_state`), ordered by slice seq then repo position.
  - `repos[]`: `headBranch: null` and `sliceBranches: [{ sliceSeq, headBranch }]`.
- Unsliced runs keep today's shape (`sliceSeq` and `sliceBranches` absent or null).
- Client: the PR list keys rows by `repo` + `sliceSeq` (no duplicate key warnings) and shows `(n/N)` before each slice PR's title.

### 7.8 No horizontal overflow at 375 px (slice 8)

- At 375 px the run page never scrolls sideways, the Demo card included: long API URLs and branch names wrap (`overflow-wrap: anywhere`), CLI blocks keep their line breaks and scroll inside their own box (`overflow-x: auto`), video tiles fit the card (`max-width: 100%`), flex/grid children that hold text get `min-width: 0`.

### 7.9 Sample sliced-run tour (slice 9)

- A **Tour a sample run** button on `/runs` (header and empty state) opens `/tour/sample-run`.
- That page plays a scripted, client-only replay of a 3-slice **Shop checkout** run (slices **Cart API**, **Checkout page** — stacked on Cart API — and **Order emails**) through the real `RunPage` components, in about 120 s:

  | Time | What happens |
  | --- | --- |
  | 0–10 s | Planning; the 3 slices appear |
  | 10–25 s | The graph builds, tasks start |
  | 25–45 s | Live transcript on a task (`Coder` lines) |
  | 45–60 s | `Checks round 1` fails, `Fix round 1`, the checks pass |
  | 60–72 s | A question "Card or PayPal first?", auto-answered "Card" |
  | 72–88 s | Slice 3 fails; Retry with a note; it passes |
  | 88–105 s | Stacked PRs open: (1/3), (2/3), (3/3) |
  | 105–120 s | The Demo card with the GIF |

- Controls: **Pause/Play**, **Back/Next** (jump between beats), a progress bar, a banner **"Sample run — nothing here is real"**, and **Exit tour** (back to `/runs`). It sends no mutating API calls (every action button in the replay is inert or scripted).

### 7.10 Cinematic intro and coach-mark tour (slice 10, after slice 9)

- DB: `users.tour_seen_at timestamptz null` (one migration; null for everyone, existing accounts included). Settings: `SettingsDto.tourSeenAt: string | null`; `PATCH /settings { tourSeen: true }` sets it to now.
- A user who finished setup and has `tourSeenAt === null` sees, on `/runs`:
  1. **The intro** ("Welcome to gx"), 10 s, full-screen overlay: 0–3 s "Write a PRD." (a PRD page types itself), 3–6 s "gx builds it in slices." (a 3-slice graph fills in), 6–9 s "Review small, stacked PRs." (3 PR cards stack: 1/3, 2/3, 3/3), 9–10 s "Welcome to gx" with **Take the tour**. A **Skip** button appears after 3 s. With `prefers-reduced-motion`, a static card with the same four lines.
  2. **The 7-step coach-mark tour** (spotlight + card with **Back**, **Next**, **Skip tour**, "step n of 7"):

     | # | Target (desktop / phone) | Text |
     | --- | --- | --- |
     | 1 | Runs nav / mobile header | "Every PRD you build is a run. They all live here." |
     | 2 | A run's status pill | "See at a glance what each run is doing and what needs you." |
     | 3 | Run page graph (sample run if the user has none) | "Your PRD split into slices and tasks, building live." |
     | 4 | Questions area | "When agents need a decision, it waits here. Answer from the web or your agent." |
     | 5 | PRs and Demo | "Each slice opens its own small PR, with a GIF of it working." |
     | 6 | A failed slice's Retry | "Something failed? Retry it in the same run, with a note." |
     | 7 | Settings › Agent | "Start runs from Claude Code or Codex with your gx key." |

     A step whose target isn't on screen shows as a centered card. **Finish** (step 7) or **Skip tour** sends `PATCH /settings { tourSeen: true }`.
- A **Help (`?`) menu** in `AppShell` offers **Replay tour** (the intro with a **Skip intro** button, then the tour) and **Tour a sample run**.

## 8. Success criteria

- [ ] A run with PRD warnings shows `PRD notes · n` next to the status pill (desktop) and in the mobile header (phone); hovering or tapping opens a dialog listing every note, inside the viewport at 375 px. `PrdNotesCard` is gone.
- [ ] On a real-engine run, `transcript_line` events arrive while a task runs, each with `source` (`Coder`, `Checks round 1`, …); the Transcript tab shows a header row at each source change and updates while the task is running, validating or merging. The fake engine sends the same sources.
- [ ] A demo with 3 videos uploads 3 GIFs; `DemoView.videos[i].gifKey` is set for each. `GET /api/v1/media/demo/<token>/2.gif` returns `200 image/gif` without login or cookies; `GET /api/v1/media/demo/<token>/2.mp4` returns `302` to a signed URL; an unknown token or video returns `404`. Every media URL in a new PR body starts with `<PUBLIC_API_URL>/api/v1/media/demo/`.
- [ ] A run PR and a slice PR with 3 videos have 3 titled GIF blocks, each linking to its mp4, each followed by "Watch the full video".
- [ ] At 375 px the run summary shows `Building · 2/5 tasks`, each in-progress task's step ("Running the checks round 1"), and the Activity feed once, under the tasks.
- [ ] `GET /api/v1/skills/gx-prd/SKILL.md` returns the skill as `text/markdown`. `GET /api/v1/meta` returns `200 {"apiUrl","mcpUrl","skillsUrl"}` built from `PUBLIC_API_URL` (`skillsUrl` ends with `/api/v1/skills/gx-prd`), without auth. Settings › Agent and onboarding snippets use them. The install command exits non-zero with "That download isn't the gx-prd skill. Check the URL." when the URL serves HTML.
- [ ] On a sliced run, `get_run_status` has one `prs` entry per non-skipped slice per repo, each with `sliceSeq`, `headBranch` (`gx/<run-id>-s<seq>`) and `publishState`; `repos[].headBranch` is `null` and `repos[].sliceBranches` lists every slice branch. An unsliced run's shape is unchanged. The run page logs no duplicate React key warnings.
- [ ] A Playwright check at 375 px of the run page with a 120-character branch name, a 200-character API URL in the Demo card and a 40-line CLI block finds `document.documentElement.scrollWidth === 375`.
- [ ] `/runs` has **Tour a sample run** (header and empty state); `/tour/sample-run` plays the 8 beats in about 120 s, has Pause/Play, Back/Next, a progress bar, the banner and Exit tour, and sends no POST/PATCH/DELETE request.
- [ ] A user with `tourSeenAt: null` sees the intro (Skip after 3 s) then the 7 steps; Finish or Skip sends `PATCH /settings {"tourSeen":true}` and the tour doesn't show again; Help › Replay tour shows it again with Skip intro. With reduced motion the intro is a static card.
- [ ] `pnpm typecheck` and `pnpm test` pass.

## 9. Test plan

End-to-end scenarios against the app as `TESTING.md` describes (fake engine, fake GitHub).

1. **P1 (must) PRD notes pill:** start a run whose PRD gets warnings (fake scenario `prdCheck.warnings`); the run page shows `PRD notes · 2`; clicking it opens a dialog with both notes; at 375 px the dialog stays on screen.
2. **P2 (must) Labeled transcript:** a fake-engine run with a fix round (`taskSeconds: 3` and a failing first check); the Transcript tab of that task shows the header rows `Coder`, `Checks round 1`, `Fix round 1` in order while it runs.
3. **P3 (must) GIF per video:** a fake demo with 2 UI flows (`demo.ui: true`, two flows); the PR on the fake GitHub has 2 GIF blocks whose URLs start with `/api/v1/media/demo/`; both `/api/v1/media/demo/<token>/1.gif` and `/2.gif` return 200 `image/gif` without a cookie, `/2.mp4` returns 302.
4. **P4 (must) Real slice PRs:** a sliced fake run with 3 slices; `get_run_status` lists 3 `prs` entries with `sliceSeq` 1–3 and `headBranch` `gx/<run-id>-s1…s3`; `repos[0].headBranch` is null.
5. **P5 (must) No overflow at 375 px:** open that run at 375 px with the long-content fixture; `scrollWidth` equals 375.
6. **P6 (must) Tour once:** a new account finishes setup; on `/runs` the intro plays (Skip appears at 3 s), then the 7-step tour; Skip tour; reload: no tour; Help › Replay tour shows it again.
7. **P7 (should) Sample run:** Help › Tour a sample run; the replay reaches the Demo card in about 120 s, Pause stops it, Back/Next jump beats, and the network log shows no mutating request.
8. **P8 (should) Phone view:** at 375 px a running fake run shows `Building · 1/3 tasks` and "Running the checks round 1" on the task under check.
9. **P9 (should) Skill download:** `curl /api/v1/meta` returns the three URLs; the install command from Settings › Agent downloads `…/api/v1/skills/gx-prd/SKILL.md` and saves the real skill; the same command pointed at a URL that serves HTML exits non-zero with "That download isn't the gx-prd skill. Check the URL."
