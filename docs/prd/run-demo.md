# Run demo: show what was built

| | |
| --- | --- |
| Status | Draft for review |
| Date | 2026-11-20 |
| Product spec | [`cloud-product.md`](cloud-product.md) (6.7, 7.10, 7.11, 7.17) |
| Architecture | [`../architecture.md`](../architecture.md) (5.7) |
| Updated by | [`pr-before-demo.md`](pr-before-demo.md): the PR now opens before the demo, which gets up to 40 minutes |

## Problem

When a run ends, the user gets a PR with a diff, the task list and notes. To learn what was actually built (what the new screen looks like, what the new endpoint returns), they have to check out the branch, start the app and try it themselves. For a run that took hours of unattended work, that's the slowest part of the review, and the reason many users only skim the result.

Today nothing in a run ever starts the app. The setup knows install, build, lint and test (`SetupSpec`), the checks prove the code compiles and the tests pass, and no one looks at the feature working.

## Goals

1. At the end of every fully done run, a **demo agent** in the sandbox starts the app and records what was built: a video of the new UI flow, real request and response examples for API changes, and command output for CLI or database changes.
2. The demo is shown in the PR (a GIF that plays inline, linked to the run page) and on the run page (a **Demo** section with the full video and every example).
3. The demo agent learns how to start the repo's app on its own and writes it down in `.gx/demo.md`, which is committed in the PR and reused by later runs.
4. The demo never blocks the PR, never leaks a test secret, and never changes the app's code.

## Workflow

```mermaid
flowchart TD
  A["All tasks merged"] --> B["Bring in latest base<br/>(each repo, checks again)"]
  B --> C{"Run fully done?"}
  C -- "no (partial, stopped, cancelled)" --> H["Bundle each repo"]
  C -- "yes" --> D["Demo agent:<br/>read or write .gx/demo.md"]
  D --> E["Start the app(s)<br/>plan flows from PRD + changed files"]
  E --> F["Record: UI video, API examples,<br/>CLI / migration output"]
  F --> G["Scrub text, OCR-check video,<br/>encode MP4 + GIF, upload"]
  G --> H
  D -.->|"fails or 10 min cap"| X["Demo skipped, reason kept"]
  E -.->|"fails"| X
  X --> H
  H --> I["finished event<br/>(with demo result)"]
  I --> J["Worker: push, PR with Demo section"]
  J --> K["Run page: Demo section"]
```

## Decisions

