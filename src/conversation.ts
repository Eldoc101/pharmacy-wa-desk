import type { Database, Stage } from './db.js';

export const searchCategories = ['contact', 'message', 'ticket', 'task', 'shortage'] as const;
export type SearchCategory = typeof searchCategories[number];
export type Density = 'comfortable' | 'compact';

export interface InboxRefinements {
  stage?: Stage;
  owner?: string;
  channel?: string;
  tag?: string;
  unreplied?: boolean;
  snoozed?: 'active' | 'snoozed' | 'any';
}

export interface SearchState {
  q?: string;
  categories?: SearchCategory[];
  inbox_q?: string;
  inbox_sort?: 'newest' | 'oldest';
  inbox_filters?: InboxRefinements;
}

const validText = (raw: unknown, length: number): raw is string =>
  typeof raw === 'string' && raw.length <= length && !raw.includes('\0');
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const positiveId = (value: string) => /^\d{1,10}$/.test(value) && Number(value) > 0 && Number(value) <= 2147483647;

export function inboxRefinements(raw: unknown): InboxRefinements | undefined {
  if (!object(raw)) return;
  const filters: InboxRefinements = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'stage':
        if (value !== 'reception' && value !== 'preparing' && value !== 'done') return;
        filters.stage = value;
        break;
      case 'owner':
        if (!validText(value, 10) || (!['mine', 'owned', 'unowned'].includes(value) && !positiveId(value))) return;
        filters.owner = value;
        break;
      case 'channel':
      case 'tag':
        if (!validText(value, key === 'tag' ? 32 : 150) || !value.trim()) return;
        filters[key] = value;
        break;
      case 'unreplied':
        if (typeof value !== 'boolean') return;
        if (value) filters.unreplied = true;
        break;
      case 'snoozed':
        if (value !== 'active' && value !== 'snoozed' && value !== 'any') return;
        filters.snoozed = value;
        break;
      default: return;
    }
  }
  return filters;
}

export function validSearchCategories(raw: unknown): raw is SearchCategory[] {
  return Array.isArray(raw) && raw.length <= searchCategories.length &&
    new Set(raw).size === raw.length && raw.every(value => searchCategories.includes(value));
}

export function parseSearchState(raw: unknown): SearchState | undefined {
  if (!object(raw)) return;
  const state: SearchState = {};
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case 'q':
      case 'inbox_q':
        if (!validText(value, 200)) return;
        state[key] = value;
        break;
      case 'categories':
        if (!validSearchCategories(value)) return;
        state.categories = value;
        break;
      case 'inbox_sort':
        if (value !== 'newest' && value !== 'oldest') return;
        state.inbox_sort = value;
        break;
      case 'inbox_filters': {
        const filters = inboxRefinements(value);
        if (!filters) return;
        state.inbox_filters = filters;
        break;
      }
      default: return;
    }
  }
  return state;
}

export const snoozePresets = ['hour', 'evening', 'morning', 'custom'] as const;
type Preset = typeof snoozePresets[number];

export function validLocalTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'Z');
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 16) === value;
}

