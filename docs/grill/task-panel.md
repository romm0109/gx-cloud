# Grill: task panel (switching tasks, readable transcript)

## What exists today

- The run page's side panel shows one task, picked automatically: escalated, else the first running, else the first not started, else the last. No way to choose; the graph is read-only. Parallel tasks after the first are invisible.
- Phones already open a full-screen task view when a task is tapped (`/runs/:runId/tasks/:seq`).
- Header: task #, state pill, title, depends on / unblocks, attempt, diff totals, a one-line activity box (state-level text such as "Coding").
- Tabs: Summary (summary, spec, failure cause, answer button), Transcript, Diff stats.
- Transcript: the raw lines the engine writes to each agent's log file, every line labelled "Agent", grouped by source (Coder, Checks round N, Fix round N, Merge). Reviewer and run-level agents are dropped. Last 2,000 lines, polled while live.
- The log lines are the agent CLI's raw JSON: Claude stream-json events (assistant/tool_use, user/tool_result, system task_started/task_notification, with ANSI codes) or, with Codex, Codex's `exec --json` events (thread/turn/item events). Neither is parsed today.

## Product decisions

1. Switching tasks: clicking graph nodes and pinning until "Follow the run" belong to the custom-reviewers PRD (branch `claude/determined-mccarthy-v03nv0`, `docs/prd/custom-reviewers.md`). This feature builds on it and starts after it merges.
2. The picked task goes in the page address (`?task=N`): reload, back and shared links keep it. Any task can be picked (running, done, failed, waiting, not started).
3. After a pick, the panel stays on it. It doesn't jump when another task starts or asks a question (the question banner still says so).
4. Transcript format: the agent's messages as text, and each tool use as one plain action line ("Ran pnpm typecheck", "Edited src/x.ts (+12 −3)", "Read …", "Searched for …"). Output is folded under the line and opens on click, colors removed, errors in red. Same look for Claude and Codex.
5. Reasoning: one folded "Thinking" line, only when the agent's log actually holds reasoning (Codex reasoning items, Claude thinking blocks). Nothing is shown when there is none.
6. Activity box: the step plus the agent's latest action, live ("Coding · Running pnpm typecheck").
7. Checks round N: one folded block per round ("Checks round 2 failed"), opening into the plain output with colors removed.
8. Unrecognised lines: known noise (token usage, task started/notification notices, init) is hidden. Anything else unrecognised shows as a small dim line, so a format change never blanks the transcript.
9. Raw log: a "Download raw log" link at the bottom of the Transcript tab. No raw/readable toggle.
10. Sub-agents: one line, "Started a helper: <task>", with the helper's steps folded inside.
11. Scrolling: virtual/infinite list. It opens at the bottom (latest step) and sticks there as steps arrive. Scrolling up stops the follow, shows "Jump to latest" (with a count when new steps arrived while scrolled up: "3 new steps ↓"), and loads earlier steps as you reach the top, all the way to the task's first step. No 2,000-line cut-off.
12. Old runs: their saved raw transcripts are shown in the new readable view too.

## Depth level

Mechanics (states, data, order, failures). No file-level detail unless asked.

## Facts found (graph-execution 2.0.7)

