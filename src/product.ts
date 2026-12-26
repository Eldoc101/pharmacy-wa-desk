import type { Database, DatabaseQuery, Stage } from './db.js';
import { searchCategories } from './conversation.js';
import type { Density, InboxRefinements, SearchCategory, SearchState } from './conversation.js';
import { shortageTimeline } from './shortages.js';

export const notificationKeys = ['mine', 'unowned', 'mention', 'task', 'handover', 'snooze', 'sound'] as const;
export type NotificationSettings = Record<typeof notificationKeys[number], boolean>;
export const online = (alias: string) =>
  `NOT ${alias}.manual_away AND COALESCE(${alias}.last_activity_at > now() - interval '10 minutes', false)`;

export function withContactTags<T>(db: Database, update: (tx: DatabaseQuery) => Promise<T>) {
  return db.transaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(821593107)');
    return update(tx);
  });
}

const ticketAddress = '(t.channel_id, t.customer_wa_id) = (c.channel_id, c.wa_id)';
const messageAddress = '(m.channel_id, m.customer_wa_id) = (c.channel_id, c.wa_id)';
const contactName = `COALESCE(p.name, (SELECT c.whatsapp_name FROM customers c
  WHERE c.contact_id = p.id AND c.whatsapp_name IS NOT NULL ORDER BY c.channel_id, c.wa_id LIMIT 1))`;
const contactFields = `p.id, p.mobile, p.notes, p.tags, p.blocked, p.created_at, ${contactName} AS name,
  (SELECT a.avatar_version FROM contact_avatars a WHERE a.contact_id = p.id) AS avatar_version,
  (SELECT max(m.timestamp) FROM customers c JOIN messages m ON ${messageAddress}
   WHERE c.contact_id = p.id) AS last_message,
  (SELECT max(m.timestamp) FROM customers c JOIN messages m ON ${messageAddress}
   WHERE c.contact_id = p.id AND m.direction = 'incoming') AS last_incoming,
  (SELECT t.id FROM customers c JOIN tickets t ON ${ticketAddress}
   WHERE c.contact_id = p.id AND t.stage <> 'done' ORDER BY t.activity_at DESC, t.id DESC LIMIT 1) AS open_ticket`;
const contactFilters = `($1 = '' OR strpos(lower(COALESCE(name, '')), lower($1)) > 0
                             OR strpos(COALESCE(mobile, ''), COALESCE(contact_phone($1), $1)) > 0
                             OR EXISTS (SELECT 1 FROM contact_mobile_aliases a WHERE a.contact_id = cards.id
                               AND strpos(a.mobile, COALESCE(contact_phone($1), $1)) > 0))
  AND ($2::text IS NULL OR $2 = ANY(tags))`;
const segments = {
  all: 'true',
  new: "created_at >= now() - interval '7 days'",
  inactive: "COALESCE(last_incoming, created_at) < now() - interval '30 days'",
  open: 'open_ticket IS NOT NULL',
  tagged: "cardinality(tags) > 0 AND ($2::text IS NULL OR $2 = ANY(tags))",
  blocked: 'blocked',
} as const;
export type Segment = keyof typeof segments;
export const contactSegments = Object.keys(segments) as Segment[];

export interface InboxFilters {
  folder?: string;
  q?: string;
  oldest?: boolean;
  date?: string;
  metric?: 'opened' | 'closed';
  filters?: InboxRefinements;
}

const closingDates = `SELECT a.ticket_id, a.created_at AS stamp FROM ticket_actions a
    WHERE a.kind = 'stage' AND a.detail = 'done'
    UNION ALL
    SELECT t.id, t.closed_at FROM tickets t WHERE t.closed_at IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM ticket_actions a WHERE a.ticket_id = t.id AND a.kind = 'stage' AND a.detail = 'done')`;
const folderMatch = `CASE $2
  WHEN 'all' THEN true
  WHEN 'mine' THEN t.owner_id = $1
  WHEN 'owned' THEN t.owner_id IS NOT NULL
  WHEN 'unowned' THEN t.owner_id IS NULL
  WHEN 'unreplied' THEN t.unreplied
  WHEN 'snoozed' THEN t.snoozed_until IS NOT NULL
  ELSE $2 = 'stage:' || t.stage OR $2 = 'channel:' || t.channel_id
    OR (t.stage <> 'done' AND $2 = 'owner:' || t.owner_id) OR f.id IS NOT NULL END`;
