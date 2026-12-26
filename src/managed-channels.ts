import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { ChannelStatus, ConnectionState, ManagedChannelAdapter } from './channel.js';
import type { Database } from './db.js';

interface SavedChannel {
  id: string;
  label: string;
  legacy_auth_dir: string | null;
  enabled: boolean;
  show_groups: boolean;
  state: ConnectionState;
  phone: string | null;
  last_connected_at: Date | null;
  outage_reported: boolean;
}

export function channelStore(db: Database) {
  return {
    async initialize(id: string, label: string, authDir: string) {
      await db.query(
        'INSERT INTO whatsapp_channels (id, label, legacy_auth_dir) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, label, authDir],
      );
      return (await db.query<SavedChannel>('SELECT * FROM whatsapp_channels ORDER BY created_at, id')).rows;
    },
    async add(id: string, label: string) {
      return (await db.query<SavedChannel>(
        'INSERT INTO whatsapp_channels (id, label) VALUES ($1, $2) RETURNING *', [id, label],
      )).rows[0];
    },
    async save(channel: SavedChannel, notify: boolean) {
      return db.transaction(async tx => {
        await tx.query(
          `UPDATE whatsapp_channels SET label = $2, enabled = $3, state = $4, phone = $5,
             last_connected_at = $6, outage_reported = $7, show_groups = $8 WHERE id = $1`,
          [channel.id, channel.label, channel.enabled, channel.state, channel.phone,
            channel.last_connected_at, channel.outage_reported, channel.show_groups],
        );
        if (!notify) return [];
        const { rows } = await tx.query<{ id: number }>(
          `INSERT INTO channel_notifications (user_id, state)
           SELECT id, $1 FROM staff_users WHERE active AND role = 'admin' RETURNING id`, [channel.state],
        );
        return rows.map(row => row.id);
      });
    },
  };
}

export const channelActions = ['start', 'stop', 'relink', 'logout'] as const;
type ChannelAction = typeof channelActions[number];
type AdapterFactory = (id: string, authDir: string) => ManagedChannelAdapter;
const summary = ({ id, label, state }: SavedChannel) => ({ id, label, state });
const details = (channel: SavedChannel) => ({
  ...summary(channel), enabled: channel.enabled, phone: channel.phone, last_connected_at: channel.last_connected_at,
  show_groups: channel.show_groups,
});