export function conversationStore(db: Database) {
  return {
    async snooze(id: number, actor: number, preset: Preset, localTime?: string) {
      const { rows: [row] } = await db.query<{ outcome: 'ok' | 'missing' | 'closed' | 'past' }>(
        `WITH local_time AS (SELECT now() AT TIME ZONE 'Africa/Cairo' AS local_now)
         SELECT snooze_desk_ticket($1, CASE $3
            WHEN 'hour' THEN now() + interval '1 hour'
            WHEN 'evening' THEN
              (date_trunc('day', local_now) + interval '20 hours' +
                CASE WHEN local_now::time >= '20:00'::time THEN interval '1 day' ELSE interval '0' END)
              AT TIME ZONE 'Africa/Cairo'
            WHEN 'morning' THEN (date_trunc('day', local_now) + interval '1 day 9 hours') AT TIME ZONE 'Africa/Cairo'
            ELSE $4::timestamp AT TIME ZONE 'Africa/Cairo' END, $2) AS outcome FROM local_time`,
        [id, actor, preset, localTime ?? null],
      );
      return row.outcome;
    },
    async unsnooze(id: number, actor: number) {
      const { rows } = await db.query(
        "SELECT wake_desk_ticket(id, 'manual', $2, NULL) FROM inbox_tickets WHERE id = $1", [id, actor],
      );
      return rows.length > 0;
    },
    async wakeDue(now = new Date()) {
      const { rows } = await db.query<{ id: number }>(
        `WITH due AS MATERIALIZED (
           SELECT ticket_id AS id FROM ticket_desk_state WHERE snoozed_until <= $1
           ORDER BY snoozed_until, ticket_id LIMIT 200 FOR UPDATE SKIP LOCKED
         ), awakened AS MATERIALIZED (
           SELECT id, wake_desk_ticket(id, 'timer', NULL, $1) AS changed FROM due
         ) SELECT id FROM awakened WHERE changed`, [now.toISOString()],
      );
      return rows.map(row => row.id);
    },
    async claimWakePush() {
      const { rows } = await db.query<{ id: number }>(
        `WITH next AS (
           SELECT id FROM snooze_notifications WHERE NOT push_claimed ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED
         ) UPDATE snooze_notifications n SET push_claimed = true FROM next
           WHERE n.id = next.id RETURNING n.id`,
      );
      return rows.map(row => row.id);
    },
    async markUnread(id: number) {
      const { rows } = await db.query(
        `INSERT INTO ticket_desk_state (ticket_id, marked_unread)
         SELECT id, true FROM inbox_tickets WHERE id = $1
         ON CONFLICT (ticket_id) DO UPDATE SET marked_unread = true RETURNING ticket_id`, [id],
      );
      return rows.length > 0;
    },
    async saveFolder(user: number, name: string, shared: boolean, filters: InboxRefinements, id?: number) {
      const values = [user, name, shared, JSON.stringify(filters)];
      const { rows: [row] } = id
        ? await db.query(
          `UPDATE inbox_folders SET name = $2, shared = $3, filters = $4
           WHERE id = $5 AND creator_id = $1 AND NOT EXISTS (
             SELECT 1 FROM inbox_folders WHERE creator_id = $1 AND name = $2 AND id <> $5
           ) RETURNING id`, [...values, id],
        )
        : await db.query(`INSERT INTO inbox_folders (creator_id, name, shared, filters)
          VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`, values);
      return row;
    },
    async deleteFolder(user: number, id: number) {
      return (await db.query('DELETE FROM inbox_folders WHERE creator_id = $1 AND id = $2 RETURNING id', [user, id])).rows.length > 0;
    },
    async folders(user: number) {
      return (await db.query(
        `SELECT f.id, f.name, f.shared, f.filters, f.creator_id, u.display_name AS creator_name,
           (SELECT count(*)::integer FROM desk_inbox_tickets t WHERE matching_inbox_filters(t, f.filters, $1)) AS count
         FROM inbox_folders f JOIN staff_users u ON u.id = f.creator_id
         WHERE f.creator_id = $1 OR f.shared ORDER BY (f.creator_id = $1) DESC, f.name, f.id`, [user],
      )).rows;
    },
    async channelReceipt(channel: string, message: string, level: number) {
      const { rows } = await db.query(
        `INSERT INTO outgoing_receipts (channel_id, whatsapp_message_id, level) VALUES ($1, $2, $3)
         ON CONFLICT (channel_id, whatsapp_message_id) DO UPDATE SET level = EXCLUDED.level
         WHERE outgoing_receipts.level < EXCLUDED.level RETURNING level`, [channel, message, level],
      );
      return rows.length > 0;
    },
  };
}