const ticketCounts = `count(*) FILTER (WHERE snoozed_until IS NULL)::integer AS all,
  count(*) FILTER (WHERE snoozed_until IS NULL AND owner_id = $1)::integer AS mine,
  count(*) FILTER (WHERE snoozed_until IS NULL AND owner_id IS NULL)::integer AS unowned,
  count(*) FILTER (WHERE snoozed_until IS NULL AND owner_id IS NOT NULL)::integer AS owned,
  count(*) FILTER (WHERE snoozed_until IS NULL AND unreplied)::integer AS unreplied,
  count(*) FILTER (WHERE snoozed_until IS NULL AND stage = 'reception')::integer AS reception,
  count(*) FILTER (WHERE snoozed_until IS NULL AND stage = 'preparing')::integer AS preparing,
  count(*) FILTER (WHERE snoozed_until IS NULL AND stage = 'done')::integer AS done,
  count(*) FILTER (WHERE snoozed_until IS NOT NULL)::integer AS snoozed`;

interface ContactInput {
  name: string;
  mobile: string | null;
  notes: string;
  tags: string[];
  blocked?: boolean;
}

export function productStore(db: Database) {
  return {
    async inbox(user: number, { folder = 'all', q = '', oldest = false, date, metric, filters = {} }: InboxFilters = {}) {
      const order = oldest ? 'ASC' : 'DESC';
      const [listing, totals, channels] = await Promise.all([
        db.query(
          `SELECT t.*, a.avatar_version FROM desk_inbox_tickets t
            LEFT JOIN contact_avatars a ON a.contact_id = t.contact_id
            LEFT JOIN inbox_folders f
            ON $2 = 'custom:' || f.id AND (f.creator_id = $1 OR f.shared)
            WHERE (${folderMatch}) AND matching_inbox_filters(t,
              CASE WHEN $2 = 'snoozed' THEN $6::jsonb || '{"snoozed":"snoozed"}'::jsonb
                   ELSE COALESCE(f.filters, '{}'::jsonb) || $6::jsonb END, $1) AND
            ($3 = '' OR strpos(lower(COALESCE(t.name, '')), lower($3)) > 0
              OR strpos(t.customer_wa_id, $3) > 0
              OR strpos(COALESCE(t.mobile, ''), COALESCE(contact_phone($3), $3)) > 0 OR EXISTS
              (SELECT 1 FROM contact_mobile_aliases a WHERE a.contact_id = t.contact_id
                AND strpos(a.mobile, COALESCE(contact_phone($3), $3)) > 0) OR EXISTS
              (SELECT 1 FROM messages m WHERE m.ticket_id = t.id AND strpos(lower(COALESCE(m.text, '')), lower($3)) > 0))
            AND ($4::date IS NULL OR
              CASE WHEN $5 = 'opened' THEN (t.opened_at AT TIME ZONE 'Africa/Cairo')::date = $4
              ELSE EXISTS (SELECT 1 FROM (${closingDates}) AS closed WHERE closed.ticket_id = t.id
                 AND (closed.stamp AT TIME ZONE 'Africa/Cairo')::date = $4) END)
            ORDER BY t.activity_at ${order}, t.id ${order}`, [user, folder, q, date ?? null, metric ?? null, JSON.stringify(filters)],
        ),
        db.query(`SELECT ${ticketCounts} FROM desk_inbox_tickets`, [user]),
        db.query('SELECT channel_id, count(*)::integer AS count FROM desk_inbox_tickets WHERE snoozed_until IS NULL GROUP BY channel_id'),
      ]);
      return { tickets: listing.rows, counts: totals.rows[0], channel_counts: channels.rows };
    },
    async contacts(q: string, tag: string | null, segment: Segment) {
      const { rows: [result] } = await db.query(
        `WITH cards AS (SELECT ${contactFields} FROM contacts p), filtered AS (
           SELECT * FROM cards WHERE ${contactFilters}
         ) SELECT
           COALESCE((SELECT json_agg(row ORDER BY row.last_message DESC NULLS LAST, row.id DESC)
            FROM (SELECT * FROM filtered WHERE ${segments[segment]}) row), '[]') AS contacts,
           json_build_object(${contactSegments.map(key =>
             `'${key}', count(*) FILTER (WHERE ${segments[key]})::integer`).join(', ')}) AS counts
         FROM filtered`, [q, tag],
      );
      return result;
    },
    async contact(id: number) {
      const { rows: [profile] } = await db.query(
        `WITH linked_tickets AS (
           SELECT t.id, t.stage, t.channel_id, t.opened_at, t.closed_at, t.activity_at, u.display_name AS owner_name
           FROM customers c JOIN tickets t ON ${ticketAddress} LEFT JOIN staff_users u ON u.id = t.owner_id
           WHERE c.contact_id = $1
         ), linked_cards AS (
           SELECT s.*, (SELECT json_agg(i ORDER BY i.id) FROM shortage_items i WHERE i.card_id = s.id) AS items
           FROM shortage_cards s WHERE s.contact_id = $1 OR s.ticket_id IN (SELECT id FROM linked_tickets) OR
             EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = s.id
                     AND i.source_ticket_id IN (SELECT id FROM linked_tickets)) OR
             (s.contact_id IS NULL AND s.ticket_id IS NULL AND EXISTS (
                 SELECT 1 FROM contacts d WHERE d.id = $1 AND contact_phone(s.mobile) = d.mobile))
         ) SELECT ${contactFields}, ${shortageTimeline},
           COALESCE((SELECT json_agg(a ORDER BY a.channel_id, a.wa_id) FROM (
             SELECT c.channel_id, c.wa_id, contact_phone(c.wa_id) AS mobile, max(m.timestamp) AS last_incoming
             FROM customers c JOIN messages m ON ${messageAddress}
             WHERE c.contact_id = p.id AND m.direction = 'incoming' GROUP BY c.channel_id, c.wa_id
           ) a), '[]') AS channels,
           ARRAY(SELECT a.mobile FROM contact_mobile_aliases a WHERE a.contact_id = p.id
                 AND a.mobile IS DISTINCT FROM p.mobile ORDER BY a.mobile) AS other_mobiles,
           COALESCE((SELECT json_agg(t ORDER BY activity_at DESC, id DESC) FROM linked_tickets t), '[]') AS tickets,
           COALESCE((SELECT json_agg(t ORDER BY t.created_at DESC, t.id DESC) FROM tasks t
            WHERE t.ticket_id IN (SELECT id FROM linked_tickets)), '[]') AS tasks,
           COALESCE((SELECT json_agg(s ORDER BY s.created_at DESC, s.id DESC) FROM linked_cards s), '[]') AS shortages,
           COALESCE((SELECT json_agg(a ORDER BY a.created_at DESC, a.id DESC) FROM (
              SELECT a.id, a.created_at, a.kind, a.detail, a.closing_category, a.closing_note, a.system_actor,
                     a.ticket_id, u.display_name AS actor_name
              FROM ticket_actions a LEFT JOIN staff_users u ON u.id = a.actor_id
              WHERE a.ticket_id IN (SELECT id FROM linked_tickets)
              UNION ALL
              SELECT a.id, a.created_at, a.kind, a.detail, NULL, NULL, false, NULL, u.display_name
              FROM contact_actions a JOIN staff_users u ON u.id = a.actor_id WHERE a.contact_id = $1
           ) a), '[]') AS history
         FROM contacts p WHERE p.id = $1`, [id],
      );
      return profile;
    },
    async addContact(contact: ContactInput, actor: number) {
      const { rows: [row] } = await db.query(
        `WITH lock_phone AS (SELECT pg_advisory_xact_lock(hashtext('contact:' || $2))), inserted AS (
           INSERT INTO contacts (name, mobile, notes, tags, blocked, manual)
           SELECT $1, $2, $3, $4, $5, true FROM lock_phone RETURNING id
         ), audit AS (
           INSERT INTO contact_actions (contact_id, actor_id, kind) SELECT id, $6, 'create' FROM inserted
         ) SELECT id FROM inserted`, [contact.name, contact.mobile, contact.notes, contact.tags, contact.blocked ?? false, actor],
      );
      return row;
    },
    async editContact(id: number, name: string, notes: string, tags: string[], actor: number) {
      const { rows: [row] } = await withContactTags(db, tx => tx.query<{ present: boolean; edited: boolean }>(
        `WITH current AS (
           SELECT id, tags FROM contacts WHERE id = $1 FOR UPDATE
         ), edited AS (
           UPDATE contacts p SET name = NULLIF($2, ''), notes = $3, tags = $4
           FROM current c WHERE p.id = c.id AND NOT EXISTS (
               SELECT 1 FROM unnest($4::text[]) AS tag(name)
               WHERE NOT EXISTS (SELECT 1 FROM contact_tags WHERE name = tag.name))
           RETURNING p.id
         ), audit AS (
           INSERT INTO contact_actions (contact_id, actor_id, kind) SELECT id, $5, 'edit' FROM edited
         ) SELECT EXISTS (SELECT 1 FROM current) AS present, EXISTS (SELECT 1 FROM edited) AS edited`,
        [id, name, notes, tags, actor],
      ));
      return row.edited ? 'ok' : row.present ? 'invalid_tags' : 'missing';
    },
    async block(id: number, blocked: boolean, actor: number) {
      const { rows } = await db.query(
        `WITH edited AS (UPDATE contacts SET blocked = $2 WHERE id = $1 RETURNING id)
         INSERT INTO contact_actions (contact_id, actor_id, kind)
         SELECT id, $3, CASE WHEN $2 THEN 'block' ELSE 'unblock' END FROM edited RETURNING id`, [id, blocked, actor],
      );
      return Boolean(rows.length);
    },
    async duplicates(id?: number) {
      const { rows } = await db.query(
        `WITH cards AS (SELECT id, lower(btrim(${contactName})) AS normalized_name, ${contactName} AS name, mobile
          FROM contacts p WHERE p.mobile IS NOT NULL)
         SELECT a.id, a.name, a.mobile, b.id AS other_id, b.name AS other_name, b.mobile AS other_mobile
         FROM cards a JOIN cards b ON a.id < b.id AND (
           a.mobile = b.mobile OR (a.normalized_name = b.normalized_name AND a.normalized_name <> ''
             AND length(a.mobile) = length(b.mobile) AND (SELECT count(*) FROM generate_series(1, length(a.mobile)) i
               WHERE substr(a.mobile, i, 1) <> substr(b.mobile, i, 1)) = 1))
         WHERE $1::integer IS NULL OR $1 IN (a.id, b.id) ORDER BY a.id, b.id LIMIT 100`, [id ?? null],
      );
      return rows;
    },
    async merge(keep: number, remove: number, actor: number) {
      const { rows: [row] } = await withContactTags(db, tx => tx.query<{ merged: boolean }>(
        'SELECT merge_contacts($1, $2, $3) AS merged', [keep, remove, actor],
      ));
      return row.merged;
    },
    async tags() {
      return (await db.query('SELECT id, name, colour FROM contact_tags ORDER BY name, id')).rows;
    },
    async saveTag(name: string, colour: string, id?: number) {
      return withContactTags(db, async tx => {
        if (!id) return (await tx.query(
          'INSERT INTO contact_tags (name, colour) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id', [name, colour],
        )).rows[0];
        return (await tx.query(
          `WITH old AS (SELECT name FROM contact_tags WHERE id = $3 FOR UPDATE),
           renamed AS (UPDATE contact_tags SET name = $1, colour = $2 WHERE id = $3
             AND NOT EXISTS (SELECT 1 FROM contact_tags WHERE id <> $3 AND name = $1) RETURNING id),
           assigned AS (UPDATE contacts SET tags = array_replace(tags, old.name, $1) FROM old, renamed
             WHERE old.name = ANY(tags) AND old.name <> $1)
           SELECT id FROM renamed`, [name, colour, id],
        )).rows[0];
      });
    },
    async deleteTag(id: number) {
      const { rows } = await withContactTags(db, tx => tx.query(
        `WITH removed AS (DELETE FROM contact_tags WHERE id = $1 RETURNING name, id),
         assigned AS (UPDATE contacts SET tags = array_remove(tags, removed.name) FROM removed WHERE removed.name = ANY(tags))
         SELECT id FROM removed`, [id],
      ));
      return Boolean(rows.length);
    },
    async importContacts(items: ContactInput[], actor: number) {
      const { rows: [result] } = await withContactTags(db, tx => tx.query(
        `WITH input AS (SELECT * FROM jsonb_to_recordset($1::jsonb)
           AS x(name text, mobile text, notes text, tags text[], blocked boolean)), managed AS (
           INSERT INTO contact_tags (name) SELECT DISTINCT unnest(tags) FROM input ON CONFLICT DO NOTHING
         ), inserted AS (
           INSERT INTO contacts (name, mobile, notes, tags, blocked, manual)
           SELECT nullif(name, ''), mobile, notes, tags, blocked, true FROM input RETURNING id
         ), audit AS (
           INSERT INTO contact_actions (contact_id, actor_id, kind) SELECT id, $2, 'import' FROM inserted
         ) SELECT count(*)::integer AS imported FROM inserted`, [JSON.stringify(items), actor],
      ));
      return result;
    },
    async exportContacts() {
      return (await db.query<ContactInput>(`SELECT ${contactName} AS name, mobile, notes, tags, blocked FROM contacts p ORDER BY id`)).rows;
    },
    async categories(all = false) {
      return (await db.query('SELECT id, name, active, system FROM closing_categories WHERE $1 OR (active AND NOT system) ORDER BY id', [all])).rows;
    },
    async saveCategory(name: string, active: boolean, id?: number) {
      const { rows: [row] } = id
        ? await db.query(`UPDATE closing_categories SET name = $1, active = $2 WHERE id = $3 AND NOT system
                          AND NOT EXISTS (SELECT 1 FROM closing_categories WHERE id <> $3 AND name = $1) RETURNING id`, [name, active, id])
        : await db.query('INSERT INTO closing_categories (name, active) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id', [name, active]);
      return row;
    },
    async move(id: number, stage: Stage, actor: number, category: number | null, note: string, legacy = false) {
      const { rows: [row] } = await db.query<{ outcome: string }>(
        `SELECT product_move_ticket($1, $2, $3,
            COALESCE($4, (SELECT id FROM closing_categories WHERE $6 AND active AND NOT system
                          ORDER BY (name = 'أخرى') DESC, id LIMIT 1)), $5) AS outcome`,
        [id, stage, actor, category, note, legacy],
      );
      return row.outcome;
    },
    async settings() {
      return (await db.query('SELECT auto_close_days, require_admin_totp FROM desk_settings')).rows[0];
    },
    async autoCloseSetting(days: number | null) {
      await db.query('UPDATE desk_settings SET auto_close_days = $1', [days]);
    },
    async autoClose(now = new Date()) {
      const { rows } = await db.query(
        `WITH settings AS MATERIALIZED (
           SELECT $1::timestamptz - make_interval(days => auto_close_days) AS cutoff
           FROM desk_settings WHERE auto_close_days IS NOT NULL FOR SHARE
         ), candidates AS MATERIALIZED (
          SELECT t.id, s.cutoff FROM settings s CROSS JOIN desk_inbox_tickets t
          WHERE t.stage <> 'done' AND t.snoozed_until IS NULL
            AND COALESCE(t.last_customer_message_at, t.opened_at) <= s.cutoff
           ORDER BY t.contact_id, t.id LIMIT 200
         ), closed AS MATERIALIZED (
           SELECT id, product_move_ticket(id, 'done', NULL,
             (SELECT id FROM closing_categories WHERE system), '', cutoff) AS outcome FROM candidates
         ) SELECT id FROM closed WHERE outcome = 'ok'`, [now.toISOString()],
      );
      return rows.map(row => row.id as number);
    },
    async profile(id: number) {
      return (await db.query(
        `SELECT u.id, u.username, u.display_name, u.default_view, u.notification_settings, u.density, u.search_state, (${online('u')}) AS online,
                u.manual_away, u.totp_secret IS NOT NULL AS totp_enabled,
                (u.role = 'admin' AND s.require_admin_totp) AS totp_required, u.role
         FROM staff_users u CROSS JOIN desk_settings s WHERE u.id = $1`, [id],
      )).rows[0];
    },
    async activity(id: number, away?: boolean) {
      const { rows } = await db.query(
        `UPDATE staff_users u SET last_activity_at = now(), manual_away = COALESCE($2, manual_away)
         WHERE id = $1 AND ($2::boolean IS NOT NULL OR
           (NOT manual_away AND COALESCE(last_activity_at < now() - interval '30 seconds', true)))
         RETURNING id`, [id, away ?? null],
      );
      return Boolean(rows.length);
    },
    async preferences(id: number, view: 'board' | 'inbox' | null | undefined, notifications: Partial<NotificationSettings>,
      density?: Density, search?: SearchState) {
      await db.query(
        `UPDATE staff_users SET default_view = CASE WHEN $4 THEN $2 ELSE default_view END,
            notification_settings = notification_settings || $3::jsonb, density = COALESCE($5, density),
            search_state = search_state || $6::jsonb WHERE id = $1`,
        [id, view ?? null, JSON.stringify(notifications), view !== undefined, density ?? null, JSON.stringify(search ?? {})],
      );
    },
    async dashboard(user: number) {
      const [totals, team, series, work] = await Promise.all([
        db.query(`SELECT ${ticketCounts} FROM desk_inbox_tickets`, [user]),
        db.query(`SELECT u.id, u.display_name, (${online('u')}) AS online, count(t.id)::integer AS open
          FROM staff_users u LEFT JOIN desk_inbox_tickets t ON t.owner_id = u.id AND t.stage <> 'done' AND t.snoozed_until IS NULL
          WHERE u.active GROUP BY u.id ORDER BY u.display_name, u.id`),
        db.query(`WITH days AS (
          SELECT (now() AT TIME ZONE 'Africa/Cairo')::date - offset_day AS date FROM generate_series(0, 13) offset_day
        ), opened AS (
          SELECT (opened_at AT TIME ZONE 'Africa/Cairo')::date AS date, count(*)::integer AS n FROM desk_inbox_tickets
          WHERE snoozed_until IS NULL GROUP BY 1
        ), closed AS (
          SELECT (stamp AT TIME ZONE 'Africa/Cairo')::date AS date, count(DISTINCT ticket_id)::integer AS n
          FROM (${closingDates}) events JOIN desk_inbox_tickets t ON t.id = events.ticket_id
          WHERE t.snoozed_until IS NULL GROUP BY 1
        ) SELECT days.date::text AS date, COALESCE(opened.n, 0) AS opened, COALESCE(closed.n, 0) AS closed
          FROM days LEFT JOIN opened USING (date) LEFT JOIN closed USING (date) ORDER BY days.date`),
        db.query(`SELECT (SELECT count(*)::integer FROM tasks WHERE done_at IS NULL AND due_at < now()) AS overdue,
            (SELECT count(*)::integer FROM shortage_card_progress WHERE is_open) AS shortages,
            (SELECT count(*)::integer FROM shortage_card_progress WHERE awaiting_notice) AS shortages_awaiting_notice,
          (SELECT row_to_json(h) FROM (SELECT h.id, h.note, h.created_at, u.display_name AS author
            FROM handovers h JOIN staff_users u ON u.id = h.created_by ORDER BY h.created_at DESC, h.id DESC LIMIT 1) h) AS handover`),
      ]);
      return { counts: totals.rows[0], team: team.rows, series: series.rows, ...work.rows[0] };
    },
    async search(q: string, categories: readonly SearchCategory[] = searchCategories) {
      const { rows } = await db.query(
        `WITH matches AS (
         (SELECT 'contact' AS kind, p.id, COALESCE(${contactName}, p.mobile, 'عميل') AS title,
           NULL::integer AS ticket_id, p.id AS contact_id, COALESCE(${contactName}, p.mobile) AS avatar_name FROM contacts p
           WHERE 'contact' = ANY($2::text[]) AND (strpos(lower(COALESCE(${contactName}, '')), lower($1)) > 0
              OR strpos(COALESCE(p.mobile, ''), COALESCE(contact_phone($1), $1)) > 0
              OR EXISTS (SELECT 1 FROM contact_mobile_aliases a WHERE a.contact_id = p.id
                AND strpos(a.mobile, COALESCE(contact_phone($1), $1)) > 0)) ORDER BY p.id DESC LIMIT 8)
         UNION ALL
         (SELECT 'ticket', t.id, COALESCE(t.name, t.customer_wa_id), t.id, t.contact_id, t.name FROM inbox_tickets t
           WHERE 'ticket' = ANY($2) AND
             (strpos(lower(COALESCE(t.name, '')), lower($1)) > 0 OR strpos(t.customer_wa_id, $1) > 0 OR
             EXISTS (SELECT 1 FROM messages m WHERE m.ticket_id = t.id AND strpos(lower(COALESCE(m.text, '')), lower($1)) > 0))
           ORDER BY t.activity_at DESC LIMIT 8)
         UNION ALL
         (SELECT 'message', m.id, left(m.text, 180), t.id, t.contact_id, t.name FROM messages m JOIN inbox_tickets t ON t.id = m.ticket_id
           WHERE 'message' = ANY($2) AND strpos(lower(m.text), lower($1)) > 0
           ORDER BY m.timestamp DESC, m.id DESC LIMIT 8)
         UNION ALL
         (SELECT 'task', id, title, NULL, NULL, NULL FROM tasks WHERE 'task' = ANY($2)
           AND strpos(lower(title || ' ' || notes), lower($1)) > 0 ORDER BY id DESC LIMIT 8)
         UNION ALL
         (SELECT 'shortage', s.id, COALESCE(s.customer_name, 'كارت نواقص'), NULL, NULL, NULL FROM shortage_cards s
           WHERE 'shortage' = ANY($2) AND
             (strpos(lower(COALESCE(s.customer_name, '') || ' ' || COALESCE(s.mobile, '')), lower($1)) > 0
             OR EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = s.id AND strpos(lower(i.text), lower($1)) > 0))
           ORDER BY s.id DESC LIMIT 8)
         ) SELECT matches.*, a.avatar_version FROM matches
           LEFT JOIN contact_avatars a ON a.contact_id = matches.contact_id`, [q, categories],
      );
      return rows;
    },
  };
}

