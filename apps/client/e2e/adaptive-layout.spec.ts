import { expect, test, type Page } from '@playwright/test';
import { stubApi } from './fixtures/stub-api';

const RAIL = ['duo-open-portrait', 'duo-open-landscape', 'iphone-landscape'];

test.beforeEach(async ({ page }) => {
  await stubApi(page);
});

const mainNav = (page: Page) => page.locator('nav[aria-label=Main]');

test('no sideways scroll on /runs and /settings', async ({ page }) => {
  for (const path of ['/runs', '/settings']) {
    await page.goto(path);
    await expect(mainNav(page)).toBeVisible();
    const w = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(w.scrollWidth, path).toBe(w.clientWidth);
  }
});

test('rail: side rail, no top bar, controls side', async ({ page, context }, testInfo) => {
  test.skip(!RAIL.includes(testInfo.project.name));
  await page.goto('/runs');
  const nav = mainNav(page);
  await expect(nav).toBeVisible();
  await expect(page.locator('header')).toHaveCount(0);
  const box = (await nav.boundingBox())!;
  expect(box.height).toBeGreaterThan(box.width);
  expect(Math.abs(box.x + box.width - page.viewportSize()!.width)).toBeLessThanOrEqual(1);

  const bell = nav.getByRole('button', { name: /^Notifications/ });
  await bell.tap();
  await expect(bell).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('link', { name: /See all/ }).tap();
  await expect(page).toHaveURL(/\/notifications$/);

  const items: [string, RegExp][] = [
    ['Usage', /\/usage$/],
    ['Settings', /\/settings$/],
    ['Runs', /\/runs$/],
  ];
  for (const [name, url] of items) {
    await nav.getByRole('link', { name }).tap();
    await expect(page).toHaveURL(url);
  }

  const left = await context.newPage();
  await stubApi(left);
  await left.addInitScript(() => localStorage.setItem('gx-controls-side', 'left'));
  await left.goto('/runs');
  await expect(mainNav(left)).toBeVisible();
  expect((await mainNav(left).boundingBox())!.x).toBe(0);
  await left.reload();
  await expect(mainNav(left)).toBeVisible();
  expect((await mainNav(left).boundingBox())!.x).toBe(0);
});

test('desktop: top bar only', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop');
  await page.goto('/runs');
  const nav = mainNav(page);
  await expect(nav).toBeVisible();
  for (const name of ['Runs', 'Usage', 'Settings'])
    await expect(nav.getByRole('link', { name })).toBeVisible();
  await expect(page.locator('.shell-tabs')).toHaveCount(0);
  await expect(page.locator('.shell-rail')).toHaveCount(0);
});

// ---- Run page, fold placement, touch targets (PRD §10: P4, P6, P8, P9, P12) ----
import { RUN_ID, run as longRun, taskDetail, transcript } from './fixtures/long-content';

const pausedRun = { ...longRun, status: 'cancelled' };

async function stubRun(page: Page, run: unknown = pausedRun) {
  await stubApi(page, {
    [`/runs/${RUN_ID}`]: { run },
    [`/runs/${RUN_ID}/questions`]: { questions: [] },
    [`/runs/${RUN_ID}/stream`]: () => ({}),
  });
  await page.route(/\/tasks\/[^/]+\/transcript$/, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(transcript) }),
  );
  await page.route(/\/tasks\/[^/]+$/, (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ task: taskDetail }) }),
  );
  await page.route('**/stream', (r) =>
    r.fulfill({ status: 200, contentType: 'text/event-stream', body: '' }),
  );
  await page.route('**/demo/videos/**', (r) => r.fulfill({ status: 204 }));
}

test('open Duo landscape: graph left of the fold, task panel right, nothing on the centre line', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-open-landscape');
  await stubRun(page, { ...longRun, status: 'running' });
  await page.goto(`/runs/${RUN_ID}`);
  const cx = page.viewportSize()!.width / 2;
  const panel = page.getByRole('complementary', { name: 'Task details' });
  await expect(panel).toBeVisible();
  const pb = (await panel.boundingBox())!;
  expect(pb.x).toBeGreaterThanOrEqual(cx);
  const graph = page.locator('#slices').first();
  if (await graph.count()) {
    const gb = (await graph.boundingBox())!;
    expect(gb.x + gb.width).toBeLessThanOrEqual(cx);
  }
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll('button, a, input')]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => [r.left, r.right]),
  );
  for (const [l, r] of boxes) expect(l < cx && r > cx, `box ${l}-${r}`).toBe(false);
});

test('touch targets are at least 44 px and inputs do not zoom', async ({ page }, testInfo) => {
  test.skip(!['iphone', 'duo-open-portrait'].includes(testInfo.project.name));
  await stubRun(page);
  for (const path of ['/runs', `/runs/${RUN_ID}`]) {
    await page.goto(path);
    await expect(mainNav(page)).toBeVisible();
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('button, a, [role=tab]')]
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter(
          ({ e, r }) =>
            r.width > 0 &&
            r.height > 0 &&
            getComputedStyle(e).visibility !== 'hidden' &&
            !e.closest('.skip-link') &&
            (r.width < 43.5 || r.height < 43.5),
        )
        .map(({ e, r }) => `${e.tagName} ${e.textContent?.slice(0, 20)} ${Math.round(r.width)}x${Math.round(r.height)}`),
    );
    expect(small, path).toEqual([]);
  }
  await page.goto('/settings');
  const fonts = await page.evaluate(() =>
    [...document.querySelectorAll('input:not([type=checkbox]):not([type=radio]), textarea, select')].map(
      (e) => parseFloat(getComputedStyle(e).fontSize),
    ),
  );
  for (const f of fonts) expect(f).toBeGreaterThanOrEqual(16);
});

