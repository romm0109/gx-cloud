# Run graph: the engine's own nodes

| | |
| --- | --- |
| Status | Draft for review |
| Depends on | `graph-execution` 2.0.7 (`graph-execution-2.0.7.tgz` at the repo root until it's published to npm) |

## Problem

The run page draws only the tasks. The engine (`graph-execution`) runs more than that: each task passes a validation gate before it merges, and once every task has merged it runs validate → code reviewer and live tester → fixer → apply, with up to 3 fix passes. Its own live view draws all of these as nodes. The cloud shows none of them, for three reasons:

- `apps/runner/src/engine/graph-execution-api.ts` reads only `state.tasks` from the engine's `state.json`. The engine's review state never leaves the sandbox.
- The data model has only `tasks` and `task_deps` (`docs/data_models.md` §5), and the product PRD asks for "the live task graph" only (`docs/prd/cloud-product.md` §6.5).
- The runner never gives the engine a config, so the engine's `validate` list is empty and the gate passes without checking anything. The repo's checks run only in wrap-up.

A user watching a run sees every task merged and then nothing happens for a while, because the review loop runs and isn't shown. When the engine gets a new kind of node, the cloud would have to copy it by hand.

## Goals

1. The run page shows exactly the nodes the engine's own live view shows: tasks, validate, every enabled reviewer, the validation fixer (once the gate has failed), the fixer and the apply node, with the engine's own status for each.
2. When a new engine release adds or renames a node, the run page shows it after a version bump only, with no other cloud change.
3. The engine's validation gate runs the repo's real checks (from the setup result), after each task and again on the merged result.

## Flow

```mermaid
sequenceDiagram
  participant E as Engine (CLI, in sandbox)
  participant R as Runner
  participant S as Server
  participant C as Run page
  R->>R: write gx-engine.config.json from the setup result
  R->>E: spawn CLI with --config
  loop every poll (1 s)
    R->>E: readRunGraph(runDir)
    E-->>R: GraphData (nodes + edges)
    R->>R: changed since last sent?
    R->>S: engine_graph { runRepoId, graph }
    S->>S: store in run_repos.engine_graph
    S-->>C: run changed (SSE)
  end
  C->>C: merge with the cloud's task rows
  C->>C: mountGraph(...).update(data)
```

## Decisions

| Decision | Why |
| --- | --- |
| The engine exports `readRunGraph(runDir): Promise<GraphData>` from `graph-execution/api`, built on the same `graphModel()` its live view uses. The runner forwards the result without looking inside it. | The engine is the only place that knows its nodes. If the cloud rebuilt the pipeline itself, every new engine node would need a cloud change. |
| The format is `GraphData` from `graph-execution/graph`, the type the engine's renderer already takes and that the client already draws with `mountGraph` (`apps/client/src/components/EngineGraph.tsx`). | It's already a public API covered by semver, and the client already renders it. Unknown node ids get the renderer's normal look, so a new node needs no client code. |
| The server stores the latest graph per repo as `jsonb` in `run_repos.engine_graph`, replaced on each event. No history, no rows per node. | We show status only. One value per repo is enough, and it keeps the stored data independent of the engine's node types. |
| Task nodes come from the cloud's `tasks` rows. Every other node (`@gate`, `@reviewer`, `@tester`, `@fixer`, `@gate-fixer`, `@merge` and any future one) comes from the engine graph. | The cloud's task rows have things the engine doesn't (the `#seq`, `dropped`, `not_done`, waiting on a question, arbiter edits). The pipeline nodes are the engine's alone. |
| The runner gives the engine a config file with `validate` set to the repo's checks and `validateAt: "task"`. | The gate shows in the graph, so it has to check something. Per task plus the merged result is the engine's default. |
| The config is written outside the clone, at `<workdir>/repos/<owner>/<repo>.gx-engine.config.json` (next to the clone at `<workdir>/repos/<owner>/<repo>`), and passed with the engine's `--config <file>` flag. | A file at the repo root could get committed by an agent and end up in the PR, and it would clash with a repo's own `graph-execution.config.json`. One file per repo: two repos of the same owner share `<workdir>/repos/<owner>`. It's inside the work folder, so the checkpoint saves it and a recovered run's `--resume` finds it (the engine refuses to resume when the config file is missing or changed). |
| Review-loop nodes are status only: no click-through, no reports, no transcripts. | Chosen for this release. The graph stays read-only, as it is today. |
| With several repos, each repo has its own pipeline (validate → … → apply) under its own tasks. Pipeline node ids are prefixed with the repo's position (`r0:@gate`), and their titles get ` · <repo name>` when the run has more than one repo. | The runner already starts one engine run per repo, so each repo really has its own review loop. |
| The engine's review loop is the cloud's "final review" (PRD 7.11, 7.12). The empty `finalReview()` stub in `apps/runner/src/phases/wrap-up.ts` is removed. | It's the same thing. A soft stop already ends the engine before its review phase, so "the final review is skipped" stays true. |

## Non-goals

- Showing reviewer findings, test plan verdicts, fixer changes or agent transcripts for review nodes.
- Putting review results into the PR description.
- Human review (`--human-review`) or a custom reviewers file per repo. The engine's built-in reviewers are used.
- Changing how wrap-up brings in the latest base and runs the checks again.
- Drawing the graph in the coding agent's `get_run_status` answer.
- Writing the engine change itself: that's done in the `graph-execution` repo (see the prompt at the end).

## User stories

- As a user watching a run, I see validate, code reviewer, live tester, fixer and apply below my tasks, and which one is running, so I know the run is still working after the last task merged.
- As a user, I see a task go to "validating" and its checks actually run, so a broken task doesn't merge.
- As a user with two repos in a run, I see one review pipeline under each repo's tasks.
- As a maintainer, when the engine adds a new kind of node, I bump the engine version and the run page shows it.

## Requirements

### Engine prerequisite

- `graph-execution` publishes a release with:
  - `readRunGraph(runDir: string): Promise<GraphData>` exported from `graph-execution/api`. It reads the run folder only and returns the same nodes and edges the live view shows at that moment. Pipeline node ids are the ones in `runner/nodes` (`@gate`, `@merge`, `@reviewer`, …). Task node ids are the engine task ids.
  - a `--config <file>` CLI flag, read instead of `<cwd>/graph-execution.config.json`, saved with the run so `--resume` uses it again.
- 2.0.7 has all of this (checked: `readRunGraph`, `GRAPH_FILE`, `GATE_NODE`/`MERGE_NODE`/`AGENT_NODE` in `api`; `--config` saved as `configFile` in the run's `state.json`; its hash is checked on `--resume`).
- `apps/runner/package.json` and `apps/client/package.json` both point at `file:../../graph-execution-2.0.7.tgz` until 2.0.7 is on npm, then at `2.0.7`. The 2.0.5 tarball is removed.

### Runner (`apps/runner`)

- `src/engine/graph-execution-api.ts`:
  - Before spawning (not on `--resume`), write `<workdir>/repos/<owner>/<repo>.gx-engine.config.json`:
    ```json
    {
      "setup": ["<install commands>"],
      "validate": ["<build>", "<lint>", "<test>"],
      "validateAt": "task"
    }
    ```
    The content is deterministic (fixed key order), and it is never rewritten on `--resume`. `validate` is `build + lint + test` from the repo's `SetupSpec` when `checks` is `full`, and `build + lint` when it's `light`. With no setup spec, `validate` is `[]`. `setup` is `SetupSpec.install`, so the engine's fresh worktrees have their dependencies.
  - Add `--config <path>` to the spawn arguments.
  - On each poll, call `readRunGraph(runDir)`. If the result differs from the last one sent (deep compare after removing `startedAt`/`endedAt` changes of under 1 s), push `{ type: 'engine_graph', graph }`. One extra push when the run finishes.
  - A `readRunGraph` error is logged once per run and skipped. It never fails the run.
- `src/engine/real-engine.ts` forwards it as the runner event `engine_graph` with the repo's `runRepoId`.
- `src/engine/fake-engine.ts` emits a small fixed graph (its tasks, then `@gate` → `@reviewer`, `@tester` → `@fixer` → `@merge`) so the dev flow and e2e tests show it.
- `src/phases/wrap-up.ts`: remove `finalReview()` and its call. Keep `skipsFinalReview` for the PR description.

### Contracts (`packages/contracts`)

- `src/runner.ts`: add the event
  ```ts
  ev('engine_graph', {
    runRepoId: z.string(),
    graph: EngineGraph,
  })
  ```
  with `EngineGraph` defined loosely so new engine fields and statuses pass:
  ```ts
  export const EngineGraph = z.object({
    nodes: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() }).passthrough()).max(2000),
    edges: z.array(z.object({ from: z.string(), to: z.string() }).passthrough()).max(10000),
  });
  ```
- `src/runs.ts`: `RunRepoView` gets `position: z.number()` (the repo's index in the run, the `r<position>:` prefix) and `engineGraph: EngineGraph.nullable()`. `TaskView` gets `engineTaskId: z.string()`, so the client can match the engine graph's task ids (`"3" → "@gate"`) to its task nodes.

### Server (`apps/server`) and database (`packages/db`)

- Migration: `run_repos.engine_graph jsonb null`.
- `src/runner-api/handlers/engine-graph.ts`: checks that `runRepoId` belongs to the run, replaces `engine_graph`, calls `notifyRunChanged`. A body over 512 KB is refused with `400`, with nothing stored.
- The run detail endpoint fills `repos[].position`, `repos[].engineGraph` and `tasks[].engineTaskId` (already stored on the task rows).
- `docs/data_models.md` (§5, `run_repos`) and `docs/erd.md` list the new column.

### Client (`apps/client`)

- `src/components/EngineGraph.tsx`: `toGraphData(tasks, repos, mountedAt)`:
  - task nodes and task edges as today, from `tasks`;
  - for each repo with an `engineGraph`: every node whose id isn't one of that repo's tasks' `engineTaskId`s is added as is, with its id prefixed `r<position>:`. Every edge is added; an endpoint that is a task id maps to that task's node id, any other endpoint gets the same prefix;
  - with more than one repo, prefixed nodes' titles get ` · <short repo name>`;
  - a node whose `status` isn't one of the renderer's `NodeStatus` values is drawn as `pending`, with the engine's status as its `detail`.
- Nodes stay read-only (`interactive: false`), as today.
- `docs/prd/cloud-product.md` §6.5: "the live task graph" becomes "the live graph: the tasks, then the engine's validate, reviewer, fixer and apply steps, with each node's status".

## Acceptance criteria

- [ ] With the fake engine, a run's page shows the tasks, then `validate`, `code reviewer`, `live tester`, `fixer` and `result branch`, connected in that order below the tasks nobody depends on.
- [ ] While the engine's code reviewer runs, its node has the running look and a live timer. When it ends it shows `done`.
- [ ] Changing only the fake engine's graph to add a node `@security` between the reviewers and the fixer makes it appear on the run page, with no change outside the fake engine.
- [ ] A node with an unknown status `thinking` is drawn as pending with the detail text `thinking`.
- [ ] A two-repo run shows two pipelines, titled for example `validate · api` and `validate · web`.
- [ ] `GET /runs/:id` returns `repos[].engineGraph` (`null` before the first event).
- [ ] An `engine_graph` event with a body over 512 KB gets `400`, and nothing changes in the database.
- [ ] For a repo whose setup has `build: ["pnpm build"]`, no lint commands, `test: ["pnpm test"]` and `checks: full`, the runner writes `<workdir>/repos/<owner>/<repo>.gx-engine.config.json` with `"validate": ["pnpm build", "pnpm test"]` and `"validateAt": "task"` outside the clone, and the spawn arguments include `--config <that path>`.
- [ ] With `checks: light`, `validate` has no test commands.
- [ ] Two repos of the same owner get two different config files.
- [ ] A run restored from a checkpoint resumes the engine with `--resume` and the engine accepts the config (no "config file changed" error).
- [ ] No `gx-engine.config.json` or `graph-execution.config.json` appears in the PR's diff.
- [ ] A failing `readRunGraph` doesn't fail the run. The task graph still shows, without the pipeline.
- [ ] `pnpm nx run-many -t lint typecheck test` passes.
