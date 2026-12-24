/**
 * The `##` sections every PRD needs (PRD §7.2, §7.3 stage 1). The `/gx-prd` skill writes them and
 * the gate checks them, so both read this one list (risk 4: skill and gate drift apart).
 */
export const REQUIRED_SECTIONS = [
  'Problem',
  'Goals',
  'Non-goals',
  'User stories',
  'Requirements',
  'Success criteria',
  'Test plan',
] as const;

export type RequiredSection = (typeof REQUIRED_SECTIONS)[number];

/** Other heading names accepted for a required section (matched case-insensitively). */
export const SECTION_ALIASES: Readonly<Record<string, RequiredSection>> = {
  'Acceptance criteria': 'Success criteria',
  'Test scenarios': 'Test plan',
  'E2E tests': 'Test plan',
  'Out of scope': 'Non-goals',
};

/** A short instruction per section, shown to the agent when it is missing or empty. */
export const SECTION_FIXES: Readonly<Record<RequiredSection, string>> = {
  Problem: 'Add a ## Problem that says what is wrong today and who it hurts',
  Goals: 'Add a ## Goals with a numbered list of outcomes',
  'Non-goals': 'Add a ## Non-goals listing what this change will not do',
  'User stories': "Add a ## User stories with 'As a …, I want …, so that …' lines",
  Requirements: 'Add a ## Requirements with the files, commands, API shapes and messages, grouped by area',
  'Success criteria': 'Add a ## Success criteria with observable checks (status, UI text, output, file)',
  'Test plan': 'Add a ## Test plan with end-to-end scenarios',
};

export interface MissingSection {
  section: RequiredSection;
  problem: 'missing' | 'empty';
  fix: string;
}

const normalize = (name: string): string =>
  name
    .replace(/\s+#+\s*$/, '') // closing hashes: `## Goals ##`
    .replace(/^\d+(\.\d+)*\.?\s+/, '') // numbering: `## 2. Goals`
    .replace(/[:.]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const LOOKUP = new Map<string, RequiredSection>([
  ...REQUIRED_SECTIONS.map((s) => [normalize(s), s] as const),
  ...Object.entries(SECTION_ALIASES).map(([alias, s]) => [normalize(alias), s] as const),
]);

const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The required sections a PRD lacks: `missing` when no `##` heading (or alias) names it, `empty`
 * when every such heading has no non-whitespace content before the next `#`/`##` heading.
 * Deeper headings (`###`) belong to the section but don't count as content on their own.
 * Headings inside fenced code blocks are ignored.
 */
export function findMissingSections(prd: string): MissingSection[] {
  const found = new Map<RequiredSection, boolean>(); // section → has content
  let current: RequiredSection | null = null;
  let currentHasContent = false;
  let fence: string | null = null;

  const close = () => {
    if (current) found.set(current, (found.get(current) ?? false) || currentHasContent);
    current = null;
    currentHasContent = false;
  };

  for (const line of prd.split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null;
      currentHasContent = true;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      currentHasContent = true;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (level <= 2) {
        close();
        if (level === 2) current = LOOKUP.get(normalize(heading[2] ?? '')) ?? null;
      }
      continue;
    }
    if (line.trim() !== '') currentHasContent = true;
  }
  close();

  const result: MissingSection[] = [];
  for (const section of REQUIRED_SECTIONS) {
    const hasContent = found.get(section);
    if (hasContent === true) continue;
    result.push({ section, problem: hasContent === undefined ? 'missing' : 'empty', fix: SECTION_FIXES[section] });
  }
  return result;
}
