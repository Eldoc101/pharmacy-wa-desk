import type { User } from './accounts.js';
import type { Database, DatabaseQuery } from './db.js';

export const shortageFilters = ['open', 'available', 'notified', 'delivered', 'done', 'all'] as const;
type Filter = typeof shortageFilters[number];
type Action = 'create' | 'add' | 'edit' | 'edit_item' | 'complete' | 'reopen' | 'delete' | 'delete_item';
const followups = ['notify_phone', 'deliver', 'undo_available', 'undo_notified', 'undo_delivered'] as const;
type Followup = typeof followups[number];
export const shortageFollowups = followups;
type Result = { outcome: 'ok' | 'unchanged' | 'missing' | 'missing_source' | 'forbidden' | 'unavailable' | 'last_item'; card_id: number };
type Selection = { text: string; quantity: string | null; message_id: number };
type DraftItem = { id: number; revision: number };
export type ShortageDraft = { card_id: number; items: DraftItem[] };

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;

export function selectedShortageItems(value: unknown): Selection[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 100) return;
  const items = value.map(row => {
    const item = shortageItem(row);
    const id = fields(row)?.message_id;
    return item && positiveId(id) ? { ...item, message_id: id } : undefined;
  });
  if (items.every(item => item !== undefined) && new Set(items.map(item => item!.message_id)).size === items.length) {
    return items as Selection[];
  }
}

export function shortageDraft(value: unknown): ShortageDraft | undefined {
  const data = fields(value);
  if (!data || !positiveId(data.card_id) || !Array.isArray(data.items) || !data.items.length || data.items.length > 100) return;
  const items = data.items.map(fields);
  if (!items.every(item => item && positiveId(item.id) && typeof item.revision === 'number' &&
    Number.isInteger(item.revision) && item.revision >= 0 && item.revision <= 2147483647)) return;
  if (new Set(items.map(item => item!.id)).size !== items.length) return;
  return { card_id: data.card_id, items: items.map(item => ({ id: item!.id as number, revision: item!.revision as number })) };
}
function normalizeMobile(value: string) {
  return value.replace(/[٠-٩۰-۹]/g, digit =>
    String(digit.charCodeAt(0) - (digit <= '٩' ? 0x660 : 0x6f0)),
  ).replace(/^00(?=[1-9]\d{6,14}$)/, '+');
}

function fields(value: unknown) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function optionalText(value: unknown, max: number) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.length <= max && !value.includes('\0')) return value.trim() || null;
}

export function shortageDetails(value: unknown) {
  const data = fields(value);
  if (!data) return;
  const { customer_name, mobile, note } = data;
  const name = optionalText(customer_name, 120);
  const memo = optionalText(note, 4000);
  const phone = optionalText(mobile, 32);
  if (name === undefined || memo === undefined || phone === undefined) return;
  const normalized = phone && normalizeMobile(phone);
  if (normalized && !/^(?:01[0125]\d{8}|\+?[1-9]\d{6,14})$/.test(normalized)) return;
  return { customer_name: name, mobile: normalized, note: memo };
}

export function shortageItem(value: unknown) {
  const { text, quantity } = fields(value) ?? {};
  const name = optionalText(text, 4096);
  const amount = optionalText(quantity, 80);
  if (name && !/[\r\n]/.test(name) && amount !== undefined) return { text: name, quantity: amount };
}

export function shortageItems(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 100) return;
  const items = value.map(shortageItem);
  if (items.every(item => item !== undefined)) return items;
}

export function messageShortageItems(text: unknown, quantities: unknown) {
  if (typeof text !== 'string' || text.length > 16000 || (quantities !== undefined && !Array.isArray(quantities))) return;
  const lines = text.split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  if (Array.isArray(quantities) && quantities.length !== lines.length) return;
  return shortageItems(lines.map((line, index) => ({ text: line, quantity: quantities?.[index] })));
}