export function normalizeMobile(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 40) return null;
  const numerals = '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹';
  let digits = raw.trim().replace(/[٠-٩۰-۹]/g, char => String(numerals.indexOf(char) % 10)).replace(/[+() .-]/g, '');
  if (/^01[0125]\d{8}$/.test(digits)) digits = '2' + digits;
  else if (digits.startsWith('00')) digits = digits.slice(2);
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

const csvColumns = ['name', 'mobile', 'notes', 'tags', 'blocked'];
const spreadsheetPrefix = /^['=+@\-\t\r\n]/;
export function contactCsv(items: ContactInput[]) {
  const quote = (value: string) => '"' + (spreadsheetPrefix.test(value) ? "'" : '') + value.replaceAll('"', '""') + '"';
  return '\uFEFF' + [csvColumns.join(','), ...items.map(row =>
    [row.name ?? '', row.mobile ?? '', row.notes, JSON.stringify(row.tags), String(Boolean(row.blocked))].map(quote).join(','),
  )].join('\r\n') + '\r\n';
}

export function parseContactCsv(csv: string): ContactInput[] | undefined {
  const records: string[][] = [];
  let row: string[] = [];
  let value = '';
  let state: 'start' | 'plain' | 'quoted' | 'end' = 'start';
  const source = csv.replace(/^\uFEFF/, '');
  for (let i = 0; i <= source.length; i++) {
    const char = source[i];
    if (state === 'quoted') {
      if (char === undefined) return;
      if (char !== '"') value += char;
      else if (source[i + 1] === '"') { value += '"'; i++; }
      else state = 'end';
    } else if (char === ',' || char === '\r' || char === '\n' || char === undefined) {
      row.push(value);
      value = '';
      state = 'start';
      if (char === ',') continue;
      if (row.some(field => field !== '')) records.push(row);
      row = [];
      if (records.length > 2001) return;
      if (char === '\r' && source[i + 1] === '\n') i++;
    } else if (char === '"' && state === 'start') state = 'quoted';
    else if (state === 'end' || char === '"') return;
    else { value += char; state = 'plain'; }
  }
  const header = records.shift()?.map(field => field.trim().toLowerCase());
  if (!header?.includes('name') || !header.includes('mobile') || new Set(header).size !== header.length) return;
  const items: ContactInput[] = [];
  for (const fields of records) {
    if (fields.length !== header.length) return;
    const data = Object.fromEntries(header.map((key, index) => {
      const field = fields[index];
      return [key, field.startsWith("'") && spreadsheetPrefix.test(field.slice(1)) ? field.slice(1) : field];
    }));
    const name = data.name.trim();
    const mobile = normalizeMobile(data.mobile);
    const notes = data.notes ?? '';
    let tags: unknown;
    try { tags = data.tags ? JSON.parse(data.tags) : []; } catch { return; }
    if (name.length > 120 || (data.mobile.trim() && !mobile) ||
        [name, notes].some(field => field.includes('\0')) || !validTags(tags) ||
        (data.blocked && !['true', 'false'].includes(data.blocked))) return;
    items.push({ name, mobile, notes, tags: [...new Set(tags)], blocked: data.blocked === 'true' });
  }
  return items;
}

export function validTags(tags: unknown): tags is string[] {
  return Array.isArray(tags) && tags.length <= 200 &&
    tags.every(tag => typeof tag === 'string' && Boolean(tag.trim()) && tag.length <= 32 && !tag.includes('\0'));
}
