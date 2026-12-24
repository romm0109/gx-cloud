# Dashboard design

The approved design for the graph-execution Cloud dashboard (`apps/client`). It was built from [`../claude-design-brief.md`](../claude-design-brief.md), which follows the PRD (`docs/prd/cloud.md`).

- **Live canvas:** https://claude.ai/artifact/KpgrXwsGdXiRGt7FnWUCht (private to the owner; open it for the interactive version).
- **Source files:** `screens/*.dc.html`, one file per screen, plus `canvas.json` (the canvas layout).

## How to read the screen files

Each `.dc.html` file is plain HTML with inline styles, written for the Design canvas runtime. They don't render on their own (they load the canvas's `support.js`), so read them as a spec:

- Markup inside `<x-dc>` is the screen. Styles are inline and use the CSS variables below.
- `{{name}}` is a value from `renderVals()` in the `<script type="text/x-dc">` block at the bottom. That block holds the sample data and the small amount of state (selected task, open tab, chosen option).
- `<sc-for list="{{items}}" as="x">` repeats its children; `<sc-if value="{{flag}}">` shows them conditionally.
- `<dc-import name="X">` embeds `X.dc.html` (used only by the walkthrough).
- `data-props` on the script tag lists the canvas tweaks: `theme` (`light` / `dark`) on every screen, and `only` on screens that hold several states.

Build the real components in React; don't port the runtime.

## Screens

| File | Brief section | What it shows |
| --- | --- | --- |
| `Auth.dc.html` | 6.1 | Sign up (with "already registered" error), log in, check your email, reset request, reset sent, set new password |
| `Onboarding.dc.html` | 6.2 | 4-step checklist: GitHub, API key (shown once), connect agent (Claude Code / Codex tabs), Claude access; end state |
| `Runs.dc.html` | 6.3 | Runs list with All / Active / Needs input / Finished filters, "Needs your input" marker, empty state |
| `Main.dc.html` | 6.4 | Run page: questions banner, header, compute meter, phase strip, live task graph, task panel (Summary / Transcript / Diff stats), decisions, pull requests |
| `RunStates.dc.html` | 6.4 | Special states: waiting for sign-in, waiting for approval, paused, partly done (expired question), partly done (compute limit), failed + refunded, done, recovering |
| `RunMobile.dc.html` | 6.4 | Run summary at 390 px |
| `Question.dc.html` | 6.5 | Question form at 390 px: context, evidence block, option cards, countdown, submit, sent state |
| `QuestionStates.dc.html` | 6.5 | Answer sent, follow-up question, answered (read-only), expired (read-only) |
| `Notifications.dc.html` | 6.6 | Bell dropdown and full page, all 9 kinds |
| `NotificationsMobile.dc.html` | 6.6 | Notifications at 390 px |
| `Usage.dc.html` | 6.7 | Runs left today, active run, plan limits, charges and refunds |
| `Settings.dc.html` | 6.8 | API keys + create-key modal, connect agent, GitHub repos, Claude access, models, notifications grid, account + delete |
| `RepoSettings.dc.html` | 6.8 | Repo detail: base branch, env vars (write-only), extra allowed hosts, setup recipe |
| `Emails.dc.html` | 6.9 | Input needed, PR ready |
| `Components.dc.html` | 7 | Every reusable component in light and dark |
| `Journey.dc.html` | — | Internal review walkthrough of the whole flow. **Not a product screen.** |

## Walkthrough order (the user journey)

1. Create an account → 2. Verify email → 3. Onboarding
4. Ask the coding agent to build the PRD (runs never start on the dashboard)
5. Sign in for this run (subscription mode; code goes back through the agent) → 6. Approve the plan
7. Watch the graph; task #4 escalates → 8. "Input needed" email → 9. Answer on the phone → 10. Run continues
11. Run done → 12. "PR ready" email
13. If the question expires → 14. Partly done, Continue run → 15. Failed and refunded → 16. Usage

## Tokens

Fonts: **Inter** for UI, **JetBrains Mono** for code-like text (repos, branches, paths, commands, task ids, durations, counts; use `tabular-nums`). These match the graph-execution library.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg` | `#F6F6F7` | `#15171c` | Page |
| `--surface` | `#FFFFFF` | `#1d2027` | Cards, panels, inputs |
| `--key-light` / `--fill-light` | white / `rgba(255,214,170,.28)` | `rgba(150,178,232,.21)` / `rgba(255,176,112,.085)` | The lighting behind a page |
| `--vignette` | `rgba(60,70,100,.09)` | `rgba(0,0,0,.42)` | Darker edges of the same |
| `--surface2` | `#EEEEF0` | `#2a2e37` | Hover, chips, tracks |
| `--border` | `#E4E4E7` | `rgba(255,255,255,.09)` | Hairlines |
| `--border2` | `#D0D0D6` | `rgba(255,255,255,.16)` | Inputs, strong dividers |
| `--fg` | `#15171C` | `#f3f3f5` | Primary text |
| `--fg2` | `#454B57` | `#bcc0c9` | Secondary text |
| `--fg3` | `#5F6673` | `#a1a6b1` | Captions (≥ 4.5:1) |
| `--accent` / `--accent-fg` | `#3049C9` / `#FFFFFF` | `#7aa2ff` / `#0b1530` | Primary action, links, focus, running |
| `--accent-soft` | `#EDF0FF` | `#202a42` | Selected |
| `--ok` / `--ok-bg` | `#166534` / `#E5F5EA` | `#4cc38a` / `#173126` | Done, ready |
| `--warn` / `--warn-bg` | `#8A4B06` / `#FDF1D6` | `#f2b04e` / `#382a14` | Partly done, recovering, 80% compute |
| `--need` / `--need-on` | `#B53A08` / `#FFFFFF` | `#FB8A3C` / `#1A0B02` | Needs the user (filled) |
| `--need-soft` / `--need-ink` | `#FFF0E6` / `#9A3412` | `#38210F` / `#FDB98A` | Needs the user (tinted) |
| `--err` / `--err-bg` | `#B42318` / `#FDECEB` | `#f0686c` / `#321d20` | Failed, errors |
| `--neu` / `--neu-bg` | `#4A5060` / `#ECEEF2` | `#bcc0c9` / `#2a2e37` | Starting, cancelled, Arbiter |
| `--code-bg` | `#F5F6F8` | `#121418` | Code and evidence blocks |