const replyTicket = `COALESCE((
    SELECT t.id FROM tickets t JOIN customers a ON (a.channel_id, a.wa_id) = (t.channel_id, t.customer_wa_id)
    WHERE a.contact_id = c.contact_id
    ORDER BY (t.stage <> 'done') DESC, (t.id = c.ticket_id) DESC NULLS LAST, t.activity_at DESC, t.id DESC LIMIT 1
  ), c.ticket_id)`;
const eventFields = `e.id, e.card_id, e.kind AS detail, e.created_at, e.message_id, actor.display_name AS actor_name`;
export const shortageTimeline = `COALESCE((SELECT json_agg(event ORDER BY event.created_at, event.id) FROM (
    SELECT ${eventFields}, 'shortage' AS kind, m.ticket_id AS message_ticket_id
    FROM shortage_events e JOIN shortage_cards c ON c.id = e.card_id
    JOIN staff_users actor ON actor.id = e.actor_id LEFT JOIN messages m ON m.id = e.message_id
    WHERE c.contact_id = p.id OR (c.contact_id IS NULL AND c.ticket_id IS NULL AND (
      contact_phone(c.mobile) = p.mobile OR EXISTS (
        SELECT 1 FROM contact_mobile_aliases a WHERE a.contact_id = p.id AND a.mobile = contact_phone(c.mobile))))
  ) event), '[]') AS shortage_events`;

const cardSelect = `SELECT c.*, u.display_name AS creator_name, p.status, p.is_open, p.awaiting_notice, p.awaiting_delivery,
    p.has_delivered, ${replyTicket} AS reply_ticket_id, items.rows AS items,
    COALESCE((SELECT json_agg(event ORDER BY event.created_at, event.id) FROM (
      SELECT ${eventFields}, m.ticket_id AS message_ticket_id
      FROM shortage_events e JOIN staff_users actor ON actor.id = e.actor_id LEFT JOIN messages m ON m.id = e.message_id
      WHERE e.card_id = c.id
    ) event), '[]') AS history
  FROM shortage_cards c JOIN staff_users u ON u.id = c.created_by
  JOIN shortage_card_progress p ON p.card_id = c.id
  CROSS JOIN LATERAL (
    SELECT json_agg(i ORDER BY i.id) AS rows
    FROM (SELECT i.id, i.text, i.quantity, i.message_id, i.source_ticket_id, i.done_by, i.done_at,
                 i.notified_at, i.delivered_at, staff.display_name AS done_name
          FROM shortage_items i LEFT JOIN staff_users staff ON staff.id = i.done_by WHERE i.card_id = c.id) i
  ) items`;
const newest = 'ORDER BY c.created_at DESC, c.id DESC';
const sourceTicket = `SELECT t.id, t.channel_id, t.customer_wa_id AS wa_id, c.contact_id, p.mobile,
  COALESCE(p.name, c.whatsapp_name) AS customer_name FROM tickets t
  JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
  JOIN contacts p ON p.id = c.contact_id WHERE t.id = $1`;
type Source = { id: number; channel_id: string; wa_id: string; contact_id: number; mobile: string | null; customer_name: string | null };

async function messageSources(db: DatabaseQuery, source: Source, ids: number[]) {
  return (await db.query<{ id: number; text: string | null; type: string; ticket_id: number }>(
    `SELECT m.id, m.text, m.type, COALESCE(m.ticket_id, $1) AS ticket_id FROM messages m
     JOIN customers a ON (a.channel_id, a.wa_id) = (m.channel_id, m.customer_wa_id)
     WHERE m.id = ANY($2::integer[]) AND a.contact_id = $3 AND m.direction = 'incoming'`,
    [source.id, ids, source.contact_id],
  )).rows;
}

async function addEvent(tx: DatabaseQuery, card: number, actor: number, kind: string,
  message: number | null = null, recipient: number | null = null) {
  await tx.query(`INSERT INTO shortage_events (card_id, actor_id, kind, message_id, recipient_id)
    VALUES ($1, $2, $3, $4, $5)`, [card, actor, kind, message, recipient]);
}

