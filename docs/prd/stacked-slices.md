> Superseded by `docs/prd/run-redesign.md`.
# PRD: Stacked slice PRs

| | |
| --- | --- |
| Status | Draft for review |
| Date | 2026-11-22 |
| Builds on | [`cloud-product.md`](cloud-product.md) §7.7 Planning, §7.10 Results and PRs; [`pr-before-demo.md`](pr-before-demo.md); [`plans-and-prd-gate.md`](plans-and-prd-gate.md) §7.4 |

> **Changed by [`run-retry.md`](run-retry.md) §7.8:** slices are published as they pass, not at the end, and failed or skipped slices get no PR, not even a draft. §7.6–§7.7 below describe the earlier behaviour.

## 1. Problem

A run opens **one PR per repo** with everything the PRD asked for, as one squashed commit (`publish_prs`, `apps/server/src/modules/prs/jobs.ts`). For a real feature that's often 100+ changed files. The user can't review that, so they can't approve it with confidence, and the product's promise ("a PR you can merge") breaks down exactly on the features where it matters most.

Splitting a feature into *independent* runs doesn't fix it: slices of one feature usually depend on each other (schema → API → UI), and forcing them apart makes each carry its own copy of the foundation. What reviewers need is a **stack**: small PRs, each building on the one below it, each reviewable and testable on its own.

## 2. Goals

1. The planner cuts the PRD into **slices**: small, user-visible, testable pieces, each becoming its own PR (one per repo it touches).
2. Slices form a **forest**: a slice with no parent runs in parallel with the others and its PR targets the base branch; a slice with a parent is **stacked**: its branch starts from the parent's branch and its PR targets the parent's branch, so its diff shows only its own change.
3. Each slice targets about **400 changed lines** (lockfiles and generated files not counted) and about **5 tasks**. This is planner guidance only: nothing measures or flags it after the run.
4. A run stays **one run**: one charge, one compute limit, one run page. The plan's *agents at once* (Free: 3) is shared across every slice and repo running at the same moment.
5. Each slice is **proven on its own**: it runs its own test cases plus its ancestors', and gets its own demo on its PR.
6. Each slice PR says how to merge the stack: bottom-up, and what to do with a child after its parent was merged. gx doesn't watch the PRs after the run.
7. Slicing is an **account setting**, on by default. Off means one PR per repo, exactly as today.
8. Remove the stale per-run task-limit text from the docs (the limit itself was removed in `plans-and-prd-gate.md`).

## 3. Workflow

```mermaid
flowchart TD
  P["Planner: slices + tasks + test cases"] --> V{"Slices valid?"}
  V -- "no" --> P
  V -- "yes" --> S["Run page shows the slice forest"]
  S --> R["Ready slices start:<br/>no parent, or parent passed"]
  R --> B["Engine run per slice per repo<br/>on the slice branch"]
  B --> T{"Slice tasks merged<br/>and tests pass?"}
  T -- "yes" --> C["Children become ready"]
  C --> R
  T -- "no" --> F["Slice failed:<br/>descendants skipped"]
  T -- "yes" --> D["Slice demo"]
  F --> W["Wrap-up"]
  D --> W
  C -.-> W
  W --> PR["publish_prs: one squashed commit<br/>per slice per repo, stacked"]
  PR --> U["User merges bottom-up,<br/>following each PR's Stack section"]
```

## 4. Decisions

