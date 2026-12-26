import { mkdir, readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { accounts } from './accounts.js';
import { taskStore } from './tasks.js';
import { recordShortageReply, shortageStore, shortageTimeline } from './shortages.js';
import type { ShortageDraft } from './shortages.js';
import { pushStore } from './push.js';
import { productStore, withContactTags } from './product.js';
import { conversationStore } from './conversation.js';
import type { ChannelMessage } from './channel.js';
import { channelStore } from './managed-channels.js';
import { avatarStore } from './avatars.js';
import { groupStore } from './groups.js';

export interface StoredMessage {
  id: number;
  channel_id: string;
  customer_wa_id: string;
  customer_display_name: string | null;
  direction: ChannelMessage['direction'];
  type: string;
  text: string | null;
  whatsapp_message_id: string;
  timestamp: Date;
}

export interface DatabaseQuery {
  query<T extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Database extends DatabaseQuery {
  exec(sql: string): Promise<unknown>;
  close(): Promise<void>;
  transaction<T>(fn: (tx: DatabaseQuery) => Promise<T>): Promise<T>;
}

export const stages = ['reception', 'preparing', 'done'] as const;
export type Stage = typeof stages[number];

const messageColumns = `id, channel_id, customer_wa_id, customer_display_name, direction, type, text,
                        whatsapp_message_id, timestamp`;

interface TicketCustomer {
  id: number;
  channel_id: string;
  customer_wa_id: string;
  outgoing_revision: number;
  contact_id: number;
  blocked: boolean;
}

export async function openMessageStore(databaseUrl?: string, dataDir = './data/pglite') {
  let db: Database;
  if (databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 });
    pool.on('error', () => console.error('Idle PostgreSQL connection failed'));
    db = {
      query: (sql, params) => pool.query(sql, params), exec: sql => pool.query(sql), close: () => pool.end(),
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn({ query: (sql, params) => client.query(sql, params) });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
    };
  } else {
    if (dataDir !== 'memory://') await mkdir(dataDir, { recursive: true });
    const pglite = new PGlite(dataDir);
    db = {
      query: (sql, params) => pglite.query(sql, params), exec: sql => pglite.exec(sql), close: () => pglite.close(),
      transaction: fn => pglite.transaction(tx => fn({ query: (sql, params) => tx.query(sql, params) })),
    };
  }

  try {
    const dir = new URL('../../migrations/', import.meta.url);
    for (const name of (await readdir(dir)).filter(name => name.endsWith('.sql')).sort()) {
      await db.exec(await readFile(new URL(name, dir), 'utf8'));
    }
  } catch (error) {
    await db.close();
    throw error;
  }

  async function insertMessage(channelId: string, message: ChannelMessage, ticketId?: number, actor?: number | 'system',
    tx: DatabaseQuery = db) {
    const result = await tx.query<StoredMessage>(
      `INSERT INTO messages (channel_id, customer_wa_id, customer_display_name, direction, type, text,
                             whatsapp_message_id, timestamp, ticket_id, actor_id, system_actor)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (channel_id, whatsapp_message_id) DO UPDATE
         SET ticket_id = COALESCE(EXCLUDED.ticket_id, messages.ticket_id),
             actor_id = EXCLUDED.actor_id, system_actor = EXCLUDED.system_actor
         WHERE messages.actor_id IS NULL AND NOT messages.system_actor
           AND (EXCLUDED.actor_id IS NOT NULL OR EXCLUDED.system_actor)
       RETURNING ${messageColumns}`,
      [channelId, message.customerWaId, message.customerDisplayName ?? null, message.direction,
        message.type, message.text ?? null, message.whatsappMessageId, message.timestamp, ticketId ?? null,
        typeof actor === 'number' ? actor : null, actor === 'system'],
    );
    return result.rows[0];
  }

  async function save(channelId: string, message: ChannelMessage, ticketId?: number, actor?: number | 'system',
    tx: DatabaseQuery = db): Promise<StoredMessage> {
    const inserted = await insertMessage(channelId, message, ticketId, actor, tx);
    if (inserted) return inserted;
    const existing = await tx.query<StoredMessage>(
      `SELECT ${messageColumns} FROM messages WHERE channel_id = $1 AND whatsapp_message_id = $2`,
      [channelId, message.whatsappMessageId],
    );
    return existing.rows[0];
  }

  return {
    accounts: accounts(db),
    tasks: taskStore(db),
    shortages: shortageStore(db),
    push: pushStore(db),
    channels: channelStore(db),
    avatars: avatarStore(db),
    groups: groupStore(db),
    product: productStore(db),
    conversations: conversationStore(db),
    receive: (channelId: string, message: ChannelMessage) => insertMessage(channelId, message),
    async visibleIncoming(id: number) {
      const { rows } = await db.query(
        'SELECT 1 FROM messages m JOIN inbox_tickets t ON t.id = m.ticket_id WHERE m.id = $1', [id],
      );
      return rows.length > 0;
    },
    save,
    async saveShortageReply(channelId: string, message: ChannelMessage, ticket: number, actor: number, draft: ShortageDraft) {
      return db.transaction(async tx => {
        const saved = await save(channelId, message, ticket, actor, tx);
        const shortage_updated = await recordShortageReply(tx, ticket, draft, actor, saved.id);
        return { ...saved, shortage_updated };
      });
    },
    async latest(channelId: string, limit: number): Promise<StoredMessage[]> {
      const result = await db.query<StoredMessage>(
        `SELECT ${messageColumns} FROM messages WHERE channel_id = $1 ORDER BY timestamp DESC, id DESC LIMIT $2`,
        [channelId, limit],
      );
      return result.rows;
    },
    async board(showOlder: boolean, owner?: number | null) {
      const result = await db.query(
        `SELECT t.id, t.channel_id, t.customer_wa_id, t.stage, t.last_customer_message_at, t.activity_at, t.owner_id,
                t.unread OR t.marked_unread AS unread, t.name, t.owner_name, t.type, t.text, t.unreplied, t.snoozed_until,
                t.contact_id, a.avatar_version
         FROM desk_inbox_tickets t
         LEFT JOIN contact_avatars a ON a.contact_id = t.contact_id
         WHERE (t.stage <> 'done' OR $1 OR t.closed_at >= date_trunc('day', now(), 'Africa/Cairo'))
           AND ($2 OR t.owner_id IS NOT DISTINCT FROM $3::integer)
           AND t.snoozed_until IS NULL
         ORDER BY t.activity_at DESC, t.id DESC`, [showOlder, owner === undefined, owner ?? null],
      );
      return result.rows;
    },
    async ticket(id: number) {
      const result = await db.query(
        `SELECT t.id, t.channel_id, t.customer_wa_id, t.stage, t.opened_at, t.closed_at,
                t.incoming_count, t.read_count, t.owner_id, t.outgoing_revision, u.display_name AS owner_name,
                p.name AS display_name, c.whatsapp_name, p.notes, p.tags, p.id AS contact_id, p.mobile, p.blocked,
                avatar.avatar_version, ${shortageTimeline},
                s.snoozed_until, COALESCE(s.marked_unread, false) AS marked_unread,
                COALESCE((SELECT direction = 'incoming' FROM messages WHERE ticket_id = t.id
                          ORDER BY timestamp DESC, id DESC LIMIT 1), false) AS unreplied,
                (SELECT json_agg(h ORDER BY h.opened_at, h.id)
                 FROM (SELECT sibling.id, sibling.opened_at, sibling.stage, sibling.channel_id FROM tickets sibling JOIN customers address
                         ON (address.channel_id, address.wa_id) = (sibling.channel_id, sibling.customer_wa_id)
                       WHERE address.contact_id = p.id) h) AS tickets,
                (SELECT json_agg(m ORDER BY m.timestamp, m.id)
                 FROM (SELECT m.id, m.direction, m.type, m.text, m.timestamp, m.ticket_id, m.actor_id, m.system_actor,
                              a.display_name AS actor_name, r.level AS receipt,
                              EXISTS (SELECT 1 FROM shortage_items i WHERE i.message_id = m.id) AS added_to_shortages
                       FROM messages m
                       JOIN customers address ON (address.channel_id, address.wa_id) = (m.channel_id, m.customer_wa_id)
                       LEFT JOIN staff_users a ON a.id = m.actor_id
                       LEFT JOIN outgoing_receipts r ON (r.channel_id, r.whatsapp_message_id) = (m.channel_id, m.whatsapp_message_id)
                         AND m.direction = 'outgoing'
                       WHERE address.contact_id = p.id) m) AS messages,
                (SELECT json_agg(h ORDER BY h.created_at, h.id)
                 FROM (SELECT a.*, actor.display_name AS actor_name, owner.display_name AS owner_name
                       FROM ticket_actions a JOIN tickets entry ON entry.id = a.ticket_id
                       JOIN customers address ON (address.channel_id, address.wa_id) = (entry.channel_id, entry.customer_wa_id)
                       LEFT JOIN staff_users actor ON actor.id = a.actor_id
                       LEFT JOIN staff_users owner ON owner.id = a.owner_id
                       WHERE address.contact_id = p.id) h) AS actions
         FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
         JOIN contacts p ON p.id = c.contact_id
         LEFT JOIN contact_avatars avatar ON avatar.contact_id = p.id
         LEFT JOIN ticket_desk_state s ON s.ticket_id = t.id
         LEFT JOIN staff_users u ON u.id = t.owner_id
         WHERE t.id = $1`, [id],
      );
      return result.rows[0];
    },
    async ticketCustomer(id: number) {
      const result = await db.query<TicketCustomer>(
        `SELECT t.id, t.channel_id, t.customer_wa_id, t.outgoing_revision, p.id AS contact_id, p.blocked
         FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
         JOIN contacts p ON p.id = c.contact_id WHERE t.id = $1`, [id],
      );
      return result.rows[0];
    },
    async move(id: number, stage: Stage, actor?: number) {
      const result = await db.query<{ result: 'ok' | 'missing' | 'already_open' }>(
        'SELECT move_ticket_as($1, $2, $3) AS result', [id, stage, actor ?? null],
      );
      return result.rows[0].result;
    },
    async markRead(id: number, count: number) {
      const result = await db.query(
        `WITH read_ticket AS (
           UPDATE tickets SET read_count = LEAST(incoming_count, $2)
           WHERE id = $1 AND LEAST(incoming_count, $2) > read_count RETURNING id
         ), cleared AS (
           UPDATE ticket_desk_state SET marked_unread = false
           WHERE ticket_id = $1 AND marked_unread RETURNING ticket_id
         ) SELECT id FROM read_ticket UNION ALL SELECT ticket_id FROM cleared`, [id, count],
      );
      return result.rows.length > 0;
    },
    async editCustomer(id: number, name: string, notes: string, tags: string[], actor?: number) {
      const result = await withContactTags(db, tx => tx.query(
        `WITH managed AS (
           INSERT INTO contact_tags (name) SELECT unnest($4::text[]) FROM tickets WHERE id = $1 ON CONFLICT DO NOTHING
         ), edited AS (
           UPDATE contacts p SET name = NULLIF($2, ''), notes = $3, tags = $4
           FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
           WHERE t.id = $1 AND c.contact_id = p.id
           RETURNING t.id
         )
         INSERT INTO ticket_actions (ticket_id, actor_id, kind)
         SELECT id, $5, 'customer' FROM edited RETURNING id`, [id, name, notes, tags, actor ?? null],
      ));
      return result.rows.length > 0;
    },
    async changeOwner(id: number, owner: number | null, actor: number) {
      const { rows: [result] } = await db.query<{ exists: boolean; eligible: boolean }>(
        `WITH eligible AS (
           SELECT id FROM staff_users WHERE id = $2 AND active FOR SHARE
         ), changed AS (
           UPDATE tickets SET owner_id = $2
           WHERE id = $1 AND owner_id IS DISTINCT FROM $2
             AND ($2 IS NULL OR EXISTS (SELECT 1 FROM eligible))
           RETURNING id
         ), recorded AS (
           INSERT INTO ticket_actions (ticket_id, actor_id, kind, owner_id)
           SELECT id, $3, 'owner', $2 FROM changed
         )
         SELECT EXISTS (SELECT 1 FROM tickets WHERE id = $1) AS exists,
                ($2 IS NULL OR EXISTS (SELECT 1 FROM eligible)) AS eligible`, [id, owner, actor],
      );
      return !result.exists ? 'missing' : result.eligible ? 'ok' : 'inactive';
    },
    async addNote(id: number, text: string, actor: number, mentions: string[]) {
      const { rows: [note] } = await db.query(
        `WITH note AS (
           INSERT INTO ticket_actions (ticket_id, actor_id, kind, detail)
           SELECT id, $3, 'note', $2 FROM tickets WHERE id = $1 RETURNING id
         ), mentioned AS (
           SELECT id FROM staff_users WHERE active AND username = ANY($4::text[]) FOR SHARE
         ), notified AS (
           INSERT INTO staff_notifications (action_id, user_id)
           SELECT note.id, mentioned.id FROM note CROSS JOIN mentioned
         ) SELECT id FROM note`, [id, text, actor, mentions],
      );
      return note;
    },
    async notifications(user: number, unreadMentionsOnly = false) {
      const { rows } = await db.query(
        `SELECT * FROM (
         SELECT 'mention' AS kind, n.action_id AS id, a.ticket_id, NULL::integer AS task_id,
                NULL::text AS task_title, a.created_at, n.read_at,
                u.display_name AS actor_name, COALESCE(p.name, c.whatsapp_name) AS customer_name
         FROM staff_notifications n JOIN ticket_actions a ON a.id = n.action_id
         JOIN tickets t ON t.id = a.ticket_id
         JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
         JOIN contacts p ON p.id = c.contact_id
         LEFT JOIN staff_users u ON u.id = a.actor_id
         WHERE n.user_id = $1 AND (NOT $2 OR n.read_at IS NULL)
         UNION ALL
         SELECT 'reminder', r.id, t.ticket_id, t.id, t.title, r.created_at, r.read_at, NULL, NULL
         FROM task_reminders r JOIN tasks t ON t.id = r.task_id WHERE r.user_id = $1 AND NOT $2
         UNION ALL
         SELECT 'snooze', n.id, t.id, NULL, NULL, n.created_at, n.read_at, NULL, t.name
         FROM snooze_notifications n JOIN inbox_tickets t ON t.id = n.ticket_id WHERE n.user_id = $1 AND NOT $2
         UNION ALL
         SELECT 'channel', n.id, NULL, NULL, NULL, n.created_at, n.read_at, NULL, NULL
         FROM channel_notifications n JOIN staff_users u ON u.id = n.user_id
         WHERE n.user_id = $1 AND u.role = 'admin' AND NOT $2
         UNION ALL
         SELECT 'shortage', n.id, NULL, NULL, NULL, n.created_at, n.read_at, NULL, NULL
         FROM shortage_events n WHERE n.recipient_id = $1 AND NOT $2
         ) items ORDER BY (read_at IS NULL) DESC, created_at DESC, kind, id DESC
         LIMIT CASE WHEN $2 THEN NULL ELSE 100 END`, [user, unreadMentionsOnly],
      );
      return rows;
    },
    async readNotification(user: number, id: number, kind: 'reminder' | 'snooze' | 'mention' | 'channel' | 'shortage') {
      if (kind === 'shortage') {
        return (await db.query(
          `UPDATE shortage_events SET read_at = COALESCE(read_at, now())
           WHERE recipient_id = $1 AND id = $2 RETURNING card_id`, [user, id],
        )).rows[0];
      }
      if (kind === 'channel') {
        return (await db.query(
          `UPDATE channel_notifications n SET read_at = COALESCE(n.read_at, now())
           FROM staff_users u WHERE n.user_id = $1 AND n.id = $2 AND u.id = n.user_id AND u.role = 'admin'
           RETURNING n.id`, [user, id],
        )).rows[0];
      }
      if (kind === 'reminder') {
        return (await db.query(
          `UPDATE task_reminders SET read_at = COALESCE(read_at, now())
           WHERE user_id = $1 AND id = $2 RETURNING task_id`, [user, id],
        )).rows[0];
      }
      if (kind === 'snooze') {
        return (await db.query(
          `UPDATE snooze_notifications SET read_at = COALESCE(read_at, now())
           WHERE user_id = $1 AND id = $2 RETURNING ticket_id`, [user, id],
        )).rows[0];
      }
      const { rows: [notification] } = await db.query(
        `UPDATE staff_notifications n SET read_at = COALESCE(n.read_at, now())
         FROM ticket_actions a WHERE n.user_id = $1 AND n.action_id = $2 AND a.id = n.action_id
         RETURNING a.ticket_id`, [user, id],
      );
      return notification;
    },
    async counts(user: number) {
      const { rows: [counts] } = await db.query(
        `SELECT (SELECT count(*)::integer FROM desk_inbox_tickets WHERE (unread OR marked_unread) AND snoozed_until IS NULL) AS unread,
                (SELECT count(*)::integer FROM staff_notifications WHERE user_id = $1 AND read_at IS NULL) AS mentions,
                (SELECT count(*)::integer FROM task_reminders WHERE user_id = $1 AND read_at IS NULL) AS reminders,
                (SELECT count(*)::integer FROM snooze_notifications n JOIN inbox_tickets t ON t.id = n.ticket_id
                  WHERE n.user_id = $1 AND n.read_at IS NULL) AS snoozes,
                (SELECT count(*)::integer FROM channel_notifications n JOIN staff_users u ON u.id = n.user_id
                  WHERE n.user_id = $1 AND u.role = 'admin' AND n.read_at IS NULL) AS channel_alerts,
                (SELECT count(*)::integer FROM shortage_events WHERE recipient_id = $1 AND read_at IS NULL) AS shortage_alerts`, [user],
      );
      return counts;
    },
    async snippets() {
      return (await db.query('SELECT id, title, text FROM reply_snippets ORDER BY title, id')).rows;
    },
    async saveSnippet(title: string, text: string, id?: number) {
      const { rows: [snippet] } = id === undefined
        ? await db.query('INSERT INTO reply_snippets (title, text) VALUES ($1, $2) RETURNING id, title, text', [title, text])
        : await db.query('UPDATE reply_snippets SET title = $1, text = $2 WHERE id = $3 RETURNING id, title, text', [title, text, id]);
      return snippet;
    },
    async deleteSnippet(id: number) {
      const result = await db.query('DELETE FROM reply_snippets WHERE id = $1 RETURNING id', [id]);
      return result.rows.length > 0;
    },
    async outgoingSince(id: number, revision: number) {
      const { rows: [message] } = await db.query(
        `SELECT id, type, text, outgoing_revision AS revision FROM messages
         WHERE ticket_id = $1 AND outgoing_revision > $2 ORDER BY outgoing_revision DESC LIMIT 1`, [id, revision],
      );
      return message;
    },
    async outgoingRevision(id: number, messageId: number) {
      const { rows: [message] } = await db.query(
        'SELECT outgoing_revision FROM messages WHERE ticket_id = $1 AND id = $2', [id, messageId],
      );
      return message?.outgoing_revision;
    },
    close: () => db.close(),
  };
}

export type MessageStore = Awaited<ReturnType<typeof openMessageStore>>;