const awaitingNotice = 'i.done_at IS NOT NULL AND i.notified_at IS NULL';
const matchingDraft = `SELECT i.id FROM shortage_items i
  JOIN jsonb_to_recordset($2::jsonb) AS snapshot(id integer, revision integer)
    ON snapshot.id = i.id AND snapshot.revision = i.availability_revision
  WHERE i.card_id = $1 AND ${awaitingNotice}`;

async function sameReplyCustomer(db: DatabaseQuery, card: number, ticket: number) {
  const { rows } = await db.query(`SELECT 1 FROM shortage_cards c JOIN tickets t ON t.id = $2
    JOIN customers a ON (a.channel_id, a.wa_id) = (t.channel_id, t.customer_wa_id)
    WHERE c.id = $1 AND (c.ticket_id = t.id OR c.contact_id = a.contact_id)`, [card, ticket]);
  return rows.length > 0;
}

export async function recordShortageReply(tx: DatabaseQuery, ticket: number, draft: ShortageDraft, actor: number, message: number) {
  const { rows } = await tx.query('SELECT id FROM shortage_cards WHERE id = $1 FOR UPDATE', [draft.card_id]);
  if (!rows.length || !await sameReplyCustomer(tx, draft.card_id, ticket)) return false;
  const changed = await tx.query(`UPDATE shortage_items SET notified_at = now(), notification_message_id = $3
    WHERE id IN (${matchingDraft}) RETURNING id`, [draft.card_id, JSON.stringify(draft.items), message]);
  if (!changed.rows.length) return false;
  await addEvent(tx, draft.card_id, actor, 'notified', message);
  return changed.rows.length === draft.items.length;
}