| Decision | Why |
| --- | --- |
| One run, many slices, many PRs (not one run per slice). | Keeps billing, the daily limit, the active-run limit (Free: 1) and the run page as one unit. Separate runs would serialize on Free anyway. |
| Slices form a forest: each slice has **at most one parent**. | A PR has exactly one base branch. A slice that needs two parents can't be a stacked PR; the planner must order them into a chain instead. |
| *Agents at once* is shared across all live engine runs (slice × repo), like `real-engine.ts` already shares it across repos. | 3 slices × 3 agents = 9 would triple compute and Claude usage and stop matching the plan card. |
| A child slice starts only after its parent's tasks are merged **and** its test cases pass. The parent's demo may overlap the child's work. | The child builds on a proven base; a test fix on the parent never has to be rebased under a running child. |
| The whole forest builds in one go; the run never waits for PR review. | A run that pauses for review per slice would take days and burn the answer window. |
| A failed slice (stuck or dropped tasks, a failing `must` case) skips its descendants; independent slices finish. | No code built on a broken base. The run ends `partial`, and a continuation picks up the failed slice and its descendants. |
| A slice may span repos: one PR per repo it touches, linked; stacking is per repo. | Slices are vertical (endpoint + the UI that uses it). In a repo a slice doesn't touch, it has no branch and no PR. |
| Within a repo, a slice's branch starts from the nearest ancestor slice that touches that repo, or from the base. | A slice like "UI only" whose parent only changed the API stacks on nothing in the web repo. |
| Size budget (~400 lines, ~5 tasks) is planner guidance only; no post-run check. | Start simple and tune the prompt from real runs before building enforcement. |
| Branch names `gx/<run-id>-s<seq>` when slicing (not `gx/<run-id>/s<seq>`). | Git can't have both `gx/<run-id>` and `gx/<run-id>/…`; the `-s` form also keeps a sliced and unsliced continuation apart. |
| gx doesn't watch PRs after the run: no polling, no webhooks, no automatic retarget or rebase. | We connect GitHub with an OAuth token, so there are no webhooks, and keeping PRs up to date (including resolving conflicts) is a separate feature. GitHub retargets a child PR to the base by itself when its parent's branch is deleted; the Stack section tells the user the rest. |
| Conflicts at wrap-up (a child merging its parent's final branch) work like today's base merge: the conflict resolver tries, and if it can't, the PR opens on the older commit and says so. No question to the user. | Same behaviour and code path as `updateBase`; the real conflict resolver is a separate PRD. |
| Slicing is an account setting (`users.slice_prs`, default `true`), snapshotted on the run like `prd_check`. | One switch for all repos, as the user asked. The snapshot keeps a run's behaviour fixed if the setting changes mid-run. |
| The planner may produce a single slice. | A small PRD shouldn't be split for its own sake; one slice is the same as today's single PR, on the slice branch name. |

## 5. Non-goals

- Enforcing or reporting the size budget after the run.
- Waiting for the user's approval of a slice PR before building its children.
- Acting on PR review comments. A **done** run can't be continued today (`CONTINUABLE_STATUSES` in `apps/server/src/modules/runs/continue.ts`); review-feedback runs are a separate PRD.
- A per-repo or per-run slicing switch.
- Watching PRs after the run: no polling, no webhooks, no GitHub App, no automatic retarget or rebase when a parent PR is merged.
- Resolving conflicts after the run, or asking the user about conflicts. The conflict resolver stays as it is today (`apps/runner/src/agents/index.ts` still uses the fake one); a real resolver is a separate PRD.
- Integrating with Graphite, ghstack or other stacking tools.
- Merging PRs for the user, or auto-merging a stack.
- Re-slicing a continuation: a continuation keeps its source run's slices.

## 6. User stories

- As a reviewer, I get a stack of small PRs, each with only its own change, so I can review and approve one at a time.
- As a reviewer, each slice PR has its own test results and demo, so I know it works before I read the code.
- As a user, independent parts of my feature build in parallel, so slicing doesn't make my run much slower.
- As a user on Free, my run still uses 3 agents at once, however many slices there are.
- As a user, each PR tells me which PR to merge first and what to do with it once its parent is merged.
- As a user, when one slice fails, I still get Ready PRs for the slices that didn't depend on it, and a draft for the failed one.
- As a user, I can turn slicing off in Settings and get one PR per repo again.
- As a user, I see the planned slices on the run page as soon as planning ends.

## 7. Requirements

### 7.1 Setting

- `packages/db/src/schema/accounts.ts`: `users.slicePrs` (`slice_prs boolean not null default true`).
- `packages/db/src/schema/runs.ts`: `runs.slicePrs` (`slice_prs boolean not null default false`), the user's setting when the run started. Runs created before this change keep `false` and behave as today.
- `packages/contracts/src/settings.ts`: `SettingsDto.slicePrs: boolean`; `UpdateSettingsBody.slicePrs?: boolean`.
- `apps/server/src/modules/settings/`: read and write it; the run start copies it onto the run.
- `apps/client/src/pages/settings/`: a switch **"Split features into stacked PRs"** with the help text *"The planner splits each feature into small PRs that build on each other, so each one is easy to review. Turn this off to get one PR per repo."*
- `RunnerConfig` gains `slicePrs: boolean`. A continuation copies `slicePrs` from its source run, not from the current setting.

### 7.2 Data model

- New table `slices` (`packages/db/src/schema/runs.ts`):
  - `id`, `run_id` (cascade), `seq smallint` (unique per run, from 1), `title text`, `summary text` (one paragraph: what a reviewer sees working), `parent_slice_id` (nullable, same run), `state text` in `pending | running | testing | passed | failed | skipped`, `created_at`, `updated_at`.
- New table `slice_repos`: one row per slice per repo it touches.
  - `id`, `slice_id` (cascade), `run_repo_id` (cascade), `head_branch text`, `base_ref text` (the parent slice's branch in that repo, or the run repo's base branch), `pr_number`, `pr_url`, `pr_state`, `pushed_sha`, `engine_graph jsonb`, `not_done_reason text`.
  - Unique `(slice_id, run_repo_id)`.
- `tasks.slice_id` (nullable; null on unsliced runs).
- A test case carries its `slice` seq (in the run's stored test plan and `TestPlanResult`).
- `runs.demo` stays for unsliced runs. Sliced runs store the demo per slice: `slices.demo jsonb` (contracts `DemoView`) and `slices.demo_gif_token`.
- Without slicing, nothing new is written: `slices` and `slice_repos` stay empty, and `run_repos` keeps the branch and PR columns as today.
- Update `docs/data_models.md` and `docs/erd.md`.

### 7.3 Planner (`apps/runner/src/agents/real-planner.ts`, `prompts/plan.md`)

- When `config.slicePrs` is on, `PlannerReply` gains:
  ```json
  "slices": [
    { "seq": 1, "title": "Store items", "summary": "Items are saved and listed by the API.", "parent": null },
    { "seq": 2, "title": "Items page", "summary": "The web app lists and adds items.", "parent": 1 }
  ]
  ```
  and every task and every test case gets `"slice": <seq>`.
- The prompt adds a **Slices** section:
  - Each slice is a small, user-visible piece of the feature that works and can be tested on its own once its ancestors are in.
  - Aim for about 400 changed lines (not counting lockfiles and generated files) and at most about 5 tasks per slice. Prefer more, smaller slices over fewer, larger ones.
  - Prefer **wide over deep**: give a slice a parent only when it really builds on that parent's code; slices that don't must have no parent, so they build in parallel.
  - At most one `parent` per slice. If a slice needs two others, chain them.
  - A small PRD may be one slice.
  - Every test case belongs to the slice whose behaviour it checks; a `joint` case belongs to a slice too.
- `planProblems` adds these checks (the planner gets the message back and retries, as today):
  - `slices` is missing or empty → `The plan has no slices.`
  - duplicate slice `seq` → `Two slices have seq <n>.`
  - unknown `parent` → `Slice <n> has unknown parent <p>.`; cycle → `The slices' parents have a cycle.`
  - a task or case without `slice`, or with an unknown one → `Task <n> names unknown slice <s>.` / `testCases.<i>.slice: unknown slice <s>.`
  - a slice with no tasks → `Slice <n> has no tasks.`
  - a task depends on a task of another slice that isn't the same slice or an ancestor → `Task <n> (slice <a>) depends on task <d> (slice <b>), which isn't in slice <a> or below it.`
  - the existing rules (same repo for dependencies, no cycles) still hold.
- Without slicing, the reply and checks are exactly as today; `slices` is ignored if present.
- `fake-planner.ts` and `scenario.ts`: a scenario can describe slices (`scenario.slices`), so e2e tests can plan a stack without Claude.

### 7.4 Contracts and events (`packages/contracts/src/runner.ts`)

- `PlannedTask.sliceSeq?: number`.
- `tasks_planned` gains `slices?: PlannedSlice[]` with `PlannedSlice = { seq, title, summary, parentSeq: number | null, repos: string[] }` (`repos` = run repo ids the slice's tasks are in).
- New event `slice_state` `{ sliceSeq, state, reason?: string }`, sent when a slice changes state.
- `engine_graph` gains an optional `sliceSeq`; the server stores the graph on the `slice_repos` row.
- `finished` per repo becomes per slice repo when slicing: `{ sliceSeq, runRepoId, bundleKey, baseConflictUnresolved, setupFileAdded }`.
- The server's `tasks_planned` handler (`apps/server/src/runner-api/handlers/tasks-planned.ts`) saves `slices` and `slice_repos` in the same transaction as the tasks, with `head_branch = gx/<run-id>-s<seq>` and `base_ref` per the Decisions table. An invalid slice list fails the run like an invalid task list (`INVALID_PLAN_DETAIL`).

### 7.5 Runner: building slices (`apps/runner/src/phases/run.ts`, `engine/real-engine.ts`)

- The runner keeps a slice scheduler:
  - A slice is **ready** when it has no parent, or its parent is `passed`.
  - A ready slice starts one engine run per repo it touches, in a worktree on `head_branch`, created from `base_ref`'s current head in the sandbox (the parent slice's final branch, or the base SHA).
  - Its task folder holds only that slice's tasks, and its `test-plan.json` holds its own cases plus every ancestor's cases for that repo; joint cases go to the joint test phase the same way.
  - When all its engine runs are done: every task merged and no failing `must` case → `passed`; otherwise → `failed`, and every descendant → `skipped` (`reason`: `Slice <n> didn't finish.`).
- **Agents at once** is shared across all engine runs live at the same moment (`share()` in `real-engine.ts` generalizes from repos to slice repos), at least 1 each. When a slice finishes, its share goes to the next ready slice; live engine runs keep the concurrency they started with.
- If more slice repos are ready than there are agents, they start in slice `seq` order; the rest wait.
- Escalations, questions, the arbiter, recovery and checkpoints work per engine run as today; the checkpoint records each slice's state and branch heads, and a recovery resumes slices that were running and doesn't restart `passed` ones.
- The slice's demo runs once the slice is `passed`, using that slice's branch, in parallel with its children. Demo budgets are per slice (same budget as today's run demo).

### 7.6 Wrap-up (`apps/runner/src/phases/wrap-up.ts`)

- For each repo, in slice order from the roots down:
  - A root slice merges the latest `origin/<base>` into its branch, as today (`mergeLatestBase`).
  - A child slice merges its parent's final branch into its own branch, if the parent changed after the child started. A conflict goes to the existing conflict resolver; if it can't resolve it in time, the child's PR opens against the parent's older commit and says so.
- One bundle per repo, with every slice branch of that repo.
- Skipped slices have no branch content and get no PR.

### 7.7 PRs (`apps/server/src/modules/prs/`)

- `publish_prs`, when slicing:
  - For each repo, in slice order from the roots down, builds one squashed, filtered commit per slice (the existing `filterTree` rules) whose parent is the published commit of the slice's `base_ref` (the parent slice's published commit, or the base SHA), and pushes it to `head_branch`.
  - Opens or updates the slice's PR with `base = base_ref`. Ready when the slice `passed`, draft when it `failed`.
  - Links a slice's PRs across repos to each other, as runs do today.
- PR description (`description.ts`), when slicing:
  - Title: `<run title> (<seq>/<count>): <slice title>`.
  - A **Stack** section at the top: the run's slices as a tree with each PR's link and state. On a PR with a parent it adds:
    > Merge this after #<parent>. Once #<parent> is merged, change this PR's base to `<base>` (GitHub does this for you if #<parent>'s branch is deleted on merge). If #<parent> was squash-merged, rebase this branch onto `<base>` first: `git rebase --onto origin/<base> origin/<parent branch> <this branch>`.
  - The slice's summary, its own tasks, its own test results (and the ancestors' cases it re-ran, marked as such), its own demo.
  - Decisions and unanswered questions that belong to the slice's tasks.
- `publish_demo` updates the PR of the slice whose demo finished.
- A run is `done` when every slice `passed`, otherwise `partial`.

### 7.8 Run page (`apps/client/src/pages/run/`)

- When the run has slices, a **Slices** section replaces the flat task list:
  - Shown as soon as `tasks_planned` arrives.
  - Each slice: `<seq>. <title>`, its state, its summary, its tasks, and per repo its PR link and state once open. Children are indented under their parent.
  - The engine graph view shows one graph per slice repo.
  - A skipped slice says *"Skipped: slice <n> didn't finish."*
- Each slice shows its own demo once recorded.
- The MCP `get_run` view and REST run view gain `slices: [{ seq, title, summary, parentSeq, state, prs: [{ repo, url, state }] }]`, null when unsliced.

### 7.9 Continuation

- Continuing a sliced run keeps its slices and branches. `passed` slices aren't rebuilt; `failed` and `skipped` slices build again (failed slices from their branch's merged work), and the same PRs are updated.

