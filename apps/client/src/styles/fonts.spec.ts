import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const read = (...path: string[]) =>
  readFileSync(join(__dirname, ...path), 'utf8');

it('loads nothing from another site in index.html', () => {
  expect(read('../../index.html')).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
});

it('uses the family name of the font we serve', () => {
  const css = readFileSync(
    createRequire(__filename).resolve('@fontsource-variable/montserrat/index.css'),
    'utf8',
  );
  const family = /font-family: ('[^']+');/.exec(css)?.[1];
  expect(family).toBeTruthy();
  const tokens = read('global.css');
  expect(tokens).toContain(`--font-ui: ${family},`);
  expect(tokens).toContain(`--font-code: ${family},`);
});
