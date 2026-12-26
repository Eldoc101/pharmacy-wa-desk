import { sendNotification, setVapidDetails } from 'web-push';
import type { PushSubscription } from 'web-push';
import type { Database } from './db.js';

type PushKind = 'incoming' | 'mention' | 'task' | 'handover' | 'snooze' | 'channel';

const events = {
  incoming: {
    body: 'رسالة جديدة من عميل',
    link: (id: number) => '/?ticket=' + id,
    recipients: `SELECT t.id AS target, u.id AS user_id
      FROM messages m JOIN inbox_tickets t ON t.id = m.ticket_id
      JOIN staff_users u ON (t.owner_id IS NULL OR u.id = t.owner_id)
        AND (u.notification_settings ->> CASE WHEN t.owner_id IS NULL THEN 'unowned' ELSE 'mine' END)::boolean
      WHERE m.id = $1 AND m.direction = 'incoming'`,
  },
  mention: {
    body: 'زميل أشار إليك في تذكرة',
    link: (id: number) => '/?ticket=' + id,
    recipients: `SELECT a.ticket_id AS target, n.user_id FROM staff_notifications n
      JOIN ticket_actions a ON a.id = n.action_id
      JOIN inbox_tickets t ON t.id = a.ticket_id WHERE n.action_id = $1`,
  },
  task: {
    body: 'عندك مهمة دلوقتي',
    link: (id: number) => '/?task=' + id + '#tasks-page',
    recipients: 'SELECT task_id AS target, user_id FROM task_reminders WHERE id = $1',
  },
  handover: {
    body: 'في تسليم وردية جديد',
    link: (id: number) => '/?handover=' + id + '#handover-page',
    recipients: `SELECT h.id AS target, u.id AS user_id FROM handovers h
      JOIN staff_users u ON u.id <> h.created_by WHERE h.id = $1`,
  },
  snooze: {
    body: 'محادثة مؤجلة رجعت للقائمة',
    link: (id: number) => '/?ticket=' + id,
    recipients: `SELECT n.ticket_id AS target, n.user_id FROM snooze_notifications n
      JOIN inbox_tickets t ON t.id = n.ticket_id WHERE n.id = $1`,
  },
  channel: {
    body: 'قناة واتساب فصلت. راجع حالة القنوات.',
    link: () => '/#settings-page?panel=channels',
    recipients: `SELECT n.id AS target, n.user_id FROM channel_notifications n
      JOIN staff_users u ON u.id = n.user_id AND u.role = 'admin' WHERE n.id = $1`,
  },
};

const providers = new Set(['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com']);

export function pushEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (value === url.href && url.protocol === 'https:' && providers.has(url.hostname) &&
        !url.port && !url.username && !url.password && !url.hash && url.pathname !== '/') return value;
  } catch {
    return;
  }
}

export function pushSubscription(value: unknown): PushSubscription | undefined {
  if (!value || typeof value !== 'object') return;
  const { endpoint: rawEndpoint, keys } = value as Partial<PushSubscription>;
  const endpoint = pushEndpoint(rawEndpoint);
  if (endpoint && typeof keys?.p256dh === 'string' && /^B[A-Za-z0-9_-]{86}$/.test(keys.p256dh) &&
      typeof keys.auth === 'string' && /^[A-Za-z0-9_-]{22}$/.test(keys.auth)) {
    return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
  }
}

export function pushStore(db: Database) {
  return {
    async has(user: number, endpoint: string) {
      const { rows } = await db.query('SELECT 1 FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
        [user, endpoint]);
      return rows.length > 0;
    },
    async save(user: number, { endpoint, keys }: PushSubscription) {
      const { rows } = await db.query(
        `WITH eligible AS (SELECT id FROM staff_users WHERE id = $1 AND active FOR SHARE)
         INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
         SELECT id, $2, $3, $4 FROM eligible
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, id = DEFAULT
         WHERE (push_subscriptions.p256dh, push_subscriptions.auth) = (EXCLUDED.p256dh, EXCLUDED.auth)
         RETURNING id`, [user, endpoint, keys.p256dh, keys.auth],
      );
      return rows.length > 0;
    },
    async remove(user: number, endpoint: string) {
      await db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [user, endpoint]);
    },
    async removeDead(id: number) {
      await db.query('DELETE FROM push_subscriptions WHERE id = $1', [id]);
    },
    async recipients(kind: PushKind, id: number) {
      const { rows } = await db.query<{ id: number; endpoint: string; p256dh: string; auth: string; target: number }>(
        `SELECT s.id, s.endpoint, s.p256dh, s.auth, r.target FROM (${events[kind].recipients}) r
         JOIN staff_users u ON u.id = r.user_id AND u.active
         JOIN push_subscriptions s ON s.user_id = u.id
         WHERE $2 IN ('incoming', 'channel') OR (u.notification_settings ->> $2)::boolean`, [id, kind],
      );
      return rows;
    },
  };
}

export interface PushDelivery {
  publicKey: string;
  send(subscription: PushSubscription, payload: string): Promise<unknown>;
}

export function configurePush(env: NodeJS.ProcessEnv): PushDelivery | undefined {
  const { VAPID_SUBJECT: subject, VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = env;
  if (!publicKey && !privateKey) return;
  if (!subject || !publicKey || !privateKey) throw new Error('Set all three VAPID settings');
  setVapidDetails(subject, publicKey, privateKey);
  return {
    publicKey,
    send: (subscription, payload) => sendNotification(subscription, payload, {
      vapidDetails: { subject, publicKey, privateKey }, TTL: 300, timeout: 5000,
    }),
  };
}

export function pushDispatcher(store: ReturnType<typeof pushStore>, delivery?: PushDelivery) {
  return async (kind: PushKind, id: number) => {
    if (!delivery) return;
    try {
      const event = events[kind];
      await Promise.all((await store.recipients(kind, id)).map(async row => {
        if (!pushEndpoint(row.endpoint)) return;
        const payload = JSON.stringify({ body: event.body, url: event.link(row.target) });
        try {
          await delivery.send({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload);
        } catch (error) {
          const code = (error as { statusCode?: number })?.statusCode;
          if (code === 404 || code === 410) await store.removeDead(row.id);
          else console.error('Web Push delivery failed');
        }
      }));
    } catch {
      console.error('Could not dispatch Web Push');
    }
  };
}
