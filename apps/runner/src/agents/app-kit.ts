import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The app kit (`demo-kit/gx-app.mjs`): the only way an agent starts and stops the app, under the
 * app lock (`app-lock.ts`), so agents sharing a sandbox never run two apps at once or stop each
 * other's. Copied into each agent's work folder; the prompts call it as `<folder>/gx-app.mjs`.
 */
export const APP_KIT_FILE = 'gx-app.mjs';
const APP_KIT_SOURCE = new URL(`./demo-kit/${APP_KIT_FILE}`, import.meta.url);

/** Copies `gx-app.mjs` into `dir`. */
export async function installAppKit(dir: string): Promise<void> {
  await copyFile(APP_KIT_SOURCE, join(dir, APP_KIT_FILE));
}