### 7.10 Docs

- `docs/prd/cloud-product.md`:
  - §6.4 item about "too big for the plan's task limit" (line 127): drop the task-limit part, keep "too vague".
  - §7.7 (line 239): remove *"The PRD is broken into at most the plan's task limit (Free: 20)."* and add: *"When the account setting is on, the planner splits the PRD into stacked slices, each with its own PR (see `stacked-slices.md`)."*
  - §7.10: add that sliced runs open one PR per slice per repo, stacked.
  - §7.16 table (line 353): remove the *Tasks per run* row.
- `docs/design/claude-design-brief.md` (line 217): remove *"20 tasks per run"*.
- `docs/architecture.md`: add the slice scheduler to the run flow.

## 8. Acceptance criteria

### Setting
- [ ] `GET /settings` returns `slicePrs: true` for a new account; `PATCH /settings { "slicePrs": false }` returns 200 and the next `GET` returns `false`.
- [ ] The Settings page shows the switch **"Split features into stacked PRs"**, on by default.
- [ ] A run started with the setting off has `runs.slice_prs = false`, no rows in `slices`, and opens exactly one PR per repo on `gx/<run-id>`, as before this change.
- [ ] Turning the setting off while a sliced run is running doesn't change that run.

### Planning
- [ ] With slicing on, a planner reply without `slices` is sent back with `The plan has no slices.`, and a valid retry is accepted.
- [ ] A reply with a slice whose parent is unknown, a parent cycle, a slice with no tasks, or a task depending on a task in a sibling slice is sent back with the matching message from 7.3.
- [ ] Right after `tasks_planned`, the run page shows the Slices section with each slice's title, summary and tasks, children indented under parents.

