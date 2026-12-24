import { readFileSync } from 'node:fs';

export function load(name: string): { kind?: string; text: string; added?: number; source?: string }[] {
  const out = [];
  for (const l of readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8').split('\n')) {
    try {
      out.push(JSON.parse(l));
    } catch {
      /* torn row */
    }
  }
  return out;
}
