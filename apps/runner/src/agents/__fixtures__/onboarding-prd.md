# Onboarding polish

<!-- gx-fake: {"taskSeconds": 1, "slices": [
  {"seq": 1, "title": "Run page on small screens", "summary": "The run page reads well on a phone.", "parent": null, "tasks": 3,
   "reason": "All three change the run page layout and share its components.",
   "files": [["apps/client/src/pages/run/RunPage.tsx", "apps/client/src/pages/run/NotesPill.tsx"], ["apps/client/src/pages/run/RunPage.tsx", "apps/client/src/pages/run/phone.css"], ["apps/client/src/pages/run/phone.css"]]},
  {"seq": 2, "title": "Server API and reporting", "summary": "The /api/v1 routes, slice PR reporting and transcripts.", "parent": null, "tasks": 3,
   "reason": "All three live in the server's routes and reporting code.",
   "files": [["apps/server/src/routes/v1.ts"], ["apps/server/src/reporting/slice-prs.ts"], ["apps/server/src/routes/transcripts.ts", "apps/server/src/reporting/slice-prs.ts"]]},
  {"seq": 3, "title": "Media and first-run help", "summary": "GIF and mp4 export, the sample tour, the intro and the Help menu.", "parent": null, "tasks": 4,
   "reason": "Independent of the run page and the server API; all four are new onboarding surfaces.",
   "files": [["apps/client/src/media/export.ts"], ["apps/client/src/onboarding/tour.ts"], ["apps/client/src/onboarding/Intro.tsx"], ["apps/client/src/onboarding/HelpMenu.tsx"]]}
]} -->

Ten features that make the first run easier to follow. They touch a few shared areas, so plan them
as a few slices, not one per feature.

## Notes pill
Show a pill with the number of notes on the run page header.

## Phone view
The run page has a phone layout under 600 px.

## 375 px overflow
Nothing overflows horizontally at 375 px.

## /api/v1 routes
Move the public routes under `/api/v1`.

## Slice PR reporting
Report each slice's PR on the run page and in the API.

## Transcripts
Serve each agent's transcript from the API.

## GIF and mp4
Export the demo as a GIF and as an mp4.

## Sample tour
A sample tour of a finished run for new users.

## Intro
A short intro the first time someone opens the app.

## Help menu
A Help menu that reopens the intro and the tour.

## Test plan

### Phone layout
- Open the run page at 375 px wide.
- Expected: no horizontal scrolling, and the notes pill is visible.

### API
- Call `GET /api/v1/runs`.
- Expected: it lists the runs.