test('fold keeps your place: resize does not remount the page', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-closed');
  await stubRun(page, longRun);
  await page.goto(`/runs/${RUN_ID}`);
  const main = page.locator('#main');
  await expect(main).toBeVisible();
  await page.evaluate(() => {
    document.querySelector('#main')!.setAttribute('data-marker', 'kept');
    
  });
  await page.setViewportSize({ width: 669, height: 951 });
  await expect(page.locator('.shell-rail')).toBeVisible();
  await expect(main).toHaveAttribute('data-marker', 'kept');
  await expect(page).toHaveURL(new RegExp(`/runs/${RUN_ID}$`));
});

// ---- Page checks (PRD §8.10; Test plan P3–P7, P9, P13, runs-list preview, modal sheets) ----
import {
  ENDED_ID,
  QUESTION_ID,
  QUESTION_RUN_ID,
  RUNNING_ID,
  stubAdaptiveRuns,
} from './fixtures/adaptive-runs';

const vpOf = (page: Page) => page.viewportSize()!;

test('P5 rail: Answer opens the question page and Send submits the answer', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-open-landscape');
  const rec = await stubAdaptiveRuns(page);
  await page.goto(`/runs/${QUESTION_RUN_ID}`);
  const answer = page.locator('.rail-actions button, .rail-actions a').last();
  await expect(answer).toHaveAccessibleName(/^Answer/);
  await answer.tap();
  await expect(page).toHaveURL(new RegExp(`/runs/${QUESTION_RUN_ID}/questions/${QUESTION_ID}$`));
  await page.getByLabel('Something else…').check();
  await page.getByLabel('Your answer').fill('Use the audit_log table');
  await page.locator('.rail-actions').getByRole('button', { name: /^Send/ }).tap();
  await expect.poll(() => rec.posts).toContain('POST /answer');
  expect(rec.answerBodies[0]).toMatchObject({ text: 'Use the audit_log table' });
});

test('P6 landscape fold: graph left, task panel right, nothing on the centre line', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-open-landscape');
  await stubAdaptiveRuns(page);
  await page.goto(`/runs/${RUNNING_ID}`);
  const cx = vpOf(page).width / 2;
  const graph = page.locator('#run-graph');
  await expect(graph).toBeVisible();
  const gb = (await graph.boundingBox())!;
  expect(gb.x + gb.width).toBeLessThanOrEqual(cx);
  const panel = page.getByRole('complementary', { name: 'Task details' });
  await expect(panel).toBeVisible();
  expect((await panel.boundingBox())!.x).toBeGreaterThanOrEqual(cx);
  const crossing = await page.evaluate((c) =>
    [...document.querySelectorAll('button, a, input')]
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ e, r }) => r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && r.left < c && r.right > c)
      .map(({ e }) => `${e.tagName} ${e.textContent?.slice(0, 20)}`),
    cx,
  );
  expect(crossing).toEqual([]);
});

// The two-column layout has no preview pane: one tap opens the run, as on every other layout.
test('runs list: one tap on a row opens the run in the two-column layout', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-open-landscape');
  await stubAdaptiveRuns(page);
  await page.goto('/runs');
  await page.getByRole('link', { name: 'Running export run' }).first().tap();
  await expect(page).toHaveURL(new RegExp(`/runs/${RUNNING_ID}$`));
  await expect(page.getByRole('region', { name: 'Run preview' })).toHaveCount(0);
});

test('settings split: section nav left of the centre, sections right', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'duo-open-landscape');
  await stubAdaptiveRuns(page);
  await page.goto('/settings');
  const cx = vpOf(page).width / 2;
  const nav = (await page.getByRole('navigation', { name: 'Settings' }).boundingBox())!;
  const main = (await page.locator('.settings-main').boundingBox())!;
  expect(nav.x + nav.width).toBeLessThanOrEqual(cx);
  expect(main.x).toBeGreaterThanOrEqual(nav.x + nav.width);
  expect(main.x).toBeGreaterThanOrEqual(cx - 1);
});

test('modal sheet: Delete confirm is a bottom sheet on phones, a right-half box on the fold', async ({ page }, testInfo) => {
  test.skip(!['iphone', 'duo-open-landscape'].includes(testInfo.project.name));
  await stubAdaptiveRuns(page);
  await page.goto(`/runs/${ENDED_ID}`);
  const phone = testInfo.project.name === 'iphone';
  const host = page.locator(phone ? '.shell-action-bar' : '.rail-actions');
  await host.getByRole('button', { name: /^Delete/ }).tap();
  const box = page.locator('.modal');
  await expect(box).toBeVisible();
  const vp = vpOf(page);
  if (phone) {
    // The sheet slides in; wait for it to settle.
    await expect
      .poll(async () => { const r = (await box.boundingBox())!; return Math.abs(r.y + r.height - vp.height); })
      .toBeLessThanOrEqual(1);
  }
  const b = (await box.boundingBox())!;
  if (phone) {
    expect(Math.abs(b.width - vp.width)).toBeLessThanOrEqual(1);
  } else {
    const cx = vp.width / 2;
    expect(b.x).toBeGreaterThanOrEqual(cx - 1);
    expect(b.x + b.width).toBeLessThanOrEqual(vp.width + 1);
  }
});
