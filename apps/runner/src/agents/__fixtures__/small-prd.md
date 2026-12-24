# Run title in the page header

<!-- gx-fake: {"taskSeconds": 1, "slices": [{"seq": 1, "title": "Run title", "summary": "The run's title shows in the header.", "parent": null, "tasks": 3, "reason": "One small feature in one area."}]} -->

Show the run's title in the run page header.

## Return the title from the API
The run endpoint returns `title`.

## Show it in the header
The run page header shows the title.

## Cover it with a test
A test checks the header shows the title.

## Test plan

### Header
- Open a run.
- Expected: the header shows the run's title.
