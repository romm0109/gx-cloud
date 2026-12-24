> Superseded by `docs/prd/run-redesign.md`.
# Smarter slice separation (KAN-120)

Builds on `docs/prd/stacked-slices.md`.

## Goals

1. The planner reads the repos (read-only) before planning: which files each task touches, the patterns, the size of each change.
2. Slices are meaningful chunks of several related tasks. Independent parallel tasks share one slice, so the graph runs them in parallel inside one PR.
3. Slice PRs never conflict: merging any of them, in any order the stack allows, leaves the others mergeable.
4. A small PRD is still one slice.
5. The planner can't change the repos.

Non-goals: no separate slicing pass, no hard rejection for slice size or count, no change to the approval step or the stacked-PRs default.

## Decisions

- **Slice target.** The prompt says "several tasks, often around 1,000–1,500 changed lines" (the same wording as `plan-slices.md`). It's a target, not a cap. `sliceProblems` gets no size or count rules.
- **Build-time restack.** It always runs, on the real changed files of the slice branches, whatever `files` the planner declared (empty or wrong included).
- **Several overlaps.** A slice that overlaps several siblings is restacked onto the most recently finished overlapping sibling, so the slices form one chain. A slice never gets a second parent.
- **Merge-order conflicts.** The PRs are still opened. The conflict is logged, shown as a progress message and written as a warning section in the affected PR's description. The run status doesn't change.
- **Squash-merged parents (5.4.4).** The conflicts on #25–#34 are attributed to sibling slices sharing files: 8 of the 10 slices were parentless over the same run-page and client files. Checking with `gh pr view <n> --json mergeable,baseRefName,files` couldn't be run here: `gh` isn't logged in (no `GH_TOKEN`) in this environment, so the attribution isn't confirmed against the PRs. The chosen fix for a squash-merged parent is the existing Stack instruction: retarget the PR to the base, then `git rebase --onto origin/<base> origin/<parent branch> <head>`. Restacking open children automatically after a parent merges is out of scope for this run. The merge-order test (TP-4) models exactly that manual step.
- **`reason` and the files-read summary** go to logs only, not the run page.
- **Reference fix.** The conflict safety net is §5.4 of the PRD, not §7.4.
- **Open question 2 (restack on empty or wrong `files`).** Decided above: the build-time restack always runs on the real changed files, so it never only warns.
- **Merge-order check.** It runs for every slice and every order the stack allows, using squash merges in a scratch clone. It logs conflicts and does not fail the run.
- **Still unverified.** Which of #25–#34 conflicted, and why, has to be checked with `gh pr view <n> --json mergeable,baseRefName,files` once `gh` is authenticated. Until then the cause above is an inference.
- **Real-engine tests.** The gated tests in `real-planner.real.spec.ts` (including the `PLANNER_WAS_HERE.txt` read-only check) need a signed-in CLI and `GX_REAL_AGENT_TESTS=1`. They haven't run in an environment without credentials.
