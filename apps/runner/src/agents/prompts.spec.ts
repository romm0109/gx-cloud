import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fillPrompt } from './agent-cli.js';

const dir = fileURLToPath(new URL('./prompts/', import.meta.url));
const read = (name: string) => readFileSync(`${dir}${name}.md`, 'utf8');

describe('agent prompts', () => {
  it('never name Claude: the same prompts run on Claude Code and Codex', () => {
    const files = readdirSync(dir).filter((f) => f.endsWith('.md'));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const f of files)
      expect({ f, claude: readFileSync(`${dir}${f}`, 'utf8').includes('Claude') }).toEqual({ f, claude: false });
  });

  it('plan.md tells the planner to explore first and allows files', () => {
    const plan = read('plan');
    expect(plan).toContain('## Explore the code first');
    expect(plan.indexOf('## Explore the code first')).toBeLessThan(plan.indexOf('## Rules'));
    expect(plan).toContain("can't change them");
    for (const f of ['CLAUDE.md', 'AGENTS.md', 'docs/adr/']) expect(plan).toContain(f);
    expect(plan).toContain('"files": [');
    expect(plan).toContain('Fewer, larger tasks are better than many tiny ones; when slices are asked for, group them into slices as the Slices section says.');
  });

  it('plan-slices.md drops the small-slice rules and adds the new ones', () => {
    const slices = read('plan-slices');
    for (const gone of [
      'small pull request',
      'Prefer more, smaller slices',
      'smaller slices',
      '400 changed lines',
      'at most about 5 tasks',
      'wide over deep',
    ])
      expect(slices.toLowerCase()).not.toContain(gone.toLowerCase());
    expect(slices).toContain('must be parent and child, never siblings');
    expect(slices).toContain('prdExcerpt');
    expect(read('plan')).toContain('parent and child, never siblings');
    expect(slices).toContain('A small PRD is one slice.');
    expect(slices).toContain('"reason"');
    expect(slices).toContain('"files"');
    expect(slices).toContain('1,000–1,500');
    expect(slices).toContain('At most one `parent`');
  });

  it('plan-slices-bigger.md has the bigger sizing rules and keeps the structure', () => {
    const bigger = read('plan-slices-bigger');
    for (const rule of [
      "- One feature is one slice. Split only when the PRD holds parts that are really separate, or when a reviewer couldn't read the change in one sitting.",
      '- When you split, make each slice a full, working piece of the feature. Prefer one slice too many tasks over one slice too few.',
      '- A slice with only 1–2 tasks is allowed only for work in a separate repo. Put that in its `reason`.',
    ])
      expect(bigger).toContain(rule);
    for (const gone of ['1,000', '1,500', 'changed lines']) expect(bigger).not.toContain(gone);
    const sizing = bigger.slice(0, bigger.indexOf('- **Two slices that change the same files'));
    const bullets = sizing.split('\n').filter((l) => l.startsWith('- ') && !l.includes('1–2 tasks'));
    expect(bullets.length).toBeGreaterThan(0);
    for (const b of bullets) expect({ b, digit: /\d/.test(b) }).toEqual({ b, digit: false });
    expect(bigger).toContain('## Slices');
    expect(bigger).toContain('Two slices that change the same files must be parent and child');
    expect(bigger).toContain('prdExcerpt');
    expect(bigger).toContain('At most one `parent`');
    expect(bigger).toContain('"files"');
    expect(bigger).toContain('"reason"');
  });

  it("plan.md only adds a dependency when a task needs the other's code", () => {
    const plan = read('plan');
    expect(plan).toContain("Add a dependency only when a task can't be built without another task's code");
    expect(plan).toContain('Never chain tasks just to order them.');
    expect(read('plan-slices')).toContain('independent tasks keep `"dependsOn": []`');
  });

  it('plan.md splits checks into while working and once at the end, and keeps the cache on', () => {
    const plan = read('plan');
    expect(plan).toContain('only the targeted tests that cover the change');
    expect(plan).toContain('**Once, at the end of the task**, not after each change');
    expect(plan).toContain('re-runs only the failing tests');
    expect(plan).toContain('Never write a check that turns off the build or test cache');
  });

  it('no prompt tells the planner to make things smaller', () => {
    for (const n of ['plan', 'plan-slices']) expect(read(n)).not.toMatch(/smaller/i);
  });

  it('fillPrompt fills the planner placeholders', () => {
    const out = fillPrompt(read('plan'), {
      slices: 'SLICES_TEXT',
      repos: 'REPOS_TEXT',
      prd: 'PRD_TEXT',
      prdNotes: '',
      answers: '',
      feedback: '',
    });
    expect(out).toContain('SLICES_TEXT');
    expect(out).toContain('REPOS_TEXT');
    expect(out).toContain('PRD_TEXT');
    expect(out).not.toMatch(/\{\{\w+\}\}/);
  });
});
