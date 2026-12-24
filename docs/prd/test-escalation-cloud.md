# Spec: Let the arbiter waive test cases and stop exhausted reviews (graph-execution 2.0.8)

## Problem

graph-execution 2.0.8 (romm0109/graph-execution, `docs/prd/done/test-escalation.md`) no longer ends a review as failed
without a decision. Two new review steps escalate:

- **`@tester`**: the live tester found a test plan case that contradicts the spec, or needs behaviour the spec doesn't
  describe.
- **`@review`**: the fix passes ran out with blocking findings still open.

A resolution of a review escalation can now **waive** findings (`waive: ["plan-T1", …]`). A waived case is reported
with the verdict `waived` and its reason, and no longer blocks the review.

gx Cloud still bundles graph-execution 2.0.7, and the arbiter and the questions can only continue a review step or
leave its findings. So the run that started all this (`01a2426e`: case T1 contradicted T15 of the same spec, and the
slice failed after 3 fix passes) would still fail on gx Cloud. Nobody could answer "accept how it works now".

PR #86 (branch `test-escalation-cloud`) already added:
- the `waived` verdict in the contracts, the runner's verdict reading and the PR's Test plan table;
- the question headlines for `@tester` and `@review`.

This spec is the rest.

## Goals

1. gx Cloud runs graph-execution 2.0.8.
2. The arbiter, and the user through a question, can **accept how it works now** for a review escalation. The
   escalation's findings are then waived in the engine.
3. The user can **stop** a review that ran out of fix passes. The repo then ends not done, as an exhausted review
   does today.
4. The cloud never sends a resolution that 2.0.8 refuses. After a review's second `@review` escalation, only
   "accept" or "stop" are offered.

## Flow

```mermaid
flowchart TD
    E["Engine escalation<br/>(node @tester, @review or @fixer, with findings)"] --> A{"Arbiter<br/>(per autonomy)"}
    A -- "decide: waive_cases" --> W["Resolution: continue + waive = findings"]
    A -- "decide: continue_as_planned" --> C["Resolution: continue + guidance<br/>(one more fix pass)"]
    A -- "ask" --> Q["Question to the user"]
    Q -- "Accept how it works now" --> W
    Q -- "a fix the arbiter wrote<br/>(continue_as_planned…)" --> C
    Q -- "Stop the review (@review only)" --> S["Resolution: abort<br/>repo ends not done"]
    W --> R["Engine: case verdict waived,<br/>review goes on"]
    C --> R2["Engine: one more fix pass"]
    B{"Second @review<br/>of this engine run?"} -. "yes: no fix option" .-> Q
```

## Decisions

| Decision | Why |
| --- | --- |
| A new decision action `waive_cases`, stored like the others (`decisions.action`). | The run page and the decision log must show that a case was accepted rather than fixed. `continue_as_planned` would hide it. |
| "Accept how it works now" waives **all** of the escalation's `findings`. No per-finding picking. | The engine sends the findings the escalation is about; a `@tester` escalation is usually one case. Picking adds UI for a rare need. |
| The arbiter may choose `waive_cases` alone only under the `decide` autonomy. Under `ask` it asks. | Waiving accepts behaviour that a test said is wrong: the same weight as dropping a task. |
| "Stop the review" exists only for `@review`. It sends `action: "abort"`, so the engine run ends `exhausted` and the repo ends not done with the failing case named, as today. | `@tester` and `@fixer` still have fix passes left; stopping there would end work the engine can still do. |
| After the **second** `@review` escalation of one engine run, no fix option is offered, and an arbiter `continue_as_planned` there becomes a question. | 2.0.8 refuses `continue` without `waive` then (`fix_budget_spent`); a refused resolution would leave the run waiting until the question expires. |
| The no-AI question's recommended option: "Fix the findings" for `@tester`, `@fixer` and the first `@review`; "Stop the review" for the second `@review`. An expired question applies it, as today. | An unanswered question must never waive a case silently. Stopping is today's behaviour. |
| The arbiter writes a review step's question for the case in front of it: its options name the real fix or consequence (a fake that breaks setup, a test plan case to change, …), and each option's id names the step action it is (`continue_as_planned`, `waive_cases`, `stop_review`, optionally `:<name>` for several of one kind). Its question is shown as written; the runner only checks the ids against the step, and the recommended option is never an accept. | The user decides between real ways forward instead of writing the fix direction themselves, and the engine still gets only answers it accepts. |
| Multi-repo runs need nothing extra: each repo is its own engine run with escalation on. The joint phase (`runJointTests`) is unchanged. | Out of scope; see Non-goals. |

