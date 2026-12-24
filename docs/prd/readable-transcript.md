# Readable task transcript

Decision log: `docs/grill/task-panel.md`.

## Problem

The run page's Transcript tab shows each line of the agent's log as it was written: raw Claude `stream-json` or Codex `exec --json` events, with ids, token usage and terminal color codes, every row labelled "Agent". Nobody can follow what the agent did. Only the last 2,000 lines are shown, the list doesn't follow new lines, and the activity box under the task title only says the step ("An agent is working on the task"), never what the agent is doing right now.

## Goals

1. The Transcript tab shows the agent's work as readable steps: messages, one plain line per tool use with its output folded underneath, a folded "Thinking" line when the log has reasoning, one folded block per checks round, and one folded line per helper agent. It looks the same for Claude (and Qwen) and Codex.
2. The transcript is a virtual, infinite list. It opens at the newest step, sticks to the bottom while the task is live, stops following when the user scrolls up (showing "N new steps ↓"), and loads earlier steps all the way back to the first. There is no 2,000-line limit.
3. A **Download raw log** link gives the raw lines.
4. While the agent works, the activity box shows the step and its latest action, e.g. `Coding · Running pnpm typecheck`.
5. Old runs' saved transcripts show in the readable view too.

## Flow

```mermaid
flowchart LR
  CLI["Agent CLI (Claude / Codex)"] -->|stdout| ENG["Engine log file: text + raw JSON"]
  ENG -->|every 2 s| RUN[Runner LogFollower]
  RUN -->|raw lines, unchanged| STORE[(Task transcript file)]
  RUN -->|ActivityTracker, on change| ACT["task_activity: Coding · Running X"]
  STORE --> SRV["Server: parseTranscript + cache"]
  SRV -->|"steps: last 100 / before N / from N"| UI["Virtual list, sticks to bottom"]
  STORE -->|raw endpoint| DL[Download raw log]
```

## Decisions

| Decision | Why |
|---|---|
| The runner keeps saving raw lines unchanged. The server translates them when they are read. | Old runs get the new view, and parser fixes apply to every run. A bug never gets baked into saved data. |
| One parser in `@graph-execution-cloud/shared`, used by the server (steps) and the runner (activity). | The transcript and the activity box always agree. |
| The format is recognised per line from its own fields. No provider is passed in. | Old transcripts don't record the provider. Mixed files (stderr, plain text) work. |
| Steps are numbered from 0 in file order. Pages hold 100 steps: the last page, `before=N`, or `from=N`. | Infinite scroll in both directions. Parsing an append-only file is deterministic, so numbers never shift. |
| A live poll asks `from=<last seq the client has>`, so the last step is re-sent and replaced in place. | A running tool's spinner line turns into done or failed without becoming a new step. |
| Folded output comes with its step, cut to the last 20,000 characters. | It opens instantly. Huge outputs don't bloat pages. The raw download has everything. |
| Codex file changes show the path and kind with no line counts. Claude edits show +/− counts from `structuredPatch`. | Codex's `file_change` item has no counts. |
| Known noise is hidden. Unknown lines show as dim `note` steps. | A CLI format change never blanks the transcript silently. |
| If the parser throws on a file, the server logs the error and returns one `raw` step that holds every line. | The user still sees something, and we hear about it. |
| Task selection (clickable graph, "Follow the run", `?task=N`) is out of scope. | It belongs to the custom-reviewers PRD. `?task=N` is a small follow-up after that merges. |
| The virtual list uses `@tanstack/react-virtual`. | Rows have variable heights (folded output). The client already uses TanStack Query. |

## Non-goals

- Picking a task on wide screens, pinning, "Follow the run", `?task=N` (custom-reviewers PRD and a follow-up).
- Changing the Summary or Diff stats tabs.
- AI-written summaries of what the agent does.
- Reviewer and run-level agent logs (still dropped, as today).
- Changing what the runner stores, or the engine.
- End-to-end tests (see AGENTS.md).

## User stories