- The engine runs Claude with `-p --output-format stream-json --verbose`, Codex with `exec --json`, and also supports Qwen (Claude's format) and OpenCode.
- `writeAgentLogs` appends each agent's output to `<runDir>/logs/<label>.log`. The provider parsers (`parseClaudeLine`, `parseCodexLine`) turn the agent's own messages into plain text (possibly several lines). Every other line is the raw JSON, and stderr is plain text.
- Our runner (`LogFollower`) copies each line unchanged into the task's transcript file (kind `agent`), uploads it while the task is live, and the server returns the last 2,000 lines.

## Technical decisions

1. Translation happens on the server, when the transcript is read. The saved raw file stays the source of truth, so old runs and later parser fixes apply everywhere. The server caches the parsed result per stored file.
2. Format detection is per line, from each format's own fields (Claude/Qwen: `type` assistant/user/system/result; Codex: `thread.*`/`turn.*`/`item.*`; OpenCode: `tool_use` with `part`). Plain-text lines next to each other merge into one message. No provider is passed in.
3. Paging: steps are numbered. On open the browser gets the last 100. Scrolling up asks for the 100 before step N. While live it polls for the steps after the last one it has, and those feed "N new steps ↓". A virtual list draws only the visible rows.
4. Folded output comes with its step, cut to the last ~20 KB, with "Output shortened, download the raw log for all of it".
5. Activity box: the runner runs the same parser on each line it follows and sends the latest action as the task's activity, only when it changes. The parser lives in a shared package used by the runner and the server.
6. In-progress tools: a spinner line ("Running pnpm typecheck…"). Live polls re-send the last few steps, so the line is updated in place when the result arrives. Step numbers never shift (the raw file only grows, and parsing is deterministic).
7. If the parser fails on a whole file: the server logs the error (run, task) and sends one folded step, "Couldn't read this transcript", with the raw lines inside.
8. Test fixtures: no full real logs exist. Fixtures are built from the published formats below (Claude: Agent SDK message types; Codex: `codex-rs/exec/src/exec_events.rs`), plus the user's pasted Claude excerpt as the one real sample. A real Claude and a real Codex log are captured from the first runs after release and added as fixtures. Until then, unknown events show as dim lines (product decision 8), so a gap is visible, not silent.

9. Codex edits show path and kind with no counts ("Edited x.ts", "Created y.ts", "Deleted z.ts"). Claude edits show +/− counts worked out from the edit's own text.
10. Codex helpers (`collab_tool_call`): one folded "Started a helper: <prompt>" line with the helper's status and final message inside, plus its steps if they appear in the log.

```mermaid
flowchart LR
  CLI[Agent CLI<br/>Claude / Codex] -->|stdout| ENG[Engine log file<br/>text + raw JSON]
  ENG -->|every 2 s| RUN[Runner follower]
  RUN -->|raw lines, unchanged| STORE[(Task transcript file)]
  RUN -->|parser: latest action, on change| ACT[Activity box]
  STORE --> SRV[Server: parse + cache<br/>numbered steps]
  SRV -->|last 100 / before N / after N| UI[Virtual list<br/>stick to bottom, N new steps]
  STORE -->|Download raw log| UI
```

## Claude `stream-json` format (Agent SDK `SDKMessage`, code.claude.com/docs/en/agent-sdk/typescript)

What the engine writes: `assistant` lines with text become plain text (`parseClaudeLine`). Everything else stays raw JSON. Qwen uses the same format.

- `assistant {message: {content[]}, parent_tool_use_id, agent_id?}`: blocks `text {text}`, `thinking {thinking, signature}`, `redacted_thinking {data}`, `tool_use {id, name, input}`.
  - **Risk:** the engine's `parseClaudeLine` keeps only the text when a message has both text and `tool_use`, so that tool call is lost from the log. Claude normally sends one block per message, so this should be rare. Confirm with the first real fixture.
- `user {message: {content[]}, parent_tool_use_id, tool_use_result?}`: blocks `tool_result {tool_use_id, content: string | blocks, is_error}`. `tool_use_result` holds the tool's structured output: Bash `{stdout, stderr, interrupted}`; Edit `{filePath, structuredPatch[{oldStart, oldLines, newStart, newLines, lines}]}` (source of the +/− counts); Write `{type: create|update, filePath, structuredPatch}`; Read `{type: text, file: {filePath, numLines}}`; Grep/Glob `{numFiles, filenames}`; Agent `{status, content, totalToolUseCount}`.
- `result {subtype: success | error_*, result?, is_error, num_turns, duration_ms, total_cost_usd, errors?}`: the run's end. Shown as one last line ("Finished" / "Stopped: <error>").
- `system`: `init` (hidden), `task_started` / `task_progress` / `task_notification` (hidden, since the tool line already covers them), `compact_boundary` ("Context compacted" dim line), `status`, `hook_*`, `api_retry`, `model_refusal_fallback` (hidden or dim).
- Hidden noise: `stream_event`, `tool_progress`, `rate_limit_event`, `tool_use_summary`.
- Sub-agents: an `Agent` (alias `Task`) `tool_use {description, prompt, subagent_type}`. The helper's messages carry `parent_tool_use_id` = that tool_use id, and fold under it.
- Tool inputs used for action lines: Bash `command`, `description`; Read/Write/Edit `file_path`; Glob `pattern`; Grep `pattern`, `path`; WebFetch `url`; WebSearch `query`; TodoWrite `todos`; `mcp__<server>__<tool>`. Anything else: "Used <name>".

## Codex `exec --json` format (from openai/codex `codex-rs/exec/src/exec_events.rs`)

- Events: `thread.started {thread_id}`, `turn.started`, `turn.completed {usage}`, `turn.failed {error.message}`, `item.started|item.updated|item.completed {item}`, `error {message}`.
- Items (`id`, `type`, …): `agent_message {text}`, `reasoning {text}`, `command_execution {command, aggregated_output, exit_code, status: in_progress|completed|failed|declined}`, `file_change {changes[{path, kind: add|delete|update}], status}` (completed only, **no line counts**), `mcp_tool_call {server, tool, arguments, result, error, status}`, `collab_tool_call {tool: spawn_agent|send_input|wait|close_agent, prompt, receiver_thread_ids, agents_states, status}` (sub-agents), `web_search {query, …}`, `todo_list {items[{text, completed}]}`, `error {message}`.
- The engine turns completed `agent_message` items into plain text. Every other event stays as raw JSON in the log.

## Open questions

- Product and technical summaries are both confirmed.
- Depends on the custom-reviewers PRD merging first (clickable graph, pinning, "Follow the run").
- Capture a real Claude and a real Codex task log after release, and add them as fixtures.

## Dropped

- The 2,000-line transcript limit.
- The "Agent" label on every row.
- Parsing in the runner or the browser.
