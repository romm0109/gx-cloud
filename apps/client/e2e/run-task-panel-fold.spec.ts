import { expect, test } from '@playwright/test';
import { RUNNING_ID, stubAdaptiveRuns } from './fixtures/adaptive-runs';

// The open iPhone Duo in landscape: rail mode, two columns (graph left, task panel right).
test.use({ viewport: { width: 951, height: 669 }, hasTouch: true, isMobile: true });

test('the task panel stays inside its column in the two-column layout', async ({ page }) => {
  await stubAdaptiveRuns(page);
  await page.goto(`/runs/${RUNNING_ID}`);
  await expect(page.locator('html')).toHaveAttribute('data-columns', 'two');
  const aside = page.locator('#task-panel');
  const panel = aside.locator('.task-panel');
  await expect(panel.getByRole('tab', { name: 'Summary' })).toBeVisible();

  const a = (await aside.boundingBox())!;
  const p = (await panel.boundingBox())!;
  expect(p.x).toBeGreaterThanOrEqual(a.x);
  expect(p.y).toBeGreaterThanOrEqual(a.y);
  expect(p.x + p.width).toBeLessThanOrEqual(a.x + a.width);
  expect(p.y + p.height).toBeLessThanOrEqual(a.y + a.height);
});
