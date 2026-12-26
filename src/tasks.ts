import type { User } from './accounts.js';
import type { Database } from './db.js';

export const taskFilters = ['mine', 'all', 'overdue', 'unowned', 'done'] as const;
type TaskFilter = typeof taskFilters[number];
type TaskAction = 'edit' | 'assign' | 'complete' | 'reopen' | 'delete';
export interface TaskFields {
  title?: string;
  notes?: string;
  owner?: number | null;
  due?: string | null;
}

const cairo = "'Africa/Cairo'";
const today = `date_trunc('day', now(), ${cairo})`;
const tomorrow = `((${today} AT TIME ZONE ${cairo}) + interval '1 day') AT TIME ZONE ${cairo}`;
const overdue = 't.done_at IS NULL AND t.due_at < now()';
const taskOrder = `(${overdue} AND t.due_at IS NOT NULL) DESC, t.due_at NULLS LAST, t.created_at DESC, t.id DESC`;
const taskColumns = `t.id, t.title, t.notes, t.ticket_id, t.owner_id, u.display_name AS owner_name,
  t.due_at, to_char(t.due_at AT TIME ZONE ${cairo}, 'YYYY-MM-DD"T"HH24:MI') AS due_local,
  t.created_by, t.created_at, t.done_by, t.done_at,
  CASE WHEN t.done_at IS NULL THEN 'open' ELSE 'done' END AS status,
  COALESCE(${overdue}, false) AS overdue`;
const ticketTitle = `COALESCE(p.name, c.whatsapp_name, 'تذكرة ' || t.id)`;
const fromTicket = `SELECT
    left(COALESCE(NULLIF(btrim(regexp_replace(m.text, '[[:space:]]+', ' ', 'g')), ''),
                  CASE WHEN m.id IS NOT NULL THEN 'رسالة من ' || ${ticketTitle} ELSE ${ticketTitle} END), 180) AS title,
    COALESCE(u.id, $3::integer) AS owner_id
  FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
  JOIN contacts p ON p.id = c.contact_id
  LEFT JOIN staff_users u ON u.id = t.owner_id AND u.active
  LEFT JOIN messages m ON m.id = $2 AND (m.ticket_id = t.id OR
    (m.ticket_id IS NULL AND (m.channel_id, m.customer_wa_id) = (t.channel_id, t.customer_wa_id)))
  WHERE t.id = $1 AND ($2::integer IS NULL OR m.id IS NOT NULL)`;
const snapshot = `SELECT jsonb_build_object(
    'tickets', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'title', ${ticketTitle}) ORDER BY t.id)
      FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
      JOIN contacts p ON p.id = c.contact_id
      WHERE t.stage = 'preparing' AND NOT p.blocked AND NOT EXISTS (
        SELECT 1 FROM ticket_desk_state s WHERE s.ticket_id = t.id AND s.snoozed_until IS NOT NULL)), '[]'::jsonb),
    'overdue', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title) ORDER BY t.due_at, t.id)
      FROM tasks t WHERE ${overdue}), '[]'::jsonb),
    'today', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title) ORDER BY t.due_at, t.id)
      FROM tasks t WHERE t.done_at IS NULL AND t.due_at >= ${today} AND t.due_at < (${tomorrow})), '[]'::jsonb)
  ) AS snapshot`;