export async function openChannels(
  store: ReturnType<typeof channelStore>,
  legacy: { id: string; label: string; authDir: string },
  makeAdapter: AdapterFactory,
) {
  const root = resolve(legacy.authDir);
  const initial = await store.initialize(legacy.id, legacy.label, root);
  const legacyId = initial.find(row => row.legacy_auth_dir !== null)!.id;
  const rows = new Map(initial.map(row => [row.id, row]));
  const adapters = new Map<string, ManagedChannelAdapter>();
  const queue = new Map<string, Promise<unknown>>();
  let bind: ((adapter: ManagedChannelAdapter) => void) | undefined;
  let changed: ((alerts: number[]) => void) | undefined;
  let closing = false;

  async function serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (queue.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
    queue.set(id, result);
    try {
      return await result;
    } finally {
      if (queue.get(id) === result) queue.delete(id);
    }
  }

  async function save(row: SavedChannel, notify = false) {
    const alerts = await store.save(row, notify);
    rows.set(row.id, row);
    changed?.(alerts);
    return row;
  }

  async function transition(row: SavedChannel, { state, phone }: ChannelStatus, enabled = row.enabled) {
    // Keep an outage visible while the adapter retries.
    if (state === 'connecting' && row.state === 'disconnected') return row;
    phone = phone && /^\+?[1-9]\d{1,14}$/.test(phone) ? phone.replace(/^\+/, '') : undefined;
    if (row.state === state && row.enabled === enabled && (!phone || row.phone === phone)) return row;
    const notify = (state === 'logged_out' && row.state !== 'logged_out') ||
      (state === 'disconnected' && Boolean(row.last_connected_at) && !row.outage_reported);
    return save({
      ...row, state, enabled, phone: phone ?? row.phone,
      last_connected_at: state === 'connected' && row.state !== 'connected' ? new Date() : row.last_connected_at,
      outage_reported: state === 'connected' ? false : row.outage_reported || notify,
    }, notify);
  }

  async function stopAdapter(id: string) {
    const adapter = adapters.get(id);
    adapters.delete(id);
    await adapter?.close();
  }

  async function connect(row: SavedChannel, reset = false) {
    const id = row.id;
    // The original env channel lives at AUTH_DIR itself. Use today's AUTH_DIR, not the absolute path saved at
    // first start, so moving the data to another folder or server keeps the login.
    const adapter = makeAdapter(id, row.legacy_auth_dir !== null ? root : join(root, id));
    if (reset) await adapter.resetAuth();
    await save({ ...row, enabled: true, state: 'connecting', phone: reset ? null : row.phone });
    bind?.(adapter);
    adapters.set(id, adapter);
    let reported = false;
    adapter.onStatus(async status => {
      if (closing) return;
      reported = true;
      await serialize(id, async () => {
        if (!closing && adapters.get(id) === adapter) {
          await transition(rows.get(id)!, status, status.state !== 'logged_out');
        }
      });
    });
    try {
      await adapter.connect();
    } catch {
      await stopAdapter(id);
      console.error('Could not start WhatsApp channel');
      return transition(rows.get(id)!, { state: 'disconnected' });
    }
    // Apply a synchronous snapshot only if there are no ordered events waiting.
    return reported ? rows.get(id)! : transition(rows.get(id)!, adapter.status());
  }

  return {
    legacyId,
    states: () => Array.from(rows.values(), summary),
    get: (id: string) => rows.get(id)?.enabled ? adapters.get(id) : undefined,
    adminList: () => Array.from(rows.values(), details),
    pairing(id: string) {
      const row = rows.get(id);
      if (!row) return;
      const status = adapters.get(id)?.status();
      return { channel: details(row), qr: status?.state === 'awaiting_scan' ? status.qr : undefined };
    },
    onAdapter(handler: NonNullable<typeof bind>) { bind = handler; },
    onChange(handler: NonNullable<typeof changed>) { changed = handler; },
    async start() {
      await Promise.all(initial.filter(row => row.enabled && row.state !== 'logged_out')
        .map(row => serialize(row.id, () => connect(rows.get(row.id)!))));
    },
    async close() {
      closing = true;
      await Promise.allSettled(queue.values());
      const results = await Promise.allSettled(Array.from(adapters.keys(), stopAdapter));
      if (results.some(result => result.status === 'rejected')) throw new Error('Could not stop WhatsApp channels');
    },
    async add(label: string) {
      const id = randomUUID();
      return serialize(id, async () => details(await connect(await store.add(id, label))));
    },
    async rename(id: string, label: string) {
      return serialize(id, async () => {
        const row = rows.get(id);
        if (row) return details(await save({ ...row, label }));
      });
    },
    async setGroups(id: string, show_groups: boolean) {
      return serialize(id, async () => {
        const row = rows.get(id);
        if (row) return details(row.show_groups === show_groups ? row : await save({ ...row, show_groups }));
      });
    },
    async act(id: string, action: ChannelAction) {
      return serialize(id, async () => {
        const row = rows.get(id);
        if (!row) return;
        if (action === 'stop') {
          if (!row.enabled) return details(row);
          const paused = await transition(row, { state: 'disconnected' }, false);
          await stopAdapter(id);
          return details(paused);
        }
        if (action === 'start') {
          if (row.state === 'logged_out') return 'relink_required';
          if (adapters.has(id) && row.state !== 'disconnected') return details(row);
          await stopAdapter(id);
          return details(await connect(row));
        }
        if (action === 'relink') {
          if (row.state === 'awaiting_scan' || row.state === 'connecting') return details(row);
          if (row.state !== 'logged_out') return 'logout_required';
          await stopAdapter(id);
          return details(await connect(row, true));
        }
        const adapter = adapters.get(id);
        if (row.state === 'logged_out') return details(row);
        if (!adapter || adapter.status().state !== 'connected') return 'connection_required';
        await adapter.logout();
        try {
          return details(await transition(row, { state: 'logged_out' }, false));
        } finally {
          await stopAdapter(id);
        }
      });
    },
  };
}

export type ManagedChannels = Awaited<ReturnType<typeof openChannels>>;