| Decision | Why |
| --- | --- |
| A plain screen recording of the real app, not a narrated or still-frame explainer (such as an animatic). | The point is to see the feature working. No voice, no captions, no storyboard. |
| An agent, not a fixed script, does the whole step: starts the app, chooses the flows, drives the browser, sends the requests. | Every repo starts differently and every feature has a different flow; only an agent can handle that unattended. |
| The demo agent keeps its own notes in `.gx/demo.md` (Markdown), separate from `.gx/setup.json`. It reads the file when it exists, writes it when it doesn't, and updates it when it had to fix something. | Starting an app (services, seed data, login) is easier to describe in prose than in a schema, and the agent is the one that reads it. Keeping it in the repo lets the user review and fix it, and later runs start faster. |
| `.gx/demo.md` is committed on the run's branch and goes into the PR whenever it was created or changed. | Same reason as `.gx/setup.json`: the user keeps it. |
| The agent works from the PRD, the task list and the **list of changed files** (paths and line counts), not the whole diff. It opens only the files it needs. | The full diff is large and mostly irrelevant to "what should I show"; the file list says which areas changed. |
| The agent decides what to record: UI files changed → a video of the new flow; routes or handlers changed → request and response examples; CLI or migrations changed → command output. Several kinds when several apply. | The PRD and the file list are enough to tell; asking the user would block the run. |
| Only **fully done** runs get a demo. A partly done run (compute limit, expired question, cancel, soft or hard stop) gets its draft PR with no demo. A continuation that ends fully done records the whole feature and adds the Demo section to the same PR. | A half-built feature makes a misleading demo, and the stop reasons are exactly the cases with no compute left. |
| The demo is always the last step before the PR: after the latest base is brought in and checked, before the bundles are made. | It must show the code that will be in the PR, and `.gx/demo.md` must be in the bundle. |
| The demo never blocks the PR. Any failure (the app won't start, a flow fails, the cap is reached, a secret was seen) is reported in the PR's Demo section with the reason. | The PR is the product; the demo is a review aid. |
| A broken flow is reported, not fixed. The demo agent never edits the app's code; the runner reverts any change it made outside `.gx/demo.md`. | Fixing code after the checks passed would ship unchecked changes. |
| It counts toward the run's compute, with a hard cap of 10 minutes for the whole step. | The user pays for what it uses; the cap keeps a stuck app from eating the run. |
| Outside services the app needs (payments, auth, maps) are mocked or stubbed, through the repo's test mode where it has one. Real hosts are used only if they're already in the repo's extra allowed hosts. The PR lists what was mocked. | The sandbox only reaches allowed hosts, and a demo shouldn't block on the user. |
| In a multi-repo run, the agent starts every repo's app, wires them together (the web app points at the local API) and records one demo. Every PR of the run shows the same demo. | The feature usually spans the repos; one end-to-end flow shows it best. |
| Test secrets: text (API examples, CLI output) is scrubbed like transcripts. The video is checked with OCR on sampled frames; if a secret value appears, the video and GIF are dropped, and the PR says so. Authorization and cookie header values are always shown as `***`. | Secrets must never leave the sandbox (PRD 8), and a video can't be scrubbed reliably. |
| Media lives in our object storage, next to bundles and transcripts, and is purged with the run after 30 days. | Same retention as the rest of the run (PRD 7.17). Accepted: after 30 days, the PR's GIF shows as a broken image. |
| The GIF in the PR is served from an unguessable public URL; the MP4 and the full demo are on the run page, behind login. | GitHub can only show an image it can fetch without our login. The GIF is short and only shows the new flow. |
| No before and after screenshots, no step timestamps, no voice or captions. | Out of scope for now (see Non-goals). |

## Non-goals

- Before and after comparisons (running the base branch's app too).
- Voice, captions, narration or a storyboard (an animatic).
- Fixing the code when the demo finds a broken flow, or treating a broken flow as a failed check.
- Demos for partly done runs.
- Mobile apps, desktop apps or anything that isn't a web page, an HTTP API or a command.
- Keeping demo media longer than 30 days.
- Letting the user choose or script the flows (in the PRD or in settings). The agent decides.
- Asking the user anything during the demo step.

## User stories

- As a reviewer, I open the PR and see a GIF of the new flow working, so I know what was built before I read the diff.
- As a reviewer of an API change, I see the real request and the real response for each new or changed endpoint, so I can check the shape without running it.
- As a user, I open the finished run's page and watch the full video, with the API examples and the command output, in a Demo section.
- As a user, I find `.gx/demo.md` in the PR, read how gx started my app, and fix it if it's wrong, so the next run starts faster.
- As a user whose app couldn't be started, I see in the PR exactly why there's no video, and the PR is otherwise unaffected.
- As a user with test secrets, I trust that none of them appear in the demo.
- As a user who continued a partly done run, I get the demo of the whole feature when the continuation finishes.

## Requirements

### Sandbox image (`apps/runner/e2b/e2b.Dockerfile`)

- Add Playwright with its Chromium (and its system dependencies), `ffmpeg` and `tesseract-ocr` (English data), at pinned versions. Chromium is installed at image build time; the sandbox never downloads a browser.
- Update `apps/runner/e2b/build-template.md` if the build steps change.

### The demo agent (`apps/runner/src/agents/`)

- New `DemoAgent` interface in `types.ts`, added to `Agents` and `createAgents` (`index.ts`): `RealDemoAgent` (`real-demo-agent.ts`, through `runClaudeJson` with `allowTools: true`, like `RealSetupAgent`) with `ENGINE=real`, `FakeDemoAgent` (`fake-demo-agent.ts`, driven by the fake scenario) otherwise.
- New prompt `prompts/demo.md`. It tells the agent to:
  1. read `.gx/demo.md` in each repo, or work out how to start the app (README, package scripts, compose files, `.gx/setup.json`) and write `.gx/demo.md`;
  2. read the PRD, the task list and the changed-files list it is given, and open only the files it needs;
  3. start the app(s) and wait until they answer; mock or stub outside services that aren't allowed hosts;
  4. write a short plan: which flows, which endpoints, which commands, and why;
  5. record each UI flow with a Playwright script it writes in the demo work folder, using `recordVideo` at 1280x720, headless Chromium, and log in with the test user described in `.gx/demo.md` (passwords come from the repo's test secrets, never written in the file);
  6. send real requests for each new or changed endpoint and keep the request and response;
  7. run the relevant CLI commands or migrations and keep their output;
  8. edit nothing in the repos except `.gx/demo.md`;
  9. reply with the demo manifest (below) as JSON.
- Work folder: `<workdir>/.demo/` (outside every repo), holding the scripts, the raw videos and the agent's notes.
- Inputs it gets: the PRD text, the tasks (seq, title, summary), per repo the changed files (`git diff --numstat <finalBaseSha>..HEAD`), each repo's path, and the setup spec.
- Timeout: the whole demo step (agent, encoding, checks, uploads) is capped at **10 minutes** (`DEMO_TIMEOUT_MS`). At the cap, the agent and every process it started are killed.

### `.gx/demo.md`

- One per repo, Markdown, written by the agent for the agent. It must say how to start the repo's app (services, commands, ports), how to know it's ready, how to seed data and log in (naming test secrets by name only), and what outside services are mocked and how.
- No secret values. The runner scrubs the file with `withoutSecretValues` before committing it.
- Committed on the run's branch only when it was created or its content changed. The finished event reports `demoFileChanged` per repo.

### The demo manifest (`packages/contracts/src/demo.ts`)

```ts
export const DemoManifest = z.object({
  /** What the agent chose to show, and why, in a sentence or two. */
  plan: z.string(),
  videos: z.array(z.object({
    title: z.string(),          // "Add an API key from Settings"
    file: z.string(),           // path in the work folder, raw .webm
  })),
  api: z.array(z.object({
    title: z.string(),          // "Create an API key"
    request: z.object({
      method: z.string(), url: z.string(),
      headers: z.record(z.string(), z.string()).default({}),
      body: z.string().nullable(),
    }),
    response: z.object({
      status: z.number().int(),
      headers: z.record(z.string(), z.string()).default({}),
      body: z.string().nullable(),
    }),
  })),
  cli: z.array(z.object({ title: z.string(), command: z.string(), output: z.string() })),
  /** Outside services that were mocked or stubbed, in words ("Stripe: test mode with a stub server"). */
  mocked: z.array(z.string()),
  /** A flow or endpoint that didn't work as the PRD describes, in words. */
  problems: z.array(z.string()),
});
```

The published form (`DemoView`, stored and served) replaces `file` with the uploaded `videoKey` and `gifKey`, and adds the result:

```ts
export const DemoResult = z.object({
  status: z.enum(['recorded', 'skipped']),
  /** Set when skipped, or when part of it was dropped. */
  reason: z.enum(['app_not_started', 'agent_failed', 'timeout', 'secret_in_video', 'nothing_to_show']).nullable(),
  /** The detail, in words ("`pnpm dev` exited: port 3000 in use"). Scrubbed. */
  detail: z.string().nullable(),
  manifestKey: z.string().nullable(),
});
```

### Runner wrap-up (`apps/runner/src/phases/wrap-up.ts`)

- Reorder `wrapUpPhase`: bring in the latest base for **every** repo first, then run the demo step, then for each repo add `.gx/setup.json` and `.gx/demo.md`, bundle and upload, then `finish`.
- The demo step (`phases/demo.ts`) runs only when `outcomeOf(ctx).outcome === 'done'` and the run wasn't soft or hard stopped. Otherwise it is skipped and the finished event carries no demo.
- Progress lines (shown live): `Recording the demo`, `Starting <repo>`, `Recording: <flow title>`, `Checking the demo for secrets`, `Uploading the demo`.
- After the agent replies, the runner:
  1. reverts every change in each repo except `.gx/demo.md` (`git checkout` and `git clean` of everything else), and logs that it did;
  2. scrubs every text field of the manifest with `withoutSecretValues`, and replaces the values of `authorization`, `cookie`, `set-cookie` and `x-api-key` headers with `***`;
  3. converts each video to MP4 (H.264, 30 fps, at most 20 MB, longest flows first if they need trimming), and makes one GIF of the first video (at most 15 seconds, 800 px wide, at most 5 MB);
  4. runs OCR on one frame per second of each video; if any test secret value (at least 6 characters) appears, drops all videos and the GIF and sets `reason: 'secret_in_video'`;
  5. uploads the MP4s, the GIF and the manifest with new upload kinds `demo_video`, `demo_gif` and `demo_manifest`;
  6. stops every process it started for the demo.
- Any error in the step is caught: the run continues to bundling with `status: 'skipped'` and the matching reason. The step never fails the run.

### Contracts (`packages/contracts/src/runner.ts`, `runs.ts`)

- `UploadRequest.kind` gains `demo_video`, `demo_gif`, `demo_manifest`.
- The `finished` event gains `demo: DemoResult.optional()` (absent when the run wasn't fully done) and, per repo, `demoFileChanged: z.boolean()`.
- `RunDetail` gains `demo: DemoView.nullable()`.

### Server (`apps/server/src/modules/`)

- Store the demo result on the run (a nullable `demo` JSON column on `runs`, migration in `packages/db`). Update `docs/data_models.md`.
- `GET /runs/:id/demo/videos/:n` redirects to a short-lived signed URL of the MP4 (run owner only).
- `GET /media/demo/:token.gif` serves the GIF without login. The token is random (at least 128 bits), stored with the run, and stops working when the run is purged or deleted.
- `purge_old_data` and run and account deletion remove the demo objects and clear the column.
- PR description (`prs/description.ts`): a new `## Demo` section after "Review and test notes":
  - recorded: the GIF as `[![Demo](<gif url>)](<run url>#demo)`, the line `Full video and examples on the run page.`, the agent's `plan`, then each API example as a fenced `http` block (request, blank line, response), each CLI example as a fenced `console` block, `Mocked: …` when anything was mocked, and `Didn't work as described: …` for each problem;
  - when the GIF was dropped or there's no UI flow: the same without the image;
  - skipped: `No demo: <reason in words>.` with the detail, using these texts:
    - `app_not_started`: `the app couldn't be started`
    - `agent_failed`: `the demo agent failed`
    - `timeout`: `recording took longer than 10 minutes`
    - `secret_in_video`: `the video showed a test secret, so it was left out` (the text examples are still shown)
    - `nothing_to_show`: `nothing in this change can be shown running`
  - Long bodies are cut at 60 lines with `… (cut)`. The section is omitted entirely when the run has no demo (partly done).
  - `.gx/demo.md`, when it changed, is noted under "Review and test notes": `Adds .gx/demo.md, how gx starts this app for the demo, so later runs can reuse it.` (or `Updates …`).
- In a multi-repo run, every PR gets the same Demo section.

### Run page (`apps/client/src/pages/run/`)

- A **Demo** card (`DemoCard.tsx`, anchor `#demo`) on a finished, fully done run, above "Pull requests": a video player for each recorded flow (with its title), then the API examples (request and response, collapsible), CLI output, mocked services and problems.
- While the demo step runs, the activity feed shows its progress lines.
- When the demo was skipped: the card shows `No demo` and the reason, as in the PR.
- No Demo card on partly done runs.

### Continuations

- A continuation that ends fully done records the whole feature (not only the new tasks), and its PR update includes the Demo section. The source run's page keeps no demo (it was partly done).

### Docs

- `docs/architecture.md` 5.7 and `docs/prd/cloud-product.md` 6.7 mention the demo step and the Demo section.

## Acceptance criteria

- [ ] The sandbox image has Chromium (Playwright), `ffmpeg` and `tesseract`; `node -e "require('playwright').chromium.launch()"` succeeds in the sandbox without a network download.
- [ ] A fully done run on a repo with a web UI change ends with a PR whose description has a `## Demo` section with an inline GIF linking to `<run url>#demo`.
- [ ] The GIF URL returns `200` with `image/gif` without login, and `404` after the run is purged or deleted.
- [ ] The run page of that run shows a Demo card with a playable MP4 for the flow; `GET /runs/:id/demo/videos/0` returns a redirect for the owner and `404` for another user.
- [ ] A fully done run with an API change shows each new or changed endpoint's request and response in the PR as `http` blocks, with `authorization` and `cookie` values shown as `***`.
- [ ] A fully done run with a migration shows the migration command and its output in a `console` block.
- [ ] A repo with no `.gx/demo.md` gets one in the PR, and the description says `Adds .gx/demo.md, …`; a second run on that repo reuses it and doesn't change it when it worked.
- [ ] If the demo agent edits an app file, the bundle doesn't contain that change, and the runner log says it was reverted.
- [ ] A partly done run (compute limit, cancel, expired question, soft or hard stop) opens its draft PR with no Demo section and no demo objects in storage.
- [ ] A continuation of that run that ends fully done updates the same PR with a Demo section showing the whole feature.
- [ ] When the app can't start, the PR opens as usual with `No demo: the app couldn't be started.` and the detail.
- [ ] When the demo step runs past 10 minutes, it is killed, the PR opens with `No demo: recording took longer than 10 minutes.`, and no demo process is left running.
- [ ] When a test secret value is visible in the recorded app, the PR has no GIF and the run page no video, the Demo section says `the video showed a test secret, so it was left out`, and no secret value appears in the PR, the manifest or the logs.
- [ ] In a multi-repo run, both apps are started together and both PRs show the same Demo section.
- [ ] Outside services the app calls are mocked, and the PR lists them under `Mocked:`.
- [ ] The demo's compute counts toward the run's compute.
- [ ] Purging a run older than 30 days deletes its demo objects and clears its `demo` column.
- [ ] With `ENGINE=fake`, the fake demo agent's scenarios (recorded, each skip reason) are covered by runner and server tests, and `pnpm test` passes.
