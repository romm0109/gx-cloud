import {
  invalidModelMessage,
  isProviderModel,
  PROVIDERS,
  type PrSize,
  type SettingsDto,
  type UpdateSettingsBody,
} from '@graph-execution-cloud/contracts';
import { users, type Db, type Tx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { AppError } from '../../lib/errors.js';
import { providerUnavailable } from '../runs/provider.js';

/**
 * The user's account-level settings that runs read when they start
 * (PRD 7.8, 6.2; data model §3 `users`).
 */

/** The stored settings; the route adds `features`. */
export type UserSettings = Omit<SettingsDto, 'features'>;

export interface RunDefaults {
  autonomy: 'ask' | 'decide';
  taskApproval: boolean;
  slicePrs: boolean;
  prSize: PrSize;
}

const columns = {
  defaultProvider: users.defaultProvider,
  claudeStrongModel: users.claudeStrongModel,
  claudeLightModel: users.claudeLightModel,
  codexStrongModel: users.codexStrongModel,
  codexLightModel: users.codexLightModel,
  defaultAutonomy: users.defaultAutonomy,
  defaultTaskApproval: users.defaultTaskApproval,
  slicePrs: users.slicePrs,
  prSize: users.prSize,
  timezone: users.timezone,
};

type SettingsRow = Pick<typeof users.$inferSelect, keyof typeof columns>;

function toSettings(row: SettingsRow): UserSettings {
  return {
    defaultProvider: row.defaultProvider,
    models: {
      claude: { strong: row.claudeStrongModel, light: row.claudeLightModel },
      codex: { strong: row.codexStrongModel, light: row.codexLightModel },
    },
    defaultAutonomy: row.defaultAutonomy,
    defaultTaskApproval: row.defaultTaskApproval,
    slicePrs: row.slicePrs,
    prSize: row.prSize,
    timezone: row.timezone,
  };
}

/** The `users` columns of each provider's models. */
const MODEL_COLUMNS = {
  claude: { strong: 'claudeStrongModel', light: 'claudeLightModel' },
  codex: { strong: 'codexStrongModel', light: 'codexLightModel' },
} as const;

const userNotFound = () =>
  new AppError(404, 'not_found', 'Nothing exists at this address.');

export function isKnownTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export async function getSettings(
  db: Db | Tx,
  userId: string,
): Promise<UserSettings> {
  const [row] = await db
    .select(columns)
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw userNotFound();
  return toSettings(row);
}

export async function updateSettings(
  db: Db | Tx,
  userId: string,
  body: UpdateSettingsBody,
  now: Date = new Date(),
  opts: { codex: boolean } = { codex: false },
): Promise<UserSettings> {
  if (body.timezone !== undefined && !isKnownTimezone(body.timezone)) {
    throw new AppError(
      400,
      'invalid_timezone',
      'That isn’t a known timezone, like Europe/Berlin.',
    );
  }
  if (body.defaultProvider === 'codex' && !opts.codex)
    throw providerUnavailable();

  const set: Partial<typeof users.$inferInsert> = { updatedAt: now };
  for (const provider of PROVIDERS) {
    const pair = body.models?.[provider];
    for (const kind of ['strong', 'light'] as const) {
      const id = pair?.[kind];
      if (id === undefined) continue;
      if (!isProviderModel(provider, id)) {
        throw new AppError(
          400,
          'invalid_model',
          invalidModelMessage(provider, id),
          { provider, kind },
        );
      }
      set[MODEL_COLUMNS[provider][kind]] = id;
    }
  }
  if (body.defaultProvider !== undefined)
    set.defaultProvider = body.defaultProvider;
  if (body.defaultAutonomy !== undefined)
    set.defaultAutonomy = body.defaultAutonomy;
  if (body.defaultTaskApproval !== undefined)
    set.defaultTaskApproval = body.defaultTaskApproval;
  if (body.slicePrs !== undefined) set.slicePrs = body.slicePrs;
  if (body.prSize !== undefined) set.prSize = body.prSize;
  if (body.timezone !== undefined) set.timezone = body.timezone;

  const [row] = await db
    .update(users)
    .set(set)
    .where(eq(users.id, userId))
    .returning(columns);
  if (!row) throw userNotFound();
  return toSettings(row);
}

/** What a new run starts with unless the coding agent overrides it for that run. */
export async function getRunDefaults(
  db: Db | Tx,
  userId: string,
): Promise<RunDefaults> {
  const s = await getSettings(db, userId);
  return {
    autonomy: s.defaultAutonomy,
    taskApproval: s.defaultTaskApproval,
    slicePrs: s.slicePrs,
    prSize: s.prSize,
  };
}
