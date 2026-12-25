# Landing page: the run as one cinematic graph

> The landing page was removed: `/` now goes to sign in. This describes what it was.

| | |
| --- | --- |
| Status | Approved |
| Prototype | https://claude.ai/artifact/6QXUVxV1ftAfHtQ2A1W6Lz (private to the owner; this spec is the contract, the prototype only shows the intent) |
| Touches | `apps/client` only. No server, contracts or database change. |

## Problem

The landing page at `/` (`apps/client/src/pages/landing/LandingPage.tsx`) explains gx Cloud with a small looping hero graph (`LandingGraph.tsx`) and then nine stacked text sections, each with a static "mini UI" picture (`MiniUi.tsx`). It reads like every other SaaS page. The one thing that makes gx different, that a spec becomes a graph of tasks that agents build, check, review and turn into a PR, is told in pieces and never shown as one run.

Visitors (developers deciding whether to sign up) have to read six sections to understand the flow, and nothing on the page is memorable enough to share.

## Goals

1. The first thing a visitor scrolls into is one large animated graph that plays a whole run, in seven chapters: PRD, task graph, sandbox, decision, checks, review, pull request.
2. Each chapter shows its explanation (today's landing copy) next to the graph, one at a time, with a smooth crossfade. Back, next, the chapter rail and the arrow keys move between chapters.
3. The run plays through on its own once it is on screen. The visitor never has to scroll to see it.
4. Review is shown as an essential step: its own chapter with reviewer agents, a blocking finding that gets fixed and re-reviewed, and an advisory one listed in the PR.
5. The page stays fast (animation off the React render path, paused off-screen), works on phones, and respects "reduce motion".

## Flow

How the walkthrough decides what to play:

```mermaid
stateDiagram-v2
  [*] --> Mode
  state Mode <<choice>>
  Mode --> Static: prefers-reduced-motion
  Mode --> Player: otherwise
  Static --> [*]
  state Player {
    [*] --> Waiting
    Waiting --> Playing: half of the stage on screen
    Playing --> Holding: chapter end reached
    Holding --> Playing: hold over, next chapter
    Holding --> Ended: last chapter
    Playing --> Paused: Pause
    Paused --> Playing: Play, or a chapter picked
    Ended --> Playing: Play again, or a chapter picked
  }
```

Going to a chapter (back, next, rail or arrow keys) always plays it from its own start. Scrolling never changes the chapter; leaving the screen or hiding the tab stops the player where it is.

## Decisions

| Decision | Why |
| --- | --- |
| The walkthrough replaces the hero graph, "How it works", "Decisions", "Quality", "Demo", "Works over MCP" and "Flexibility". "The problem", "Built on graph-execution" and the final CTA stay. | The walkthrough tells those six stories; keeping them would repeat it. Chosen by the owner. |
| Page order: top bar, hero, walkthrough, "The problem", "Built on graph-execution", final CTA, footer. | The graph is the page's main attraction, so it comes first. Chosen by the owner. |
| The walkthrough is one screen that plays itself: no pinning, no scroll-driven chapters. | Seven screens of scrolling through one picture was tiring and hard to navigate. Chosen by the owner. |
| Every scene is at least one full screen, and the page scrolls freely, without snapping. | Snapping moved further than the visitor asked for. Chosen by the owner. |
| The page opens on a boring agent session that breaks into the hero. | The problem comes first, told as the joke the page then answers. Chosen by the owner. |
| Each chapter plays at real time, holds on its last frame with ambient motion (flowing edges, sway) long enough to read its card, then the next one starts. The last one holds for good and offers Play again. | The card text takes longer to read than the animation takes to play. |
| One chapter card is visible at a time, in a fixed slot over the stage's left side. The outgoing card drifts up 46 px, blurs to 8 px and fades; the incoming one rises from 46 px below. Both are eased independently with an exponential follow (time constant 260 ms) and a quintic smoothstep. | A short or fast scroll still crossfades instead of jumping. |
| The camera is computed per frame from the timeline as eased interpolations between per-chapter poses (2.4 s per move, 3 s for the final pull-back), and written straight to the DOM through refs. | CSS transitions between discrete poses looked jumpy. Per-frame DOM writes keep React out of the 60 fps path, the same pattern `LandingGraph.tsx` uses today. |
| React re-renders only when a node, edge, chip or overlay changes state (derived from the timeline), at most 30 times a second. | Keeps render cost bounded on slow machines. |
| The walkthrough is plain CSS, SVG and `requestAnimationFrame`. The page's backdrop is one room of glass cards drawn with plain WebGL (`room/`). No animation or 3D library. | The owner wanted the page to be cinematic and memorable, and unlike other sites (no space or particles). A few cards and lines draw at 60 fps without a dependency. |
| The walkthrough is drawn on a fixed 1232 x 720 design canvas scaled to the stage width (`ResizeObserver`), never above 1. | One coordinate system for camera math and overlays at every width. |
| Phones (`PHONE_QUERY`, under 600 px): the same player; the controls and the chapter card sit below the scaled stage, not over it. | Owner's choice. Over the stage the card would cover most of the graph. |
| Reduced motion: the finished graph (every node done, the flat "task graph" camera), no camera moves, effects, timers or animation frames, and the seven chapters as a plain list under it. | Owner's choice. Nothing moves, all content is still there. |
| All sample content (repo `acme/web`, `export.md`, the sign-in question, the logged token finding, PR `#1`) is fixed copy, labelled by context as an example. | It is an illustration, not a real run; it must never look like the visitor's data. |
| The stage is decorative (`aria-hidden="true"`). The seven chapter cards are real content in reading order and stay in the accessibility tree whether shown or not. | Screen reader users get the same story as text. |

## Non-goals

- No change to `/onboarding`, `/home`, the app shell or any page other than `/`.
- No real run data, no API calls from the walkthrough, no analytics or tracking events.
- No sound, no video files, no downloadable share image.
- No new copy beyond what is listed here; the kept sections keep their current text.
- No changes to the end-to-end suite in `apps/e2e/` (owner only).

## User stories

- As a developer visiting `/`, I scroll once past the hero and watch a whole gx run play out as one graph, so I understand the product without reading six sections.
- As a visitor, I watch the chapters play one after the other, and pause, go back or skip ahead whenever I want.
- As a visitor who goes back a chapter, I see it play again from its start.
- As a visitor who cares about code quality, I see reviewer agents with a fresh context catch a blocking issue, send it back to be fixed and approve the fix.
- As a phone user, I get the same story with the graph on top and the explanation under it.
- As a user with "reduce motion" on, I see the finished graph and all seven explanations with nothing moving.
- As a logged-in visitor, every call to action takes me into the app (`/home`), as today.

## Requirements

### Files

- New folder `apps/client/src/pages/landing/walkthrough/`:
  - `timeline.ts`: pure data and functions, no DOM. Chapter starts, the per-node plan, edges, poses and the functions below. Fully unit-tested.
  - `Walkthrough.tsx`: the section (stage, controls, rail, card slot). Exports `Walkthrough`.
  - `useWalkthroughClock.ts`: the frame loop, the player's position and controls, pause rules and the per-frame DOM writes.
  - `Stage.tsx`: the world (nodes, edges, orbs, chips, sandbox box, rays, rings, particles) and the screen overlays (terminal, question card, findings card, PR card), all driven by props.
  - `chapters.ts`: the seven chapters' copy (below).
  - `Walkthrough.css`.
  - `timeline.spec.ts`, `Walkthrough.spec.tsx`.
- `LandingPage.tsx`: new section order (Decisions). Removes the `STEPS` list and the six replaced sections.
- Delete `LandingGraph.tsx`, `LandingGraph.css`, `LandingGraph.spec.tsx`.
- `MiniUi.tsx`, `MiniUi.css`, `MiniUi.spec.tsx`: keep only `MiniPackage` (used by "Built on graph-execution"); delete the other nine components with their CSS and tests.
- `LandingPage.css`: remove rules only the deleted sections used.

### Timeline (`timeline.ts`)

Times in ms from the walkthrough's start.

- Chapters: `CHAPTERS = [0, 4500, 9000, 14500, 19000, 23500, 30000]`, `END = 37500`. Rail names: `PRD`, `Graph`, `Sandbox`, `Decision`, `Checks`, `Review`, `PR`.
- World nodes (world is 1200 x 700; positions are the node's top-left; tasks 150 x 54, reviewers 180 x 60, PR 170 x 64):

  | id | label | position | appears |
  | --- | --- | --- | --- |
  | `prd` | PRD · `export.md` | 60, 323 | 4800 |
  | `schema` | Schema | 300, 150 | 5600 |
  | `auth` | Auth | 300, 323 | 5750 |
  | `emails` | Emails | 300, 496 | 5900 |
  | `api` | API | 540, 236 | 6800 |
  | `ui` | UI | 540, 410 | 6950 |
  | `review` | Review | 780, 323 | 7600 |
  | `pr` | Pull request | 1010, 323 | 8200 |
  | `rsec` | Security reviewer | 785, 140 | 23800 |
  | `rsty` | Style reviewer | 785, 530 | 24000 |

- Edges: prd→schema, prd→auth, prd→emails, schema→api, auth→api, auth→ui, emails→ui, api→review, ui→review, review→pr, drawn at 5400 (first three), 6600 (next four), 7400 (two into review), 8000 (into PR).
- Node states over time (`[state, from]`, last passed wins; `idle` before the first entry):
  - `schema`: running 9800, done 11400
  - `emails`: running 9800, done 11900
  - `auth`: running 9800, needs 13000, running 17600, done 18600
  - `api`: waiting 13000, running 19200, done 20800, fixing 26400, done 27700
  - `ui`: waiting 13000, running 19200, fixing 21300, running 22300, done 22700
  - `review`: running 23800, done 29000
  - `pr`: done 30500
  - `rsec`: scan 24300, found 26000, scan 27700, ok 28500
  - `rsty`: scan 24300, advice 26600
- Exports, all pure:
  - `chapterAt(t): number`
  - `nodeState(id, t): NodeState` (`hid | idle | running | waiting | needs | fixing | done | scan | found | advice | ok`)
  - `edgeState(id, t): { drawn: boolean; flowing: boolean; orb: boolean }` (flowing once the source is done; orb while the target runs)
  - `camera(t): string`, the world's CSS transform. Poses `[fx, fy, scale, rotateX, rotateZ, sx, sy]` put world point (fx, fy) at stage point (sx, sy) on the 1232 x 720 canvas:
    `[620,350,.62,0,0,856,380]`, the same again, `[494,350,.78,46,-10,820,360]`, `[375,350,1.25,16,0,640,380]`, `[615,350,1,30,6,790,380]`, `[800,350,.98,20,-4,700,380]`, `[1095,350,1.2,0,0,640,380]`; final pull-back from 34400 to `[650,350,.62,52,-14,820,380]` over 3000 ms. Each chapter eases from the previous pose over 2400 ms with smoothstep `x³(x(6x−15)+10)`.
  - `chapterEnd(i): number` (`CHAPTERS[i+1] − 1`, or `END − 1`).
  - `SPEEDS = [2.4, 1.8, …]`: timeline ms per real ms, per chapter (the first is only typing, so it goes faster). `HOLDS = [1400, 600, 1200, 2400, 800, 1600, 0]`: how long, in real ms, each chapter holds on its last frame. The whole run takes about 28 s.

### Chapter contents (what plays)

1. **PRD** (0–4500): a terminal card (`claude · acme/web`) types `Build docs/prd/export.md with gx Cloud.` at 55 ms per character from 600 ms, then shows `✓ gx Cloud · run started · 6 tasks` at 3300. At 4500 it shrinks into the PRD node's position and fades.
2. **Graph** (4500–9000): nodes pop in with scrambling labels (10 steps, 45 ms each); edges draw.
3. **Sandbox** (9000–14500): the camera tilts into 3D; a dashed box labelled `ISOLATED SANDBOX · NO CREDENTIALS INSIDE` appears around the tasks; Schema, Auth and Emails run in parallel with orbs on their edges; running nodes lift 34 px in Z.
4. **Decision** (14500–19000): Auth turns orange and the camera shakes once (at 13000, end of chapter 3). Other nodes blur and dim. A question card: `AUTH · NEEDS YOUR DECISION`, `How long should a sign-in last?`, `The PRD says "stay signed in" but not for how long. Only Auth, API and UI wait.`, options `7 days`, `30 days`, `Until they sign out`; `30 days` is picked at 16700 and the note changes from `Sent by email · answer in under a minute` to `Answered. Auth goes on; nothing else was redone.`
5. **Checks** (19000–23500): chips `tests ✓`, `types ✓`, `lint ✓` under API and UI. UI's lint shows `lint ✗` (red) from 21300, a `fixer agent on it` chip shows until 22400, then `lint ✓`.
6. **Review** (23500–30000): the two reviewer nodes fly in with `fresh context` chips; violet scan beams sweep from each reviewer to the tasks; at 26000 the security beam to API turns red, the camera shakes once and a findings card shows `REVIEW · 2 REVIEWERS · FRESH CONTEXT`, then `SECURITY · BLOCKING: The API writes the auth token to the request log.`, then `STYLE · ADVICE: 2 suggestions. Listed in the PR, nothing blocked.`, then at 27800 `✓ Sent back to the API agent. Fixed and re-reviewed.` API shows `fixing finding…`, the security reviewer `re-reviewing fix…` then `approved`.
7. **PR** (30000–37500): the PR node fills with the blue-to-violet gradient; a white flash, a light streak, rings, a particle burst and slowly turning rays. A PR card: `Ready for review`, `acme/web #1`, `feat: export to CSV`, `6 tasks · 1 decision · 2 reviewers · demo recorded`, and a `RECORDED DEMO` mock browser where a cursor clicks `Export` and `orders.csv downloaded` appears, looping. From 34400 the camera pulls back and tilts the finished graph.

While the walkthrough runs: a slow sway of the whole shot, and the chapter's number (`01` to `07`), as large as the stage and only an outline, behind the graph at the bottom right; it rises into place when the chapter changes (not on phones). The stage has no background, frame or film effects: the graph floats in the page's dark room and dissolves at the top, the bottom and under the text. The room's own cards are gone while it plays.

### Chapter cards (`chapters.ts`)

Each card: kicker, `h3` title, body. Chapter 6's card is larger, with a violet border and two rows.

1. `01 · SEND A PRD` / **One sentence to your agent.** / Ask your coding agent or AI assistant to build your spec. Our MCP server starts the run. / gx Cloud is an MCP server, so anything that speaks MCP can drive it: Claude Code, Codex, or your AI assistant. Start, follow and answer runs from wherever you already talk to AI.
2. `02 · TASK GRAPH` / **It becomes a task graph.** / The PRD is split into small tasks with their dependencies, so independent work runs side by side.
3. `03 · SANDBOX` / **Agents build it in a sandbox.** / Your repos are cloned into an isolated workspace. Your GitHub and Claude credentials never reach the agents. / Choose the coding agent that builds your feature per run, Claude or Codex, or set a default.
4. `04 · DECISIONS` / **Only the real decisions reach you.** / When a task can't go on, an arbiter agent reads why. It decides what your settings allow it to, and asks you the rest as a short multiple-choice question. / We email you, you answer from your phone in under a minute, and only the work that depends on it waits.
5. `05 · CHECKS` / **Tested before anyone reads it.** / Every task goes through checks rounds: your tests, typecheck and lint run in the sandbox, and an agent fixes what fails until they pass.
6. `06 · REVIEW` / **Reviewed against your standards.** / Separate reviewer agents you define per repo read every change with a fresh context, not the one that wrote it. So they don't repeat its mistakes. / Rows: `BLOCK` Its findings get fixed and re-reviewed before the PR opens. · `ADVICE` Its findings are listed in the PR for you to weigh.
7. `07 · PULL REQUEST` / **You get pull requests.** / One ready-for-review PR per repo, with every decision explained and a recorded demo of the feature working. / A demo agent starts your app and records what was built: a video of the new UI flow, real requests and responses for API changes. The demo plays right in the PR.

The walkthrough section has a visible `h2`: **One sentence to your agent. One PR per repo.** (today's "How it works" heading) with kicker `HOW IT WORKS`.

### Clock and scroll (`useWalkthroughClock.ts`)

- One `requestAnimationFrame` loop, started only when motion is allowed. `dt` is capped at 64 ms.
- Each frame while playing: `t` advances to `chapterEnd(i)`, then the chapter holds for `HOLDS[i]`, then `t = CHAPTERS[i + 1]`. The last chapter stays on its last frame.
- Writes per frame through refs: the world's `transform` (`camera(t)`) and each card's `opacity`, `filter`, `transform` and `pointer-events` (`none` below 0.5 opacity). Cards are never `visibility: hidden`, so all seven stay in the accessibility tree.
- Publishes `t` to React state at most every 33 ms, and only when it changed.
- Stops (cancels the frame, keeps the position) while less than half of the stage is on screen or `document.hidden`; goes on from there afterwards.
- Controls: Previous step, Pause / Play / Play again, Next step, and one rail button per chapter. Going to a chapter plays it from its start, also when paused. The left and right arrow keys do the same as Previous and Next while the stage is on screen (not with a modifier key or while typing in a field). Pausing also stops the ambient CSS motion.
- Cleans up the frame, observers and listeners on unmount.

### Layout

- Every part of the page is one full-screen scene (`100dvh` minus the 64 px top bar). The page scrolls freely: no scroll snapping.
- Walkthrough, desktop and tablet (600 px and up): the stage fills the screen; the 1232 x 720 canvas is fitted inside it and centred (further right on wide screens, so no node sits under the text), `fit = min(1.5, w / 1232, h / 720)`. The card slot is `min(400px, 31vw)` wide, on the page's text edge, vertically centred below the controls. The controls and the rail run across the top; from 1100 px wide they are stacked in the text's column instead, just above the chapter card and level with the graph.
- Phone (under 600 px): the stage scaled to the page width, the controls with the rail (`01`–`07`), and the card under them. The card area is as tall as the tallest card.
- Reduced motion: no controls, no rail; the stage shows the node, edge and chip states at `t = 37499` (every node done) with chapter 2's flat camera and none of the screen overlays, and no sway or other effects; the seven cards follow as an `<ol>`, all fully visible.

### Scenes (`scenes/`)

In order, after the top bar:

1. **Opener** (`Opener.tsx`). An agent session plays for 5.6 s while failing windows, logs and toasts pile up around it, captioned `This is how big features get built with agents today.` It plays between two black bars, like a film. Then it all freezes and the camera pulls back (0.7 s): the session was on a laptop (its screen is never taller than a laptop's: on a tall page, such as a phone, the session is cut to a band across the middle as the camera pulls back), captioned `With gx Cloud, you close the laptop.`, and its lid shuts (0.55 s). At 6850 ms the room comes on around the closed laptop (a streak of light across the lens, the bars open, the camera glides in on the dark room of task cards, `data-room`), the laptop sinks into the dark, and at 7500 ms the hero shows: kicker `PRD IN. PULL REQUESTS OUT.`, the `h1` `Hand off the spec.` / `Come back to a PR.` (one sentence per line on a wide screen; words come at the camera and snap into focus), the lead paragraph, `Get started` and `How it works`. Plays once per page load; `Skip intro` jumps to the hero. The intro's elements are removed once the hero shows. Reduced motion: the hero at once.
2. **Problem** (dark). `h2` `AI agents can write code. They can't finish a big feature alone.`, then three lines stamped with a red ✗: `Your laptop stays open for hours.`, `It reviews its own work, and repeats its own mistakes.`, `One wrong guess, and it builds the wrong thing or starts over.`, then `gx Cloud finishes it for you.`
3. **The walkthrough** (`id="how"`), full-screen, with an `sr-only` `h2` `One sentence to your agent. One PR per repo.`
4. **Open source** (dark). Today's copy and links, with the `package.json` card floating in 3D.
5. **Call to action.** Dark, with the room's run streaming into one pull request beside it; the text comes in as soon as the scene plays. `h2` `Your next feature is one sentence away.`, `Describe the feature once. Come back to a tested pull request with a demo.`, `Get started`, and a live line `You've been reading for M:SS. That's longer than answering a gx question takes.` (time since page load; ticks only while the scene is on screen; hidden with reduced motion).

Scenes 2, 4 and 5 play their animation when they come at least 35% on screen, and replay it only after they have left the screen completely. Logged-in visitors: same rule as today (`APP_HOME`).

### The room (`room/`)

One fixed canvas behind the whole page, which is see-through on top of it: a dark room with a run of gx Cloud hanging in it as 17 glass task cards (10 on narrow screens) joined by dashed lines, lit by one lamp that wanders by itself. Plain WebGL 2, no library.

- The run follows the page (`cards.ts`): `scenePosition` turns the scroll position into a place between two scenes (`[data-scene]` elements, in order), and every card moves smoothly from its place in one scene to the next. The page itself always scrolls natively.
  - Hero: the run hangs around the words.
  - Problem: it falls apart. The cards drift out of line, turn and dim to amber, their notes read stuck, conflict, retrying or failed, and the lines snap with flickering ends. No runs. Once the scene plays (`is-on`), the room plays with its words: at each ✗ (from 1.7 s, 0.45 s apart) a third of the cards drops out of the run, turning as it falls, and at `gx Cloud finishes it for you.` (3.4 s) they are caught, set upright, the lines are whole again and the run is built, with the agents' code under the cards.
  - How it works: the room's cards and lines fade away into the dark, so the walkthrough's own graph is the only one on screen.
  - Open source: the engine's neat graph, one column per step, in focus around the `package.json` card. It builds over and over, a column at a time, with the agents' code under the cards.
  - End: every card streams into one large glowing `Pull request` card, ready for review, always in focus, to the right of the last heading and clear of its words (on phones it hangs above the heading and scrolls with it).
- The camera is never still: it glides in from far back when the room comes on, floats a little by itself, pushes in on the way from one scene to the next, and rolls slightly with the scroll. Shafts of light turn around the lamp, and what glows streaks sideways as through a film lens.
- The first run after the room comes on is a whole build, as the engine does it (`build` in `cards.ts`): a card is written only once the light from every card it waits for has reached it, and light leaves it only when it is merged. While an agent writes a card, a glass pane hangs under it with its code being written: lines of marks, new lines green with a plus in the margin, and a caret.
- The pointer pulls focus, like a film camera: the card it is on comes sharp and lifts towards the viewer, the rest of the room softens, and the camera leans a little its way. No cursor marker. A finger keeps the focus for 2.5 s.
- A click that isn't on a link or a button sends a run from the nearest card: light runs along the lines, and each card it reaches goes from waiting to writing to merged, and back after 3.6 s. One starts from `Your PRD` by itself 2.1 s after the flash, and 11 s after the last.
- Easter egg (`words.ts` has the rules): what the visitor types becomes a large card that is written and merged while the page steps back. A few words get an answer (`hello`: "hi, human"). Shortcuts, text fields and a space that starts no word keep their usual meaning.
- The room is darker behind the words on screen, and every scene's title and text (and each walkthrough card) has a dark calm zone behind it, so the backdrop is never busy under the words.
- At most 1.5 device pixels per CSS pixel. Not drawn while the tab is hidden or once the launch covers the page. Not rendered with reduced motion; without WebGL 2 the page has a plain dark backdrop.
- The hero sinks back as it leaves (a CSS scroll-driven animation; without support it simply scrolls).
- On every page (`eggs/eggs.ts`): the Konami code plays the launch and leaves you where you were; the console says hello. The 404 page's black hole leads back to the runs.

### The launch (`launch/`)

A plain click on any link to `/signup` or `/login` on the landing page plays a run of the product as a chain reaction: task cards as the app draws them (waiting, writing, merged), joined by its dashed lines, each going off as it is merged, and the pull request last. The page dims and light runs into the button (0.36 s) before it goes off. **"Get started"** (`dive.ts`) is the first time: the camera flies out through the run, 3 tasks, then 9, then 27, then one pull request (4.1 s in all). **"Log in"** (`comeback.ts`) is for someone who has been here before and wants to get in: only the flash and the ring of light, from the button (0.9 s in all). The light is blue and white, like the cards and the sign-in pages, with no red or orange. At the end the route changes behind the film, and a ring of light sweeps it out of the way, with the next page inside. A key press or a click skips it; with reduced motion or no WebGL 2 the link is a normal link. In `launch/`: `graph.ts` has what both share, `stage.ts` draws, `shaders.ts` has the fire and the cards, `launch.ts` the page around it.

- Any key or click skips to the next page. Key events from a password being filled in, and a double click's second press, don't count. A timer gets the visitor there even if no frame runs.
- Clicks with a modifier key, reduced motion and browsers without WebGL: a normal link.

### Visual tokens

Dark (`useForcedDark`), all the way to the end. Background `#05060b`, stage `#0a0a0e`; accent `#7aa2ff`, reviewer violet `#b48cff`, done `#4cc38a`, decision orange `#fb8a3c`, failure `#f0686c`, advice `#f2b04e`. Fonts: Inter and JetBrains Mono, as the app already loads them.

## Acceptance criteria

- [ ] `/` shows, in order: top bar, the opener (hero), the problem, the walkthrough, open source, the call to action, the footer. The page has one `h1`.
- [ ] The `h2` headings in order are: `AI agents can write code. They can't finish a big feature alone.`, `One sentence to your agent. One PR per repo.`, `Built on graph-execution.`, `Your next feature is one sentence away.`
- [ ] `Opener.spec.tsx` with fake timers: `data-phase` is `boring`, then `glitch` at 5600 ms (`data-room` from 6850 ms), then `hero` at 7500 ms, and the clock ticks once a second; `Skip intro` jumps to `hero`; no timers remain at the hero.
- [ ] The walkthrough contains seven chapter cards whose `h3` titles are, in order: `One sentence to your agent.`, `It becomes a task graph.`, `Agents build it in a sandbox.`, `Only the real decisions reach you.`, `Tested before anyone reads it.`, `Reviewed against your standards.`, `You get pull requests.`
- [ ] Logged out, every `Get started` link goes to `/signup` and there are exactly 3 (top bar, hero, final CTA). Logged in, the calls to action go to `/home`.
- [ ] `LandingGraph.*` and the nine removed `Mini*` components are gone; `pnpm nx typecheck client` passes with no unused imports.
- [ ] `timeline.spec.ts`: `chapterAt` returns 0 at 0, 3 at 16000, 5 at 26000, 6 at 37000; `nodeState('auth', 13500)` is `needs`, `nodeState('api', 27000)` is `fixing`, `nodeState('rsec', 26500)` is `found`, `nodeState('pr', 31000)` is `done`; `camera` is continuous (sampled every 10 ms across each chapter start, no step in any number larger than the scale's 2%); `chapterEnd(6)` is 37499.
- [ ] `Walkthrough.spec.tsx` with fake timers: the first chapter holds, then the second starts without any scrolling; 3000 ms after picking Review the findings card shows `SECURITY · BLOCKING` and the API node has `data-state="fixing"`; Previous, Next, the arrow keys, Pause, Play and Play again work as described above.
- [ ] With `prefers-reduced-motion: reduce`, rendering the landing page starts no timers and no animation frame (`vi.getTimerCount()` is 0 and the stubbed `requestAnimationFrame` is never called), the PR node has `data-state="done"`, every scene has `is-on`, the opener is in its `hero` phase, and all seven cards are visible.
- [ ] The walkthrough doesn't play until half of the stage is on screen, and stops when it leaves (stubbed `IntersectionObserver`).
- [ ] The stage element has `aria-hidden="true"`; the cards are not `aria-hidden` and none uses `visibility: hidden` while reduced motion is on.
- [ ] Under 600 px (`PHONE_QUERY` matches), the card slot renders below the stage, not over it, and the rail buttons read `01` to `07`.
- [ ] Clicking a rail button plays that chapter from its start and doesn't scroll the page.
- [ ] `pnpm nx test client -- src/pages/landing` passes, then `pnpm typecheck` and `pnpm test` pass.
