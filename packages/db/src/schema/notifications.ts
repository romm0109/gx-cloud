import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, inList } from '../types.js';
import { users } from './accounts.js';
import { createdAt, id, tstz, updatedAt } from './columns.js';
import {
  DELIVERY_CHANNELS,
  DELIVERY_STATUSES,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_KINDS,
} from './enums.js';
import { questions } from './questions.js';
import { runs } from './runs.js';

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => runs.id, { onDelete: 'cascade' }),
    questionId: uuid('question_id').references(() => questions.id, {
      onDelete: 'cascade',
    }),
    kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    text: text('text').notNull(),
    href: text('href').notNull(),
    inDashboard: boolean('in_dashboard').notNull(),
    readAt: tstz('read_at'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('notifications_user_dedupe_unique').on(t.userId, t.dedupeKey),
    index('notifications_user_created_idx').on(t.userId, t.createdAt),
    check('notifications_kind_check', inList(t.kind, NOTIFICATION_KINDS)),
  ],
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: id(),
    notificationId: uuid('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    channel: text('channel', { enum: DELIVERY_CHANNELS }).notNull(),
    status: text('status', { enum: DELIVERY_STATUSES })
      .notNull()
      .default('pending'),
    attempts: smallint('attempts').notNull().default(0),
    lastError: text('last_error'),
    sentAt: tstz('sent_at'),
  },
  (t) => [
    unique('notification_deliveries_notification_channel_unique').on(
      t.notificationId,
      t.channel,
    ),
    check(
      'notification_deliveries_channel_check',
      inList(t.channel, DELIVERY_CHANNELS),
    ),
    check(
      'notification_deliveries_status_check',
      inList(t.status, DELIVERY_STATUSES),
    ),
  ],
);

export const notificationPrefs = pgTable(
  'notification_prefs',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: NOTIFICATION_KINDS }).notNull(),
    channel: text('channel', { enum: NOTIFICATION_CHANNELS }).notNull(),
    enabled: boolean('enabled').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'notification_prefs_pk',
      columns: [t.userId, t.kind, t.channel],
    }),
    check('notification_prefs_kind_check', inList(t.kind, NOTIFICATION_KINDS)),
    check(
      'notification_prefs_channel_check',
      inList(t.channel, NOTIFICATION_CHANNELS),
    ),
  ],
);

export const pushSubscriptions = pgTable('push_subscriptions', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint')
    .notNull()
    .unique('push_subscriptions_endpoint_unique'),
  p256dh: text('p256dh').notNull(),
  auth: text('auth').notNull(),
  label: text('label'),
  createdAt: createdAt(),
  lastUsedAt: tstz('last_used_at').notNull().defaultNow(),
});

export const slackConnections = pgTable('slack_connections', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  ciphertext: bytea('ciphertext').notNull(),
  encryptionKeyVersion: integer('encryption_key_version').notNull(),
  channelName: text('channel_name'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});
