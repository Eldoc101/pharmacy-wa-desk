import type { ChannelMessage, GroupIdentity } from './channel.js';
import { isGroupJid } from './channel.js';
import type { Database } from './db.js';

// Static adapters have no channel-settings row and default to visible.
export const groupsEnabled = `NOT EXISTS (
    SELECT 1 FROM whatsapp_channels c WHERE c.id = g.channel_id AND NOT c.show_groups
  )`;
const groupFields = 'g.id, g.channel_id, g.subject, g.hidden, g.avatar_version, g.incoming_count';
const groupReads = 'LEFT JOIN whatsapp_group_reads r ON r.group_id = g.id AND r.user_id = $1';
const name = (value?: string) => value?.replaceAll('\0', '').trim().slice(0, 240) || null;
const historyLimit = 100;

export function groupStore(db: Database) {
  return {
    async observe(channel: string, identities: readonly GroupIdentity[]) {
      const groups = new Map(identities.filter(group => isGroupJid(group.jid))
        .map(group => [group.jid, name(group.subject)]));
      if (!groups.size) return false;
      const { rows } = await db.query(
        `INSERT INTO whatsapp_groups (channel_id, jid, subject)
         SELECT $1, jid, subject FROM unnest($2::text[], $3::text[]) AS entries(jid, subject) ORDER BY jid
         ON CONFLICT (channel_id, jid) DO UPDATE SET subject = EXCLUDED.subject
         WHERE EXCLUDED.subject IS NOT NULL AND whatsapp_groups.subject IS DISTINCT FROM EXCLUDED.subject
         RETURNING id`, [channel, [...groups.keys()], [...groups.values()]],
      );
      return rows.length > 0;
    },

    async record(channel: string, message: ChannelMessage, actor?: number) {
      const jid = message.customerWaId;
      if (message.conversation !== 'group' || !isGroupJid(jid)) return false;
      const senderName = name(message.group?.senderName);
      const sender = message.group?.senderWaId;
      const memberAddress = sender && /^\d{1,20}(?:@lid)?$/.test(sender) ? sender : null;
      return db.transaction(async tx => {
        const { rows: [group] } = await tx.query<{ id: number }>(
          `INSERT INTO whatsapp_groups (channel_id, jid, subject) VALUES ($1, $2, $3)
           ON CONFLICT (channel_id, jid) DO UPDATE SET subject = COALESCE(EXCLUDED.subject, whatsapp_groups.subject)
           RETURNING id`, [channel, jid, name(message.group?.subject)],
        );
        const { rows: [member] } = memberAddress ? await tx.query<{ id: number }>(
          `INSERT INTO whatsapp_group_members (channel_id, wa_id, display_name) VALUES ($1, $2, $3)
           ON CONFLICT (channel_id, wa_id) DO UPDATE
           SET display_name = COALESCE(EXCLUDED.display_name, whatsapp_group_members.display_name)
           RETURNING id`, [channel, memberAddress, senderName],
        ) : { rows: [] };
        const { rows } = await tx.query(
          `INSERT INTO whatsapp_group_messages
              (group_id, member_id, actor_id, sender_name, whatsapp_message_id, direction, type, text, timestamp)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (group_id, whatsapp_message_id) DO UPDATE SET actor_id = EXCLUDED.actor_id,
             member_id = COALESCE(EXCLUDED.member_id, whatsapp_group_messages.member_id)
           WHERE whatsapp_group_messages.actor_id IS NULL AND EXCLUDED.actor_id IS NOT NULL
             AND whatsapp_group_messages.direction = 'outgoing'
           RETURNING id`,
          [group.id, member?.id ?? null, actor ?? null, senderName, message.whatsappMessageId,
            message.direction, message.type, message.text ?? null, message.timestamp],
        );
        if (rows.length && message.direction === 'incoming') {
          await tx.query('UPDATE whatsapp_groups SET incoming_count = incoming_count + 1 WHERE id = $1', [group.id]);
        }
        return rows.length > 0;
      });
    },

    async counts(user: number) {
      const { rows: [counts] } = await db.query<{ unread: number; hidden: number }>(
        `SELECT count(*) FILTER (WHERE NOT g.hidden AND g.incoming_count > COALESCE(r.read_count, 0))::integer AS unread,
                count(*) FILTER (WHERE g.hidden)::integer AS hidden
         FROM whatsapp_groups g ${groupReads} WHERE ${groupsEnabled}`, [user],
      );
      return counts;
    },

    async list(user: number, hidden: boolean, query: string, oldest: boolean) {
      const order = oldest ? 'ASC' : 'DESC';
      const { rows } = await db.query(
        `SELECT ${groupFields}, g.incoming_count - COALESCE(r.read_count, 0) AS unread,
                m.type, m.text, m.timestamp AS last_message_at
         FROM whatsapp_groups g ${groupReads}
         LEFT JOIN LATERAL (
           SELECT type, text, timestamp FROM whatsapp_group_messages WHERE group_id = g.id
           ORDER BY timestamp DESC, id DESC LIMIT 1
         ) m ON true
         WHERE g.hidden = $2 AND ${groupsEnabled}
           AND ($3 = '' OR strpos(lower(COALESCE(g.subject, '')), lower($3)) > 0
             OR strpos(lower(COALESCE(m.text, '')), lower($3)) > 0)
         ORDER BY m.timestamp ${order} NULLS LAST, g.id ${order} LIMIT 200`, [user, hidden, query],
      );
      return rows;
    },

    async address(id: number) {
      const { rows: [group] } = await db.query<{ channel_id: string; jid: string }>(
        `SELECT channel_id, jid FROM whatsapp_groups g WHERE id = $1 AND ${groupsEnabled}`, [id],
      );
      return group;
    },

    async thread(id: number, user: number, before: number | null) {
      const { rows: [group] } = await db.query(
        `SELECT ${groupFields}, COALESCE(r.read_count, 0) AS read_count
         FROM whatsapp_groups g ${groupReads} WHERE g.id = $2 AND ${groupsEnabled}`, [user, id],
      );
      if (!group) return;
      const { rows } = await db.query(
        `SELECT m.id, m.direction, m.type, m.text, m.timestamp, m.member_id, m.actor_id,
                COALESCE(u.display_name, m.sender_name, p.display_name) AS sender_name, p.avatar_version
         FROM whatsapp_group_messages m
         LEFT JOIN whatsapp_group_members p ON p.id = m.member_id
         LEFT JOIN staff_users u ON u.id = m.actor_id
         WHERE m.group_id = $1 AND ($2::integer IS NULL OR (m.timestamp, m.id) <
           (SELECT anchor.timestamp, anchor.id FROM whatsapp_group_messages anchor
            WHERE anchor.group_id = $1 AND anchor.id = $2))
         ORDER BY m.timestamp DESC, m.id DESC LIMIT ${historyLimit + 1}`, [id, before],
      );
      return { ...group, messages: rows.slice(0, historyLimit).reverse(), has_older: rows.length > historyLimit };
    },

    async markRead(id: number, user: number, count: number) {
      const { rows } = await db.query(
        `INSERT INTO whatsapp_group_reads (group_id, user_id, read_count)
         SELECT id, $2, LEAST(incoming_count, $3) FROM whatsapp_groups g WHERE id = $1 AND ${groupsEnabled}
         ON CONFLICT (group_id, user_id) DO UPDATE SET read_count = EXCLUDED.read_count
         WHERE whatsapp_group_reads.read_count < EXCLUDED.read_count RETURNING group_id`, [id, user, count],
      );
      return rows.length > 0;
    },

    async setHidden(id: number, hidden: boolean) {
      const { rows } = await db.query(
        `UPDATE whatsapp_groups g SET hidden = $2 WHERE id = $1 AND ${groupsEnabled} RETURNING id`, [id, hidden],
      );
      return rows.length > 0;
    },
  };
}
