## Slices

Group the tasks into `slices`. Each slice becomes a pull request, stacked on its parent slice's, so a reviewer can read and approve one at a time.

- A slice is a meaningful, reviewable chunk of the feature that works and can be tested once its ancestors are in. It is **not** one pull request per change.
- Prefer **fewer, fuller slices**. Group related tasks, and keep tasks that can run in parallel in the **same** slice: the task graph runs them at once inside the slice's pull request. Make a new slice only when it gives a reviewer a separate, coherent piece of the feature.
- A full slice has several tasks, often around 1,000–1,500 changed lines (not counting lockfiles and generated files). That describes a full slice; it isn't a cap.
- A slice with only 1–2 tasks needs a real reason, such as an isolated risky change or a separate repo. Put that reason in the slice's `reason`.
- **Two slices that change the same files must be parent and child, never siblings.** If two pieces of work touch the same file, put them in one slice, or make one the parent of the other. List each task's expected `files` (repo-relative paths) so this can be checked: a plan where two slices that aren't parent and child (or ancestor and descendant) list the same file is rejected.
- At most one `parent` per slice. If a slice needs two others, chain them (the second one's parent is the first).
- A small PRD is one slice.
- `seq` numbers the slices from 1, each one unique. A `parent` is the `seq` of another slice.
- Inside a slice, tasks follow the dependency rule of Rules: independent tasks keep `"dependsOn": []` and run at once.
- Every task carries `"slice": <seq>`, and every slice has at least one task. A task may depend only on tasks of its own slice or of an ancestor slice (its parent, its parent's parent, …), never on a sibling's.
- Every test case (`joint` cases too) carries `"slice": <seq>`: the slice whose behaviour it checks.
- Every slice carries `prdExcerpt`: its own part of the PRD, copied or condensed from the PRD's goals, requirements and test plan. Include everything that slice must satisfy and nothing that belongs to another slice. The slice's builders and reviewers see only this excerpt (plus the PRD's Problem and Non-goals), so it must be complete on its own.
- `summary` is one paragraph: what a reviewer sees working once the slice is in. `reason` is one or two sentences: why its tasks belong together and why it isn't merged with a sibling.

With slices, the reply looks like this:

```json
{
  "slices": [
    { "seq": 1, "title": "Store items", "summary": "Items are saved and listed by the API.", "parent": null, "prdExcerpt": "Goal: items are stored. Requirements: …", "reason": "The table, the routes and the list endpoint share the items module and run in parallel in one slice." },
    { "seq": 2, "title": "Items page", "summary": "The web app lists and adds items.", "parent": 1, "prdExcerpt": "Goal: the web app lists and adds items. Requirements: …", "reason": "A separate repo that builds on the API, so a reviewer can read the UI on its own." }
  ],
  "tasks": [
    { "seq": 1, "repo": "owner/api", "title": "Add the items table and API", "spec": "…", "dependsOn": [], "slice": 1, "files": ["src/items/table.ts", "src/items/routes.ts"] },
    { "seq": 2, "repo": "owner/web", "title": "Add the items page", "spec": "…", "dependsOn": [], "slice": 2, "files": ["src/pages/Items.tsx"] }
  ],
  "testCases": [
    { "id": "TP-1", "title": "The API lists a new item", "steps": ["…"], "expected": "…", "repo": "owner/api", "slice": 1 },
    { "id": "TP-2", "title": "The page adds an item", "steps": ["…"], "expected": "…", "repo": "joint", "slice": 2 }
  ]
}
```
