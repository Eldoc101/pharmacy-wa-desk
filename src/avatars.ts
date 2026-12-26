import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import sharp from 'sharp';
import type { ChannelAdapter } from './channel.js';
import type { Database } from './db.js';
import { groupsEnabled } from './groups.js';

export const maxAvatarBytes = 2 * 1024 * 1024;
const dayMs = 24 * 60 * 60 * 1000;
type GroupAvatar = 'group' | 'member';
type Address = { channel_id: string; wa_id: string; kind?: GroupAvatar };
const groupTables = { group: ['whatsapp_groups', 'jid'], member: ['whatsapp_group_members', 'wa_id'] } as const;

export function avatarStore(db: Database) {
  return {
    async claim({ channel_id, wa_id, kind }: Address, now: Date, manual: boolean) {
      const cutoff = new Date(now.valueOf() - dayMs);
      if (kind) {
        const [table, address] = groupTables[kind];
        return (await db.query<{ avatar_version: string | null }>(
          `UPDATE ${table} SET avatar_checked_at = $3 WHERE channel_id = $1 AND ${address} = $2
           AND (avatar_checked_at IS NULL OR avatar_checked_at <= $4) RETURNING avatar_version`,
          [channel_id, wa_id, now, cutoff],
        )).rows[0];
      }
      return (await db.query<{ avatar_version: string | null }>(
        `UPDATE customers c SET avatar_checked_at = $3
         FROM contacts p WHERE c.contact_id = p.id AND c.channel_id = $1 AND c.wa_id = $2
         AND ($5 OR (NOT p.blocked AND (c.avatar_checked_at IS NULL OR c.avatar_checked_at <= $4)))
         RETURNING c.avatar_version`, [channel_id, wa_id, now, cutoff, manual],
      )).rows[0];
    },
    async setPicture({ channel_id, wa_id, kind }: Address, version: string | null) {
      const [table, address] = kind ? groupTables[kind] : ['customers', 'wa_id'];
      await db.query(`UPDATE ${table} SET avatar_version = $3 WHERE channel_id = $1 AND ${address} = $2`,
        [channel_id, wa_id, version]);
    },
    async picture(contact: number) {
      return (await db.query<Address>('SELECT channel_id, wa_id FROM contact_avatars WHERE contact_id = $1', [contact])).rows[0];
    },
    async groupPicture(group: number, member?: number): Promise<Address | undefined> {
      const { rows: [address] } = member === undefined
        ? await db.query<Address>(
          `SELECT g.channel_id, g.jid AS wa_id FROM whatsapp_groups g
           WHERE g.id = $1 AND g.avatar_version IS NOT NULL AND ${groupsEnabled}`, [group],
        )
        : await db.query<Address>(
          `SELECT p.channel_id, p.wa_id FROM whatsapp_group_members p
           JOIN whatsapp_groups g ON g.id = $1 AND g.channel_id = p.channel_id
           WHERE p.id = $2 AND p.avatar_version IS NOT NULL AND ${groupsEnabled}
             AND EXISTS (SELECT 1 FROM whatsapp_group_messages m WHERE m.group_id = g.id AND m.member_id = p.id)`,
          [group, member],
        );
      return address && { ...address, kind: member === undefined ? 'group' : 'member' };
    },
    async addresses(contact: number) {
      return (await db.query<Address>(
        `SELECT c.channel_id, c.wa_id FROM customers c
         WHERE c.contact_id = $1
         ORDER BY (c.avatar_version IS NOT NULL) DESC, c.avatar_checked_at DESC NULLS LAST, c.channel_id, c.wa_id`,
        [contact],
      )).rows;
    },
  };
}

function pathComponent(value: string) {
  if (/^[\w@-]{1,100}$/.test(value) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)) return value;
  return '~' + createHash('sha256').update(value).digest('hex');
}

export interface AvatarOptions {
  dataDir?: string;
  intervalMs?: number;
  now?: () => Date;
}