- As a user watching a run, I open a task's Transcript and read "Read `packages/db/src/schema/runs.ts`", "Ran `pnpm typecheck`" (failed, red), "Edited `apps/runner/src/x.ts` (+12 −3)", with the agent's messages between them.
- As a user, I click "Ran `pnpm nx typecheck runner`" and see its output without color codes.
- As a user, I scroll up to read while the task runs, see "3 new steps ↓", and click it to jump back to the bottom.
- As a user of a long task, I scroll to the top and earlier steps keep loading until the first one.
- As a user on a Codex run, I see the same kind of lines: "Ran …", "Edited x.ts", "Thinking", "Started a helper: …".
- As a user, I glance at the activity box and read `Coding · Running pnpm typecheck` without opening the transcript.
- As a user debugging a strange run, I click **Download raw log** and get the raw lines.

## Requirements

### Raw input (unchanged)

The task's stored transcript is JSONL. Each line is today's `TranscriptLine` (`{ kind, text, source? }`), where `text` is one line of the engine's agent log and `source` is `Coder`, `Checks round N`, `Fix round N` or `Merge` (see `apps/runner/src/engine/log-follower.ts`). Each `text` is one of:

- **plain text**: an agent message (the engine's `parseClaudeLine` / `parseCodexLine` turn message events into text, possibly spread over several lines), stderr, or checks output;
- **Claude / Qwen `stream-json`** (Agent SDK `SDKMessage`);
- **Codex `exec --json`** (`codex-rs/exec/src/exec_events.rs`).

The field references for both formats are in `docs/grill/task-panel.md` ("Claude `stream-json` format", "Codex `exec --json` format").

### Contracts (`packages/contracts/src/runs.ts`)

```ts
export const TranscriptStep: z.ZodType<TranscriptStep> = z.lazy(() =>
  z.object({
    seq: z.number().int().min(0),
    source: z.string(),
    kind: z.enum(['message', 'action', 'thinking', 'checks', 'helper', 'result', 'note', 'raw']),
    text: z.string(),
    status: z.enum(['running', 'ok', 'error']).optional(),
    added: z.number().int().optional(),
    deleted: z.number().int().optional(),
    output: z.string().optional(),
    outputTruncated: z.boolean().optional(),
    children: z.array(TranscriptStep).optional(),
  }),
);

export const TranscriptStepsResponse = z.object({
  steps: z.array(TranscriptStep),
  /** Number of top-level steps in the whole transcript. */
  total: z.number().int(),
});
```

`TranscriptResponse` and `MAX_TRANSCRIPT_LINES` are removed. The raw `TranscriptLine` stays (the runner writes it).

### Parser (`packages/shared/src/transcript/`, exported from the package index)

- `parseTranscript(lines: { text: string; source?: string }[]): TranscriptStep[]`: pure and deterministic. A step never spans two `source`s (a missing source counts as `Coder`).
- Plain-text lines in a row of the same source merge into one `message` step (joined with `\n`). ANSI codes are stripped everywhere (reuse the regex in `log-follower.ts`, moved into the shared package).
- A source matching `/^Checks round (\d+)$/` becomes one `checks` step per round: text `Checks round N failed`, status `error`, output = its lines.
- **Claude** (a JSON object with `type` `assistant` | `user` | `system` | `result` | `stream_event` | `tool_progress` | `rate_limit_event` | `tool_use_summary`):
  - `assistant` `text` blocks → `message`. A `thinking` block with non-empty `thinking` → `thinking` (text `Thinking`, output = the thinking). `redacted_thinking` → hidden.
  - `tool_use` → an `action` with status `running`, keyed by its `id`. The matching `user` `tool_result` (`tool_use_id`) sets status `error` when `is_error`, else `ok`. Output = Bash `tool_use_result.stdout` (else the `tool_result` content, strings joined). Edit/Write `+/−` are counted from `tool_use_result.structuredPatch[].lines` (lines starting with `+` / `-`).
  - Action text by tool name: `Bash` → `Ran \`<command>\``; `Read` → `Read \`<file_path>\``; `Write` → `Created \`<path>\`` (or `Wrote` when `tool_use_result.type` is `update`); `Edit` / `MultiEdit` / `NotebookEdit` → `Edited \`<path>\``; `Glob` → `Listed files \`<pattern>\``; `Grep` → `Searched for \`<pattern>\``; `WebFetch` → `Fetched <url>`; `WebSearch` → `Searched the web for "<query>"`; `TodoWrite` → `Updated the plan`; `Agent` / `Task` → a `helper` step `Started a helper: <description>`; `mcp__<server>__<tool>` → `Used <server> · <tool>`; anything else → `Used <name>`. Paths are shown relative to the repo when they start with the worktree path (strip everything up to and including `/.graph-execution/worktrees/<id>/` or the first `/repos/<owner>/<repo>/`). Otherwise they are shown as is.
  - Lines with a non-null `parent_tool_use_id` go into the `children` of the `helper` step with that tool use id (same rules, recursively). With no such helper, they are top-level.
  - `result`: `subtype` `success` → `result` step `Finished` (status `ok`). Otherwise `Stopped: <errors joined or subtype>` (status `error`).
  - `system` `compact_boundary` → `note` `Context compacted`. `system` `api_retry` → `note` `Retrying the model API`. Other `system` subtypes, `stream_event`, `tool_progress`, `rate_limit_event`, `tool_use_summary` and `user` messages with no `tool_result` → hidden.
- **Codex** (a JSON object whose `type` is `thread.started` | `turn.started` | `turn.completed` | `turn.failed` | `item.started` | `item.updated` | `item.completed` | `error`):
  - Items are keyed by `item.id`. `item.started` creates the step, and later events for the same id update it in place.
  - `agent_message` → `message`; `reasoning` → `thinking` (output = text); `command_execution` → `Ran \`<command>\`` (output `aggregated_output`; status `running` while `in_progress`, `ok` on `completed` with exit code 0, `error` for `failed`, `declined` or a non-zero exit code); `file_change` → one `action` per change: `Edited`, `Created` or `Deleted \`<path>\`` (status `error` when the item `failed`); `mcp_tool_call` → `Used <server> · <tool>` (output = the result `content` text or `error.message`); `collab_tool_call` with `tool: spawn_agent` → a `helper` step `Started a helper: <prompt, first 120 chars>` (output = the final `agents_states` messages); other collab tools → hidden; `web_search` → `Searched the web for "<query>"`; `todo_list` → `Updated the plan` (output = the items as `[x] text` / `[ ] text`); item `error` → `note` (status `error`).
  - `turn.failed` and top-level `error` → `result` `Stopped: <message>` (status `error`). `thread.started`, `turn.started` and `turn.completed` → hidden.
- **OpenCode** `{type: 'tool_use', part: {tool, state.input}}` → `Used <tool>`.
- Any other JSON object → `note`, text = its `type` (or `Unrecognised event`), output = the line, dim.
- Each `output` is cut to its last 20,000 characters, with `outputTruncated: true`. Each `text` is cut to 300 characters.
- `latestAction(steps)`: the text of the last top-level `action` / `helper` step, using its newest child when it has one. `undefined` when there is none.

### Server (`apps/server/src/modules/runs/task-routes.ts`)

- `GET /runs/:runId/tasks/:taskId/transcript?limit=&before=&from=` → `200 TranscriptStepsResponse`.
  - `limit`: default 100, maximum 200.
  - No cursor: the last `limit` steps. `before=N`: up to `limit` steps with `seq < N`. `from=N`: every step with `seq >= N` (at most 500).
  - A task with no transcript: `{ steps: [], total: 0 }`. A bad query value: `400 invalid_query`.
- It reads the stored file, parses the `TranscriptLine` rows (skipping torn lines, as today), then calls `parseTranscript`. The result is cached in memory per `transcriptRef` plus body byte length, LRU with 50 entries.
- If `parseTranscript` throws: log `transcript parse failed` with `runId`, `taskId` and the error. Return one step `{ seq: 0, kind: 'raw', source: 'Coder', text: "Couldn't read this transcript", status: 'error', children: <every line as a note step> }`, with `total: 1`.
- `GET /runs/:runId/tasks/:taskId/transcript/raw` → `200 text/plain; charset=utf-8`, every stored line's `text` (ANSI kept), one per line, with `Content-Disposition: attachment; filename="task-<seq>-transcript.log"`. No transcript → `404 transcript_not_found` "This task has no transcript yet." Same ownership checks as the other task routes.

### Runner activity (`apps/runner/src/engine/real-engine.ts`)

- An `ActivityTracker` per task (in `packages/shared/src/transcript/`) is fed the same raw lines as the transcript (`source` `Coder`, `Fix round N` or `Merge` only). It keeps a parser state and reports `latestAction` when it changes.
- The runner remembers the last state-level activity it sent for each task (the step from `this.steps.enter`, else `ACTIVITY[state]`). On a new action, it emits `task_activity { engineTaskId, activity: "<that> · <action>" }` with no `step`, so the Activity feed doesn't change. The action is sent without backticks: `Coding · Running pnpm typecheck`. An action with status `running` reads `Running <command>`, `Editing <path>`, `Reading <path>`, `Searching for <pattern>`. Others read as their action text.
- It sends at most one activity per task every 2 seconds. On a task state change, the tracker's action is cleared and today's behaviour applies.

### Client (`apps/client/src/pages/run/`)

- New `Transcript.tsx`, used by `TaskPanel.tsx`'s Transcript tab (and by `TaskScreen.tsx` through it). It replaces the current `<ol className="transcript">` rendering.
- Data: a new `useTranscriptSteps(runId, apiTaskId, { live, enabled })` in `apps/client/src/api/runs.ts`, built on `useInfiniteQuery`. The first page is the last 100. Earlier pages use `before=<first seq>`. While live, every 5 s it fetches `from=<last seq held>`, replaces held steps with the same `seq` and appends the rest. `useTranscript` and its type are removed.
- Rendering: a `@tanstack/react-virtual` list (add the dependency to `apps/client/package.json`) inside the tab panel, with measured row heights.
  - `message`: the text with `Rich`.
  - `action`, `helper`, `checks`, `thinking`, `result`: one line, with a status icon (spinner for `running`, red for `error`), `+N −M` when present, and a disclosure button (`aria-expanded`) that shows `output` (monospace, scrollable, max height 320 px) or, for `helper` and `raw`, the `children` as nested rows. When `outputTruncated`: "Output shortened. Download the raw log for all of it."
  - `note`: a dim single line.
  - A source header row when the `source` changes, as today.
- Scrolling: it opens scrolled to the bottom. Within 40 px of the bottom it follows new steps. Otherwise it stays put and shows a floating button: `Jump to latest`, or `N new steps ↓` when steps arrived since the user scrolled away. Clicking it scrolls to the bottom and resumes following. Near the top (within 200 px) it loads the previous page and keeps the visible row in place. When the first step (`seq 0`) is loaded, no more earlier pages are requested.
- Footer: a link **Download raw log** to `/api/v1/runs/:runId/tasks/:taskId/transcript/raw`, shown when the task has a transcript.
- Empty and error texts stay as today: "Loading the transcript…", "The transcript couldn't be loaded.", "No transcript yet."
- Preview data (`apps/client/src/data/types.ts`, `mock.ts`): `Task.transcript` becomes `TranscriptStep[]`. Update the sample tasks so the preview shows each step kind.

### Docs

- `docs/runs.md`: replace the transcript description with the readable view, the infinite scroll, the raw download and the live activity.
- `docs/architecture.md` (or the closest doc): the parser lives in `packages/shared`, and the server parses at read time.

### Tests (unit and integration only, no e2e)

- `packages/shared/src/transcript/*.spec.ts` with fixtures in `packages/shared/src/transcript/__fixtures__/`:
  - `claude-bash.jsonl`: **already in the repo**. Eight real lines from a Claude task (`pnpm typecheck` / `pnpm nx typecheck runner`) stored as `TranscriptLine` rows. Don't change it.
  - `claude-full.jsonl`: built from the SDK reference. It covers text, thinking, Read, Edit with `structuredPatch`, Write, Grep, a failed Bash (`is_error`), an Agent helper with child lines, `compact_boundary`, `result`, noise events and an unknown event.
  - `codex-full.jsonl`: built from `exec_events.rs`. It covers thread/turn events, an `agent_message`, `reasoning`, `command_execution` started → completed (exit 0) and one failed (exit 1), `file_change` with add/update/delete, `mcp_tool_call`, `collab_tool_call` spawn, `todo_list`, `turn.failed`.
  - A mixed file with plain text, stderr, a checks round and a torn last line.
  - The specs assert the exact step list for each fixture, that `seq`s are stable when lines are appended, that output is truncated and that `latestAction` is right.
- Server: a route spec for paging (`limit`, `before`, `from`, `400`), the parse-failure fallback, the cache and the raw download (`200`, headers, `404`).
- Runner: a spec that following lines emits `task_activity` with `Coding · Running pnpm typecheck` once per change, with no `step`, using fake timers.
- Client: `Transcript.spec.tsx` covers rendering of every kind, expanding output, the "N new steps ↓" button after scrolling up, loading earlier pages, and the download link. Update `TaskPanel` specs and snapshots that used the old transcript.

## Acceptance criteria

- [ ] For the user's Claude excerpt, the Transcript tab shows two action lines, ``Ran `pnpm typecheck 2>&1 | grep -E "error TS" | head -20` `` and ``Ran `pnpm nx typecheck runner 2>&1 | grep -v "^$" | head -30` ``. The second opens to output without escape codes, and no `task_started` / `task_notification` rows appear.
- [ ] A Codex `command_execution` shows a spinner while `in_progress`, and becomes red with exit code 1 output after `item.completed`, without a new row.
- [ ] A Codex `file_change` with `update` on `src/a.ts` shows ``Edited `src/a.ts` `` with no counts. A Claude Edit shows `+N −M` from `structuredPatch`.
- [ ] `GET …/transcript` returns at most 100 steps by default, `before=N` returns earlier ones, `from=N` returns `seq >= N`, and `limit=999` returns `400 invalid_query`.
- [ ] A transcript of 5,000 steps loads its last 100, and scrolling to the top reaches `seq 0`.
- [ ] Scrolled up while live, one new step shows `1 new step ↓`, three show `3 new steps ↓`, and clicking it scrolls to the bottom.
- [ ] `GET …/transcript/raw` returns `text/plain` with `Content-Disposition: attachment; filename="task-3-transcript.log"`, or `404 transcript_not_found`.
- [ ] While a Claude agent runs Bash `pnpm typecheck`, the task's activity becomes `Coding · Running pnpm typecheck`, and the Activity feed gets no new line for it.
- [ ] A parser exception returns one `Couldn't read this transcript` step with the raw lines inside, and logs `transcript parse failed`.
- [ ] A run finished before this change shows its transcript in the readable view.
- [ ] `pnpm typecheck` and `pnpm test` pass.

## Test plan

All scenarios use the local stack from `TESTING.md` (`pnpm dev`, sign up, connect the fake GitHub). Unit and integration specs cover the parser, routes, runner and client; these are the manual end-to-end checks.

### P1 — Readable Claude transcript (must)
- **Steps:**
  1. Start the app as TESTING.md describes
  2. Start a run with the Claude provider on the fake repo and open the run page
  3. Open a running task's Transcript tab
- **Expected:** Rows read like 'Ran `…`', 'Read `…`', 'Edited `…` (+N −M)' and agent messages; no raw JSON, no task_started/task_notification rows, no escape codes; clicking a Ran line shows its output

### P2 — Transcript API pages steps (must)
- **Steps:**
  1. Start the app as TESTING.md describes, with a run whose task has a transcript
  2. GET /api/v1/runs/:runId/tasks/:taskId/transcript
  3. GET the same with ?before=<first seq>
  4. GET the same with ?limit=999
- **Expected:** 200 with {steps,total}, at most 100 steps; before returns the earlier steps; limit=999 returns 400 invalid_query

### P3 — Raw log download (must)
- **Steps:**
  1. Open a task that has a transcript
  2. Click Download raw log
- **Expected:** A file task-<seq>-transcript.log downloads (content-type text/plain) with the raw lines; a task with no transcript returns 404 transcript_not_found on that URL

### P4 — Stick to bottom and new-steps button (must)
- **Steps:**
  1. Open a running task's Transcript tab
  2. Scroll up while the agent keeps working
  3. Wait for new steps, then click the button
- **Expected:** The list stays put while scrolled up and shows 'N new steps ↓'; clicking scrolls to the newest step and it follows again

### P5 — Live activity box (should)
- **Steps:**
  1. Open a running task in the task panel and watch the activity box under its title
- **Expected:** It shows the step and the latest action, e.g. 'Coding · Running pnpm typecheck', and changes as the agent works; the Activity feed gets no line per action

### P6 — Old run readable (should)
- **Steps:**
  1. Open a finished run created before this change (or a seeded task with raw stored JSON lines)
  2. Open a task's Transcript tab
- **Expected:** Its transcript shows in the readable view

### P7 — Infinite scroll to the first step (should)
- **Steps:**
  1. Open a task with more than 100 steps
  2. Scroll to the top repeatedly
- **Expected:** Earlier steps keep loading until the task's first step; no 'earlier steps not shown' cut-off