export function taskStore(db: Database) {
  async function list(where: string, params: unknown[], order = taskOrder) {
    return (await db.query(
      `SELECT ${taskColumns} FROM tasks t LEFT JOIN staff_users u ON u.id = t.owner_id
       WHERE ${where} ORDER BY ${order}`, params,
    )).rows;
  }

  async function claimReminders(now = new Date()) {
    const { rows } = await db.query<{ id: number; user_id: number }>(
      `WITH due AS (
         UPDATE tasks t SET reminder_sent = true WHERE t.done_at IS NULL AND NOT t.reminder_sent
           AND t.due_at <= $1 AND EXISTS (SELECT 1 FROM staff_users u WHERE u.id = t.owner_id AND u.active)
         RETURNING t.id, t.owner_id
       )
       INSERT INTO task_reminders (task_id, user_id)
       SELECT id, owner_id FROM due RETURNING id, user_id`, [now.toISOString()],
    );
    return rows;
  }

  return {
    claimReminders,
    list(filter: TaskFilter, user: number) {
      switch (filter) {
        case 'mine': return list('t.done_at IS NULL AND t.owner_id = $1', [user]);
        case 'all': return list('true', []);
        case 'overdue': return list(overdue, []);
        case 'unowned': return list('t.done_at IS NULL AND t.owner_id IS NULL', []);
        case 'done': return list('t.done_at IS NOT NULL', []);
      }
    },
    linked(ticket: number) {
      return list('t.ticket_id = $1', [ticket], `(t.done_at IS NOT NULL), ${taskOrder}`);
    },
    async get(id: number) {
      return (await list('t.id = $1', [id]))[0];
    },
    async defaults(ticket: number, message: number | null, actor: number) {
      return (await db.query(fromTicket, [ticket, message, actor])).rows[0];
    },
    async create(fields: TaskFields, actor: number, ticket: number | null, message: number | null) {
      const { rows: [result] } = await db.query(
        `WITH source AS (${fromTicket}), draft AS (
           SELECT COALESCE($4, source.title) AS title,
                  CASE WHEN $5 THEN $6::integer ELSE source.owner_id END AS owner_id
           FROM (SELECT 1) input LEFT JOIN source ON true
           WHERE $1::integer IS NULL OR source.title IS NOT NULL
         ), eligible AS (
           SELECT u.id FROM staff_users u JOIN draft d ON u.id = d.owner_id WHERE u.active FOR SHARE OF u
         ), added AS (
           INSERT INTO tasks (title, notes, owner_id, due_at, ticket_id, created_by)
           SELECT title, $7, owner_id, $8::timestamp AT TIME ZONE ${cairo}, $1, $3 FROM draft
           WHERE owner_id IS NULL OR EXISTS (SELECT 1 FROM eligible) RETURNING id
         ), audit AS (
           INSERT INTO work_actions (entity, entity_id, actor_id, kind)
           SELECT 'task', id, $3, 'create' FROM added
         )
         SELECT (SELECT id FROM added) AS id, EXISTS (SELECT 1 FROM draft) AS source_exists`,
        [ticket, message, actor, fields.title ?? null, fields.owner !== undefined, fields.owner ?? null,
          fields.notes ?? '', fields.due ?? null],
      );
      return result.id ? { id: result.id as number } : result.source_exists ? 'inactive' : 'missing';
    },
    async change(id: number, action: TaskAction, fields: TaskFields, actor: User) {
      const { rows: [result] } = await db.query<{ result: 'ok' | 'missing' | 'inactive' | 'forbidden' }>(
        `WITH prior AS (
           SELECT * FROM tasks WHERE id = $1 FOR UPDATE
         ), eligible AS (
           SELECT id FROM staff_users WHERE id = $7 AND active FOR SHARE
         ), target AS (
           SELECT p.*, COALESCE($4, p.title) AS next_title, COALESCE($5, p.notes) AS next_notes,
                  CASE WHEN $6 THEN $7::integer ELSE p.owner_id END AS next_owner,
                  CASE WHEN $8 THEN $9::timestamp AT TIME ZONE ${cairo} ELSE p.due_at END AS next_due,
                  (NOT $6 OR $7::integer IS NULL OR p.owner_id = $7 OR EXISTS (SELECT 1 FROM eligible))
                    IS TRUE AS allowed
           FROM prior p
         ), changed AS (
           UPDATE tasks t SET title = p.next_title, notes = p.next_notes, owner_id = p.next_owner,
             due_at = p.next_due, reminder_sent = p.reminder_sent AND p.due_at IS NOT DISTINCT FROM p.next_due,
             done_at = CASE $2 WHEN 'complete' THEN now() WHEN 'reopen' THEN NULL ELSE p.done_at END,
             done_by = CASE $2 WHEN 'complete' THEN $3::integer WHEN 'reopen' THEN NULL ELSE p.done_by END
           FROM target p WHERE t.id = p.id AND p.allowed AND
             CASE $2 WHEN 'complete' THEN p.done_at IS NULL WHEN 'reopen' THEN p.done_at IS NOT NULL
                     WHEN 'delete' THEN false WHEN 'assign' THEN p.owner_id IS DISTINCT FROM p.next_owner
                     ELSE (p.title, p.notes, p.owner_id, p.due_at)
                          IS DISTINCT FROM (p.next_title, p.next_notes, p.next_owner, p.next_due) END
           RETURNING t.id, p.owner_id IS DISTINCT FROM p.next_owner AS assigned,
             (p.title, p.notes, p.due_at) IS DISTINCT FROM (p.next_title, p.next_notes, p.next_due) AS edited
         ), removed AS (
           DELETE FROM tasks t USING prior p WHERE t.id = p.id AND $2 = 'delete'
             AND ($10 OR (p.created_by = $3 AND p.done_at IS NULL)) RETURNING t.id
         ), audit AS (
           INSERT INTO work_actions (entity, entity_id, actor_id, kind)
           SELECT 'task', id, $3, $2 FROM changed WHERE $2 IN ('complete', 'reopen') OR ($2 = 'edit' AND edited)
           UNION ALL SELECT 'task', id, $3, 'assign' FROM changed WHERE assigned
           UNION ALL SELECT 'task', id, $3, 'delete' FROM removed
         )
         SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM prior) THEN 'missing'
           WHEN $2 = 'delete' AND NOT EXISTS (SELECT 1 FROM removed) THEN 'forbidden'
           WHEN EXISTS (SELECT 1 FROM target WHERE NOT allowed) THEN 'inactive' ELSE 'ok' END AS result`,
        [id, action, actor.id, fields.title ?? null, fields.notes ?? null, fields.owner !== undefined,
          fields.owner ?? null, fields.due !== undefined, fields.due ?? null, actor.role === 'admin'],
      );
      return result.result;
    },
    async remind(now = new Date()) {
      return [...new Set((await claimReminders(now)).map(row => row.user_id))];
    },
    async day(user: number) {
      const [tickets, due, undated, handovers] = await Promise.all([
        db.query(`SELECT t.id, ${ticketTitle} AS title, t.stage FROM tickets t
          JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
          JOIN contacts p ON p.id = c.contact_id
          WHERE t.owner_id = $1 AND t.stage <> 'done' AND NOT p.blocked AND NOT EXISTS (
            SELECT 1 FROM ticket_desk_state s WHERE s.ticket_id = t.id AND s.snoozed_until IS NOT NULL)
          ORDER BY t.activity_at DESC, t.id DESC`, [user]),
        list(`t.owner_id = $1 AND t.done_at IS NULL AND t.due_at < (${tomorrow})`, [user]),
        list('t.owner_id = $1 AND t.done_at IS NULL AND t.due_at IS NULL', [user]),
        db.query(`SELECT h.*, u.display_name AS author FROM (SELECT * FROM handovers ORDER BY id DESC LIMIT 1) h
          JOIN staff_users u ON u.id = h.created_by WHERE h.created_by <> $1 AND NOT EXISTS (
            SELECT 1 FROM handover_acks a WHERE a.handover_id = h.id AND a.user_id = $1)`, [user]),
      ]);
      return { tickets: tickets.rows, due, undated, handover: handovers.rows[0] ?? null };
    },
    async snapshot() {
      return (await db.query(snapshot)).rows[0].snapshot;
    },
    async handovers() {
      return (await db.query(`SELECT h.*, u.display_name AS author,
        COALESCE((SELECT json_agg(json_build_object('user_id', a.user_id, 'name', s.display_name,
          'acknowledged_at', a.acknowledged_at) ORDER BY a.acknowledged_at, a.user_id)
          FROM handover_acks a JOIN staff_users s ON s.id = a.user_id WHERE a.handover_id = h.id), '[]') AS acks
        FROM handovers h JOIN staff_users u ON u.id = h.created_by ORDER BY h.id DESC`)).rows;
    },
    async handover(note: string, actor: number) {
      return (await db.query(
        `WITH saved AS (
           INSERT INTO handovers (note, snapshot, created_by) SELECT $1, snapshot, $2 FROM (${snapshot}) live
           RETURNING *
         ), audit AS (
           INSERT INTO work_actions (entity, entity_id, actor_id, kind)
           SELECT 'handover', id, $2, 'create' FROM saved
         ) SELECT * FROM saved`, [note, actor],
      )).rows[0];
    },
    async ack(id: number, user: number) {
      return (await db.query<{ allowed: boolean }>(
        `WITH target AS (
           SELECT id FROM handovers WHERE id = $1 AND created_by <> $2
         ), saved AS (
           INSERT INTO handover_acks (handover_id, user_id) SELECT id, $2 FROM target
           ON CONFLICT DO NOTHING RETURNING handover_id
         ), audit AS (
           INSERT INTO work_actions (entity, entity_id, actor_id, kind)
           SELECT 'handover', handover_id, $2, 'ack' FROM saved
         ) SELECT EXISTS (SELECT 1 FROM target) AS allowed`, [id, user],
      )).rows[0].allowed;
    },
  };
}