export function avatarService(
  store: ReturnType<typeof avatarStore>,
  getAdapter: (id: string) => ChannelAdapter | undefined,
  publish: () => void,
  stop?: AbortSignal,
  options: AvatarOptions = {},
) {
  const root = resolve(options.dataDir ?? './data', 'avatars');
  const interval = options.intervalMs ?? 15_000; // Four lookups per minute across all channels.
  const now = options.now ?? (() => new Date());
  const pending = new Map<string, { address: Address; manual: boolean }>();
  let activeKey: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextLookup = 0;
  stop?.addEventListener('abort', () => {
    clearTimeout(timer);
    pending.clear();
  }, { once: true });

  const filename = (address: Address) => join(root, pathComponent(address.channel_id), address.kind ?? '',
    pathComponent(address.wa_id) + '.jpg');
  function read(address?: Address) {
    if (!address) return;
    return readFile(filename(address)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  }
  const adapterFor = (address: Address) => {
    const adapter = getAdapter(address.channel_id);
    if (adapter?.profilePicture && adapter.status().state === 'connected') return adapter;
  };

  function schedule() {
    if (timer || activeKey || stop?.aborted || !pending.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, Math.max(0, Math.ceil(nextLookup - performance.now())));
    timer.unref();
  }

  async function update(address: Address, picture: Buffer | undefined, previous: string | null) {
    const path = filename(address);
    if (!picture) {
      if (!previous) return;
      await store.setPicture(address, null);
      publish();
      await rm(path, { force: true });
      return;
    }
    if (picture.length > maxAvatarBytes) return;
    const image = sharp(picture, { limitInputPixels: 4_000_000 });
    const { format } = await image.metadata();
    if (format !== 'jpeg' && format !== 'png' && format !== 'webp') return;
    const thumbnail = await image.autoOrient().resize(128, 128, { fit: 'cover' }).flatten().jpeg({ quality: 82 }).toBuffer();
    const version = randomUUID();
    const temp = path + '.' + version + '.tmp';
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(temp, thumbnail, { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
      await store.setPicture(address, version);
      publish();
    } finally {
      await rm(temp, { force: true });
    }
  }

  async function run() {
    const entry = Array.from(pending).find(([, job]) => job.manual) ?? pending.entries().next().value;
    if (!entry || stop?.aborted) return;
    const [key, { address, manual }] = entry;
    activeKey = key;
    pending.delete(key);
    try {
      const adapter = adapterFor(address);
      if (!adapter) return;
      const claimed = await store.claim(address, now(), manual);
      if (!claimed || stop?.aborted) return;
      nextLookup = performance.now() + interval;
      const picture = await adapter.profilePicture!(address.wa_id);
      if (!stop?.aborted) await update(address, picture, claimed.avatar_version);
    } catch {
      // Temporary errors keep the last cached picture. The attempt still counts towards the daily limit.
    } finally {
      activeKey = undefined;
      schedule();
    }
  }

  function enqueue(address: Address, manual: boolean) {
    if (stop?.aborted || !adapterFor(address)) return false;
    const key = JSON.stringify([address.channel_id, address.wa_id, address.kind]);
    if (key === activeKey) return true;
    const existing = pending.get(key);
    if (existing) {
      existing.manual ||= manual;
      return true;
    }
    if (pending.size >= 32) {
      const automatic = manual ? Array.from(pending).find(([, job]) => !job.manual) : undefined;
      if (!automatic) return false;
      pending.delete(automatic[0]);
    }
    pending.set(key, { address, manual });
    schedule();
    return true;
  }

  return {
    activity(channel_id: string, wa_id: string, kind?: GroupAvatar) {
      enqueue({ channel_id, wa_id, kind }, false);
    },
    async refresh(contact: number) {
      const address = (await store.addresses(contact)).find(adapterFor);
      if (!address) return 'unavailable';
      return enqueue(address, true) ? 'queued' : 'busy';
    },
    async read(contact: number) {
      return read(await store.picture(contact));
    },
    async readGroup(group: number, member?: number) {
      return read(await store.groupPicture(group, member));
    },
  };
}

export type AvatarService = ReturnType<typeof avatarService>;