The workspace is calm: slate in dark, near-white in light, lit like a film scene (`.shell-light`): a cool key light from above, a faint warm fill from the right, darker edges and fine grain. The light comes up once when the app opens and then holds still; it never drifts, glows or follows a status, because an earlier version did and it looked like a game. Panels are solid and a clear step lighter than the page. Hairlines and large tight type do the rest. Colour means status or a link and nothing else, and the primary button is solid `--fg` on `--bg`. A status is a coloured icon and a word; only "needs you" is filled. Pages and the top bar share one width (`--page-w`), so their left edges line up.

Motion in the workspace is the cut between pages, not the page itself: the old page dissolves while the top bar holds still, the title comes into focus from a blur, the parts settle under it in 420 ms, the task graph fades up from dark, the phases and the hours bar fill once, and a run's title travels from the list to its page (view transitions). A run is loaded when the pointer reaches its row, so its page opens complete and the title can land. Reduced motion turns all of it off.

The workspace has no stars: the starry sky (`.sc-space`) is for onboarding and the 404 page. Log in, sign up and the other auth pages set the form straight on the page, with no card, beside `AuthScene`: a still of a run's task graph shot at an angle, lit like the workspace, with a shallow focus. It is hidden under 840 px. Radius: 6 px chips, 8 px buttons and inputs, 10–12 px cards, 999 px pills. Control height 36–42 px; 44 px+ touch targets on the question form.

## Status rules

- Every status is color **plus** an icon or label, never color alone.
- Orange (`--need`) is only for "needs you": Waiting for sign-in, Waiting for approval, Needs your input, Paused, and the escalated task. "Needs your input" overrides the run's own label.
- Blue = in progress, green = done, amber = warning (Partly done, Recovering), red = failed, grey = neutral.

| Run state | Label | Tone |
| --- | --- | --- |
| queued, provisioning | Starting | neutral |
| signing_in | Waiting for sign-in | need |
| setting_up, planning, running, wrapping_up | Setting up / Planning / Running / Opening pull requests | in progress |
| awaiting_approval | Waiting for approval | need |
| running + open question | Needs your input | need (filled) |
| paused | Paused, waiting for you | need (outline, next to the state pill) |
| recovering | Recovering | warn |
| done | Done | ok |
| partial | Partly done | warn |
| cancelled | Cancelled | neutral |
| failed | Failed (+ "Refunded") | error |

## Task graph: use the graph-execution renderer

The graph on the run page reproduces `packages/graph-execution/src/web/assets/graph.js` and `graph.css` from `romm0109/graph-execution`: 220 × 64 cards, 8 px radius, an 8 px square status mark (spinner while active), title in Inter 500 13 px, a second line in mono 11 px (`provider · elapsed`, `+added −deleted` on the right), left-to-right layers (`gapX 56`, `gapY 24`, `pad 24`), bezier edges with arrowheads, a flowing dashed accent edge into a running task, the dotted grid, and the zoom bar.

Task state → library class:

| Task state | Label | Class |
| --- | --- | --- |
| not started | Not started | `s-pending` |
| running | Running | `s-running` |
| validating | Validating | `s-validating` |
| merging | Merging | `s-merging` |
| merged | Done | `s-merged` |
| escalated | Needs decision | `s-escalated` (**new**) |
| blocked | Waiting | `s-waiting` (recolored, see below) |
| dropped | Dropped | `s-skipped` |
| not done | Not done | `s-excluded`, detail text in `--warn` |

### Changes the library needs

The CSS for these is in `screens/Main.dc.html` and `screens/Components.dc.html`, marked "proposed addition".

1. **`s-escalated` node:** today an escalation would use the amber of `s-human` / `s-stopped`, the same as validating, so it wouldn't stand out. New: `--c: var(--need)`, card fill `--need-soft`, 2 px `--need` stroke, `needs decision` badge in `--c`.
2. **`blocked` edge:** a 1.5 px `--need` dashed line (`4 4`) from the escalated task to everything waiting on it, plus `s-waiting` nodes with a faint `--need` stroke and `waiting on #4` detail text.
3. **Light theme:** `theme.css` is dark-only. The design maps the library's variables (`--panel`, `--raised`, `--border-strong`, `--text`, `--muted`, `--faint`, `--bad`) onto the dashboard tokens, with `--faint: #9AA1AC` in light.
4. **Accessibility:** the SVG nodes aren't focusable. The design overlays one transparent `<button>` per node (with an `aria-label` like "Task 4, Store export history in payments table, Needs decision"); arrow keys move between nodes and Enter opens the panel.

## Placeholder data

Everything from the brief's sample data is used as given. The rest is invented and should be treated as placeholder: the other runs in the list, times and elapsed durations, PR numbers, the follow-up question, the transcript lines, the per-file diff numbers for task #3, the setup recipe commands and the email/user names.