### Building
- [ ] Fake engine, Free plan (3 agents), slices 1 and 2 with no parent and slice 3 with parent 1: slices 1 and 2 run at the same time, never more than 3 agents in total, and slice 3 doesn't start until slice 1 is `passed`.
- [ ] Slice 3's engine run starts on a branch whose history contains slice 1's merged tasks.
- [ ] Slice 3's `test-plan.json` contains slice 3's and slice 1's cases, and not slice 2's.
- [ ] When slice 1 has a failing `must` case: slice 1 is `failed`, slice 3 is `skipped` with *"Skipped: slice 1 didn't finish."*, slice 2 still finishes, and the run ends `partial`.
- [ ] A recovery during slice 3 doesn't rerun slice 1 or slice 2.

### PRs
- [ ] For the forest above, done: three PRs per touched repo. Slices 1 and 2 target the base branch; slice 3 targets `gx/<run-id>-s1`. Slice 3's PR diff contains only slice 3's files.
- [ ] Each PR's title is `<run title> (<seq>/3): <slice title>` and its description starts with a Stack section linking all three PRs, with the *"Merge this after #<n>"* instructions on slice 3, naming `gx/<run-id>-s1` in its rebase command.
- [ ] Each slice PR shows only its own tasks and its own demo; slice 3's test results mark slice 1's re-run cases.
- [ ] A slice that touches only the web repo, whose parent touches only the API repo, targets the web repo's base branch.
- [ ] In the partial case above, slice 1's PR is a draft, slice 2's is Ready, and slice 3 has no PR.

### Docs
- [ ] `grep -rn "task limit\|Tasks per run\|20 tasks per run" docs/` finds nothing outside `docs/prd/plans-and-prd-gate.md` and this file.