## Non-goals

- No change to the joint phase (`runJointTests`, `RealJointTester`, `RealJointFixer`). Its cases still fail without an
  escalation.
- No per-finding waive picking in the question or on the run page.
- No change to how `@fixer` escalations work beyond offering "Accept how it works now" when the engine gives findings.
- No new run page UI.

## User stories

- As a user whose spec contradicts itself, I get one question ("The tester found a test case that conflicts with the
  spec: …"), I pick "Accept how it works now", and the slice passes with the case shown as `Waived — <reason>` in the PR.
- As a user under `decide`, the arbiter accepts or fixes on its own, and I see its decision as `waive_cases` with its
  reasoning.
- As a user whose review ran out of fix passes twice, I'm only offered "Accept how it works now" or "Stop the review",
  and either one ends the wait.

## Requirements

### 1. Bundle graph-execution 2.0.8

- Replace `graph-execution-2.0.7.tgz` at the repo root with `graph-execution-2.0.8.tgz` (`npm pack graph-execution@2.0.8`).
- Point `apps/runner/package.json`, `apps/server/package.json` and `apps/client/package.json` at
  `file:../../graph-execution-2.0.8.tgz`, and update `pnpm-lock.yaml` with `pnpm install`.
- Update the version named in comments that say 2.0.7 (`apps/runner/src/engine/real-engine.ts`, test-plan results).
- Anything else 2.0.8 changed that breaks the build or the specs is fixed in this step.

### 2. Engine adapter (`apps/runner/src/engine/graph-execution-api.ts`)

- `GeEvent` `escalation`: `source` becomes `'agent' | 'validation' | 'tester' | 'review'`; add `findings?: string[]`
  and `cases?: string[]`. `readEscalations` passes them through from `escalations/E<n>.json`.
- `GeResolution` `continue`: add `waive?: string[]`. `toEngineResolution` sends `waive` when it is non-empty.
- A resolution the engine refuses with `fix_budget_spent`, `invalid_waive` or `unknown_finding` is logged with the
  engine's message (already the case for any refusal) and does not crash the run.

### 3. Runner engine types and real engine (`apps/runner/src/engine/types.ts`, `real-engine.ts`, `fake-engine.ts`)

- `EngineEvent` `escalation`: add `source` (as above), `findings: string[]` (empty when absent) and `cases: string[]`.
- `category`: `tester` → `spec`, `review` → `code`, as before for the others.
- `Resolution`: `continue` gets `waive?: string[]`; add `{ kind: 'stop' }`. `toEngine` maps `stop` to
  `{ type: 'abort' }` and `continue.waive` to `GeResolution.waive`.
- The real engine counts the `@review` escalations of each engine run (`RepoRun`) and puts the count on the event as
  `reviewEscalation: 1 | 2` (absent for other nodes).
- The fake engine can emit `@tester` and `@review` escalations from the scenario (`apps/runner/src/agents/scenario.ts`),
  with findings, and records the resolutions it gets, so the specs below can drive it.

### 4. Escalation handler (`apps/runner/src/phases/escalations.ts`)

- `EscalationInput` carries `findings`, `cases` and `reviewEscalation`, so the arbiter sees them.
- New no-AI option ids: `waive: 'waive_cases'` ("Accept how it works now": "The case stays as it works now; it is
  reported as waived, not passed.") and `stop: 'stop_review'` ("Stop the review": "The review ends; the repo's PR stays
  a draft with the failing case named.").
- Options per step, for the no-AI question and checked on arbiter questions (by the action their id names,
  `apps/runner/src/agents/review-options.ts`; an arbiter question that doesn't fit is an invalid reply):
  - `@tester`, `@fixer` with findings, first `@review`: "Fix the findings" (`continue_as_planned`, recommended),
    "Accept how it works now" (`waive_cases`); plus "Stop the review" (`stop_review`) for `@review`.
  - second `@review`: "Accept how it works now", "Stop the review" (recommended).
  - `@fixer` without findings: unchanged ("Fix the findings", "Leave them as they are").
- `resolutionOf`: a `waive_cases` decision → `{ kind: 'continue', guidance, waive: input.findings }`, with guidance
  the decision's guidance or "Accepted as it works now." A `stop_review` answer → `{ kind: 'stop' }`.
- A `continue_as_planned` decision from the arbiter on a second `@review` becomes the question instead (as an
  overstepping decision does today, `fallbackQuestion`).
- A `waive_cases` decision under `ask` becomes a question, with the arbiter's proposal as option `b`, as today for
  other decisions the autonomy doesn't allow.
- The answer to the arbiter's own review step question: the chosen option's action applies. Accept and stop need
  no arbiter; for a fix option (or an answer in the user's own words) the arbiter writes the fixer's guidance, and
  without the arbiter the option's detail and the user's words are the guidance. The options are kept with the
  pending escalation, so this holds after a resume.
- The engine's questions are not pasted into the question's reason: they go to the arbiter (`engineQuestions`), and
  the engine's report is `note` evidence ("What the agent reported"), not a quote from the spec.

### 5. Decision action `waive_cases`

- Add `waive_cases` to `DECISION_ACTIONS` in `packages/db/src/schema/enums.ts` and `packages/contracts/src/runner.ts`,
  then `pnpm --filter @graph-execution-cloud/db db:generate` for the check constraint migration.
- The server stores and returns it like the others (`apps/server/src/modules/decisions/service.ts`). The client shows
  decisions by their summary, so it needs no change unless the build shows a place that lists actions.

### 6. Arbiter (`apps/runner/src/agents/real-arbiter.ts`, `prompts/arbiter.md`, `prompts/arbiter-answer.md`, `fake-arbiter.ts`)

- Both prompts get a short section on review steps: what `@tester`, `@review` and `@fixer` mean, that `findings` and
  `cases` name what the escalation is about, and that `waive_cases` accepts how it works now. Use it when the case
  or the finding contradicts the spec or asks for behaviour the spec doesn't describe; never for an ordinary bug.
  On a second `@review`, only `waive_cases` or a question.
- `real-arbiter.ts`: accept `waive_cases` in the reply schema for review steps only; a `waive_cases` reply for a task
  escalation is invalid (it counts as an arbiter failure, as an invalid reply does today).
- The fake arbiter can be scripted to answer `waive_cases`.

## Acceptance criteria

- [ ] The runner, server and client build against graph-execution 2.0.8; `pnpm typecheck` and `pnpm test` pass.
- [ ] An engine `@tester` escalation with `findings: ["plan-T1"]` opens a question headed "The tester found a test case
  that conflicts with the spec" with "Fix the findings" (recommended) and "Accept how it works now" when the arbiter
  can't write the question, and with the arbiter's own options for the case when it can.
- [ ] Answering "Accept how it works now" sends the engine `{"action": "continue", "waive": ["plan-T1"], …}` and records
  a `decision_made` with `action: "waive_cases"`.
- [ ] Under `decide`, an arbiter `waive_cases` decision on a `@tester` escalation is applied without a question; under
  `ask` it becomes a question with the proposal as an option.
- [ ] A first `@review` escalation offers all three options; "Stop the review" sends `{"action": "abort"}`.
- [ ] A second `@review` escalation of the same engine run offers only "Accept how it works now" and "Stop the review"
  (recommended), and an arbiter `continue_as_planned` there becomes a question.
- [ ] An expired question never waives: it applies its recommended fix, or "Stop the review" on a second `@review`.
- [ ] A `waive_cases` arbiter reply on a task escalation counts as an invalid reply.
- [ ] The `waive_cases` migration applies, and a decision with that action is stored and listed.
- [ ] A waived case reaches the PR as `Waived — <reason>`, and the repo is done (covered with the fake engine).

## Test plan

Unit and integration specs only (AGENTS.md: no end-to-end tests, fake timers for expiry).

- `apps/runner/src/engine/graph-execution-api.spec.ts`: `readEscalations` passes `source`, `findings` and `cases`;
  `toEngineResolution` sends `waive`, and `abort` for `stop`.
- `apps/runner/src/engine/real-engine.spec.ts`: `reviewEscalation` counts 1 then 2 per engine run; `stop` maps to abort.
- `apps/runner/src/phases/escalations.spec.ts`: the options per step; "Accept" → continue with waive; "Stop" → stop;
  second `@review` without a fix option; `continue_as_planned` there becomes a question; expiry defaults;
  autonomy rules for `waive_cases`.
- `apps/runner/src/agents/real-agents.spec.ts` (where the real arbiter is tested): `waive_cases` accepted for review
  steps, invalid for tasks.
- `apps/server/src/runner-api/handlers/escalations.spec.ts`: a `decision_made` with `waive_cases` is stored and returned.
- A fake-engine run spec: a `@tester` escalation answered with "Accept how it works now" ends with the case `waived`,
  the repo done, and the PR's Test plan row `Waived — <reason>`.