export function shortageStore(db: Database) {
  return {
    async counts() {
      return (await db.query('SELECT count(*)::integer AS awaiting_notice FROM shortage_card_progress WHERE awaiting_notice')).rows[0];
    },
    async list(filter: Filter, query: string, id: number | null = null) {
      return (await db.query(`${cardSelect}
        WHERE ($4::integer IS NULL OR c.id = $4) AND (CASE $1 WHEN 'all' THEN true WHEN 'open' THEN p.is_open
          WHEN 'available' THEN p.awaiting_notice WHEN 'notified' THEN p.awaiting_delivery ELSE p.status = 'delivered' END) AND (
          $2 = '' OR strpos(lower(c.customer_name), lower($2)) > 0 OR strpos(c.mobile, $3) > 0
          OR strpos(shortage_phone_key(c.mobile), shortage_phone_key($3)) > 0
          OR EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = c.id AND strpos(lower(i.text), lower($2)) > 0)
        ) ${newest}`, [filter, query, normalizeMobile(query), id])).rows;
    },
    async linked(ticket: number) {
      return (await db.query(`${cardSelect} WHERE c.ticket_id = $1 OR EXISTS (
        SELECT 1 FROM shortage_items i WHERE i.card_id = c.id AND i.source_ticket_id = $1
      ) ${newest}`, [ticket])).rows;
    },
    async defaults(ticket: number, message: number) {
      const { rows: [source] } = await db.query<{ message_text: string | null; customer_name: string | null; mobile: string | null }>(
        'SELECT message_text, customer_name, mobile FROM shortage_message_source($1, $2)', [ticket, message],
      );
      if (!source) return;
      const { rows: open_cards } = await db.query(`${cardSelect}
        CROSS JOIN shortage_message_source($1, $2) source
        WHERE p.is_open AND shortage_same_customer(
          c.ticket_id, c.mobile, source.channel_id, source.wa_id, source.mobile
        ) ${newest}`, [ticket, message]);
      return { ...source, open_cards };
    },
    async selectedDefaults(ticket: number, ids: number[]) {
      const { rows: [source] } = await db.query<Source>(sourceTicket, [ticket]);
      if (!source) return;
      const messages = await messageSources(db, source, ids);
      if (messages.length !== ids.length) return;
      const { rows: open_cards } = await db.query(`${cardSelect} WHERE p.is_open AND (
        c.contact_id = $1 OR shortage_same_customer(c.ticket_id, c.mobile, $2, $3, $4)) ${newest}`,
      [source.contact_id, source.channel_id, source.wa_id, source.mobile]);
      return { messages: ids.map(id => messages.find(message => message.id === id)!), open_cards };
    },
    async saveSelected(ticket: number, card: number | null, items: Selection[], actor: User): Promise<Result> {
      return db.transaction(async tx => {
        const { rows: [source] } = await tx.query<Source>(sourceTicket, [ticket]);
        if (!source) return { outcome: 'missing_source', card_id: 0 };
        const messages = await messageSources(tx, source, items.map(item => item.message_id));
        if (messages.length !== items.length) return { outcome: 'missing_source', card_id: 0 };
        let target: number;
        if (card === null) {
          const { rows: [inserted] } = await tx.query<{ id: number }>(
            `INSERT INTO shortage_cards (customer_name, mobile, ticket_id, contact_id, created_by)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [source.customer_name, source.mobile, ticket, source.contact_id, actor.id],
          );
          target = inserted.id;
          await tx.query("INSERT INTO work_actions (entity, entity_id, actor_id, kind) VALUES ('shortage_card', $1, $2, 'create')",
            [target, actor.id]);
        } else {
          const { rows: [found] } = await tx.query('SELECT id FROM shortage_cards WHERE id = $1 FOR UPDATE', [card]);
          if (!found) return { outcome: 'missing', card_id: card };
          // Read eligibility after taking the lock so concurrent item changes are visible.
          const { rows } = await tx.query(
            `UPDATE shortage_cards c SET ticket_id = COALESCE(c.ticket_id, $2), contact_id = COALESCE(c.contact_id, $3),
               customer_name = COALESCE(c.customer_name, $4), mobile = COALESCE(c.mobile, $5)
             WHERE c.id = $1 AND (c.contact_id = $3 OR shortage_same_customer(c.ticket_id, c.mobile, $6, $7, $5))
               AND EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = c.id AND i.done_at IS NULL)
             RETURNING id`, [card, ticket, source.contact_id, source.customer_name, source.mobile, source.channel_id, source.wa_id],
          );
          if (!rows.length) return { outcome: 'unavailable', card_id: card };
          target = card;
        }
        const sourceTickets = new Map(messages.map(message => [message.id, message.ticket_id]));
        const rows = items.map(item => ({ ...item, ticket_id: sourceTickets.get(item.message_id) }));
        await tx.query(`WITH added AS (
          INSERT INTO shortage_items (card_id, text, quantity, message_id, source_ticket_id)
          SELECT $1, value->>'text', value->>'quantity', (value->>'message_id')::integer, (value->>'ticket_id')::integer
          FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS rows(value, position) ORDER BY position RETURNING id
        ) INSERT INTO work_actions (entity, entity_id, actor_id, kind)
          SELECT 'shortage_item', id, $3, 'create' FROM added`, [target, JSON.stringify(rows), actor.id]);
        return { outcome: 'ok', card_id: target };
      });
    },
    async change(action: Action, card: number | null, item: number | null, actor: User, data: object,
      ticket: number | null = null, message: number | null = null): Promise<Result> {
      return db.transaction(async tx => {
        let creator: number | null = null;
        if (action === 'complete') {
          const { rows: [row] } = await tx.query<{ created_by: number }>(
            'SELECT created_by FROM shortage_cards WHERE id = $1 FOR UPDATE', [card]);
          const { rows: [progress] } = await tx.query<{ awaiting_notice: boolean }>(
            'SELECT awaiting_notice FROM shortage_card_progress WHERE card_id = $1', [card]);
          if (row && !progress?.awaiting_notice) creator = row.created_by;
        }
        const { rows: [result] } = await tx.query<Result>('SELECT * FROM change_shortage($1, $2, $3, $4, $5, $6, $7, $8)',
          [action, card, item, actor.id, actor.role === 'admin', JSON.stringify(data), ticket, message]);
        if (result.outcome !== 'ok') return result;
        if (ticket !== null) {
          await tx.query(`UPDATE shortage_cards s SET contact_id = source.contact_id
            FROM (${sourceTicket}) source WHERE s.id = $2 AND s.contact_id IS NULL`, [ticket, result.card_id]);
        }
        if (action === 'complete') await addEvent(tx, result.card_id, actor.id, 'available', null, creator);
        if (action === 'reopen') await addEvent(tx, result.card_id, actor.id, 'undo_available');
        return result;
      });
    },
    async prepareReply(card: number) {
      const { rows: [entry] } = await db.query<{ ticket_id: number | null; customer_name: string | null }>(
        `SELECT ${replyTicket} AS ticket_id, c.customer_name FROM shortage_cards c WHERE c.id = $1`, [card]);
      if (!entry?.ticket_id) return;
      const { rows } = await db.query<{ id: number; text: string; quantity: string | null; revision: number }>(
        `SELECT i.id, i.text, i.quantity, i.availability_revision AS revision FROM shortage_items i
         WHERE i.card_id = $1 AND ${awaitingNotice} ORDER BY i.id LIMIT 100`, [card]);
      if (!rows.length) return;
      let text = `أهلاً${entry.customer_name ? ' يا ' + entry.customer_name : ''}، المتوفر من طلبك:`;
      const items: DraftItem[] = [];
      for (const row of rows) {
        const line = '\n• ' + row.text + (row.quantity ? ' × ' + row.quantity : '');
        if (text.length + line.length > 4096 && items.length) break;
        text += line.length <= 4096 - text.length ? line : line.slice(0, 4095 - text.length) + '…';
        items.push({ id: row.id, revision: row.revision });
      }
      return { ticket_id: entry.ticket_id, text, draft: { card_id: card, items } };
    },
    async validateReply(ticket: number, draft: ShortageDraft) {
      if (!await sameReplyCustomer(db, draft.card_id, ticket)) return false;
      const { rows } = await db.query(matchingDraft, [draft.card_id, JSON.stringify(draft.items)]);
      return rows.length === draft.items.length;
    },
    async followup(card: number, action: Followup, actor: User): Promise<Result> {
      return db.transaction(async tx => {
        const { rows: [entry] } = await tx.query<{ ticket_id: number | null; mobile: string | null }>(
          `SELECT ${replyTicket} AS ticket_id, c.mobile FROM shortage_cards c WHERE c.id = $1 FOR UPDATE OF c`, [card]);
        if (!entry) return { outcome: 'missing', card_id: card };
        if (action === 'notify_phone' && (!entry.mobile || entry.ticket_id)) return { outcome: 'unavailable', card_id: card };
        const updates = {
          notify_phone: ['notified_at = now()', awaitingNotice, 'notified_phone'],
          deliver: ['delivered_at = now()', 'i.notified_at IS NOT NULL AND i.delivered_at IS NULL', 'delivered'],
          undo_available: ['done_at = NULL, done_by = NULL', awaitingNotice, 'undo_available'],
          undo_notified: ['notified_at = NULL, notification_message_id = NULL, availability_revision = availability_revision + 1',
            `i.delivered_at IS NULL AND i.notified_at =
              (SELECT max(notified_at) FROM shortage_items WHERE card_id = $1 AND delivered_at IS NULL)`, 'undo_notified'],
          undo_delivered: ['delivered_at = NULL',
            'i.delivered_at = (SELECT max(delivered_at) FROM shortage_items WHERE card_id = $1)', 'undo_delivered'],
        };
        const [set, where, kind] = updates[action];
        const { rows } = await tx.query(`UPDATE shortage_items i SET ${set} WHERE i.card_id = $1 AND ${where} RETURNING id`, [card]);
        if (!rows.length) return { outcome: 'unchanged', card_id: card };
        await addEvent(tx, card, actor.id, kind);
        return { outcome: 'ok', card_id: card };
      });
    },
  };
}
