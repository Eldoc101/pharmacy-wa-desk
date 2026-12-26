import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import makeWASocket, {
  defaultReconnectPolicy, DisconnectReason, getContentType, jidNormalizedUser,
  normalizeMessageContent, toNumber, useMultiFileAuthState, WAMessageStatus,
} from '@whiskeysockets/baileys';
import type { ConnectionState as BaileysState, WAMessage, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { isGroupJid } from '../channel.js';
import type { ChannelMessage, ChannelStatus, GroupIdentity, ManagedChannelAdapter } from '../channel.js';
import { maxAvatarBytes } from '../avatars.js';

export function customerId(jid?: string | null): string | undefined {
  const direct = jidNormalizedUser(jid ?? '');
  // Businesses on Meta's hosted API (coexistence) arrive as <phone>@hosted: same phone number, same customer.
  if (/^\d+@(?:s\.whatsapp\.net|hosted)$/.test(direct)) return direct.split('@')[0];
  if (/^\d+@lid$/.test(direct)) return direct;
}

/** Why a message from this address is not a customer chat. Never includes the number itself. */
export function skipReason(jid: string): string {
  const server = jid.split('@')[1] ?? 'none';
  if (server === 'g.us') return 'group';
  if (jid === 'status@broadcast') return 'status';
  if (server === 'broadcast') return 'broadcast';
  if (server === 'newsletter') return 'newsletter';
  return 'address:' + server.replace(/[^a-z.]/g, '');
}

const skipLogEvery = 10 * 60_000;

async function resolveCustomerId(socket: WASocket, jid?: string | null, alternate?: string | null) {
  const primary = customerId(jid) ?? customerId(alternate);
  if (!primary?.endsWith('@lid')) return primary;
  const alt = customerId(alternate);
  if (alt && !alt.endsWith('@lid')) return alt;
  const mapped = await socket.signalRepository.lidMapping.getPNForLID(primary).catch(() => null);
  return customerId(mapped) ?? primary;
}

function contentOf(message: WAMessage): Pick<ChannelMessage, 'text' | 'type'> | undefined {
  const content = normalizeMessageContent(message.message);
  if (!content) return;
  const value = content.conversation ?? content.extendedTextMessage?.text;
  if (value != null) return { type: 'text', text: value };
  if (content.imageMessage) return { type: 'image', text: content.imageMessage.caption ?? undefined };
  if (content.audioMessage) return { type: content.audioMessage.ptt ? 'voice' : 'audio' };
  if (content.documentMessage) return { type: 'document', text: content.documentMessage.caption ?? undefined };
  if (content.videoMessage) return { type: 'video', text: content.videoMessage.caption ?? undefined };
  if (content.stickerMessage) return { type: 'sticker' };
  if (content.locationMessage || content.liveLocationMessage) {
    return { type: 'location', text: content.liveLocationMessage?.caption ?? undefined };
  }
  const key = getContentType(content);
  if (key && !['protocolMessage', 'messageContextInfo', 'reactionMessage'].includes(key)) {
    return { type: key.replace(/Message$/, '') };
  }
}

export class BaileysAdapter implements ManagedChannelAdapter {
  private socket?: WASocket;
  private current: ChannelStatus = { state: 'disconnected' };
  private incoming?: (message: ChannelMessage) => Promise<void>;
  private groups?: (groups: readonly GroupIdentity[]) => Promise<void>;
  private receipt?: (id: string, level: 1 | 2) => Promise<void>;
  private statusHandler?: (status: ChannelStatus) => Promise<void>;
  private pending = Promise.resolve();
  private skipped = new Map<string, { count: number; loggedAt: number }>();
  private groupSubjects = new Set<string>();
  private groupDirectoryReady = false;
  private nextGroupLookup = 0;

  /** Count silently skipped messages by reason and log a summary at most every 10 minutes per reason. */
  private skip(reason: string) {
    const now = Date.now();
    const entry = this.skipped.get(reason) ?? { count: 0, loggedAt: 0 };
    entry.count += 1;
    if (now - entry.loggedAt >= skipLogEvery) {
      console.info(`WhatsApp messages skipped (${reason}): ${entry.count}`);
      entry.count = 0;
      entry.loggedAt = now;
    }
    this.skipped.set(reason, entry);
  }
  private savingCredentials = Promise.resolve();

  constructor(readonly id: string, private readonly authDir: string, readonly label?: string) {}

  status(): ChannelStatus {
    return this.current;
  }

  onStatus(handler: (status: ChannelStatus) => Promise<void>): void {
    this.statusHandler = handler;
  }

  private setStatus(status: ChannelStatus): void {
    this.current = status;
    void this.statusHandler?.(status).catch(() => console.error('Could not store WhatsApp channel status'));
  }

  onIncoming(handler: (message: ChannelMessage) => Promise<void>): void {
    this.incoming = handler;
  }

  onGroups(handler: (groups: readonly GroupIdentity[]) => Promise<void>): void {
    this.groups = handler;
  }

  onReceipt(handler: (id: string, level: 1 | 2) => Promise<void>): void {
    this.receipt = handler;
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this.groupSubjects.clear();
    this.groupDirectoryReady = false;
    this.nextGroupLookup = 0;
    const socket = makeWASocket({
      auth: state,
      autoConnect: false,
      // Keep the QR available after a pairing timeout as well as after a paired connection drops.
      reconnect: context => defaultReconnectPolicy({ ...context, isLoggedIn: true }),
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      emitOwnEvents: false,
      shouldIgnoreJid: jid => {
        if (!/@(broadcast|newsletter)$/.test(jid) && (this.groups || !isGroupJid(jid))) return false;
        this.skip(skipReason(jid));
        return true;
      },
      getMessage: async () => undefined,
    });
    this.socket = socket;
    socket.ev.on('creds.update', () => {
      if (this.socket !== socket) return;
      this.savingCredentials = this.savingCredentials.then(saveCreds).catch(() => {
        console.error('Could not persist WhatsApp credentials');
      });
      if (this.current.state === 'connected') {
        const phone = this.phone(socket);
        if (phone && phone !== this.current.phone) this.setStatus({ state: 'connected', phone });
      }
    });
    socket.ev.on('connection.update', update => {
      if (this.socket === socket) this.updateConnection(socket, update);
    });
    const subjects = (entries: { id?: string; subject?: string }[]) => {
      if (this.socket !== socket || !this.groups) return;
      const groups = entries.flatMap(({ id, subject }) => isGroupJid(id) && subject ? [{ jid: id, subject }] : []);
      if (!groups.length) return;
      for (const { jid } of groups) this.groupSubjects.add(jid);
      this.pending = this.pending.then(() => this.groups?.(groups)).catch(() => {
        console.error('Could not record WhatsApp group names');
      });
    };
    socket.ev.on('groups.upsert', subjects);
    socket.ev.on('groups.update', subjects);
    socket.ev.on('messages.upsert', ({ messages }) => {
      if (this.socket !== socket) return;
      this.pending = this.pending.then(async () => {
        for (const raw of messages) {
          try {
            await this.receive(socket, raw);
          } catch {
            console.error('Could not record WhatsApp message');
          }
        }
      });
    });
    socket.ev.on('messages.update', updates => {
      if (this.socket !== socket) return;
      this.pending = this.pending.then(async () => {
        for (const { key, update } of updates) {
          if (!key.id || !key.fromMe || !customerId(key.remoteJid) || update.status == null) continue;
          if (update.status < WAMessageStatus.DELIVERY_ACK) continue;
          try {
            await this.receipt?.(key.id, update.status >= WAMessageStatus.READ ? 2 : 1);
          } catch {
            console.error('Could not record WhatsApp receipt');
          }
        }
      });
    });
    this.current = { state: 'connecting' };
    void socket.connect().catch(() => {
      if (this.socket === socket && this.current.state === 'connecting') this.setStatus({ state: 'disconnected' });
    });
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.current = { state: 'disconnected' };
    try {
      await socket?.end(undefined);
    } finally {
      await Promise.all([this.pending, this.savingCredentials]);
    }
  }

  async logout(): Promise<void> {
    if (!this.socket || this.current.state !== 'connected') throw new Error('Channel is disconnected');
    await this.socket.logout();
  }

  async resetAuth(): Promise<void> {
    if (this.socket) throw new Error('Stop the channel before clearing authentication');
    const files = await readdir(this.authDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const authFile = /^(?:creds|(?:pre-key|session|sender-key(?:-memory)?|app-state-sync-(?:key|version)|lid-mapping|device-list|tctoken|identity-key)-.+)\.json(?:\.(?:tmp|bak))?$/;
    await Promise.all(files.filter(file => file.isFile() && authFile.test(file.name))
      .map(file => rm(join(this.authDir, file.name), { force: true })));
  }

  async profilePicture(waId: string): Promise<Buffer | undefined> {
    const socket = this.socket;
    if (!socket || this.current.state !== 'connected') throw new Error('Channel is disconnected');
    const group = isGroupJid(waId);
    if (!group && !/^\d{1,20}(?:@lid)?$/.test(waId)) return;
    const jid = group || waId.endsWith('@lid') ? waId : waId + '@s.whatsapp.net';
    const timer = new AbortController();
    let raw: string | undefined;
    try {
      raw = await Promise.race([
        socket.profilePictureUrl(jid, 'preview', 3500),
        delay(4000, undefined, { ref: false, signal: timer.signal }).then(() => {
          throw new Error('Profile picture lookup timed out');
        }),
      ]);
    } catch (error) {
      const code = (error as { output?: { statusCode?: number } }).output?.statusCode;
      if (code === 401 || code === 403 || code === 404) return;
      throw error;
    } finally {
      timer.abort();
    }
    if (!raw) return;
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !/^(?:[a-z\d-]+\.)*(?:whatsapp\.net|fbcdn\.net)$/i.test(url.hostname)) {
      throw new Error('Unexpected profile picture host');
    }
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxAvatarBytes) {
      await response.body?.cancel();
      throw new Error('Profile picture unavailable');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxAvatarBytes) throw new Error('Profile picture is too large');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, size);
  }

  async sendText(to: string, text: string): Promise<ChannelMessage> {
    const socket = this.socket;
    if (!socket || this.current.state !== 'connected') throw new Error('Channel is disconnected');
    const group = isGroupJid(to);
    const jid = group || to.endsWith('@lid') ? to : `${to.replace(/^\+/, '')}@s.whatsapp.net`;
    const sent = await socket.sendMessage(jid, { text });
    const id = sent?.key.id;
    if (!id) throw new Error('WhatsApp message ID unavailable');
    return {
      direction: 'outgoing', conversation: group ? 'group' : 'direct', type: 'text', text,
      customerWaId: group ? jid : customerId(jid)!, whatsappMessageId: id,
      group: group ? { senderWaId: this.phone(socket) ?? customerId(socket.user?.id), senderName: socket.user?.name } : undefined,
      timestamp: new Date(toNumber(sent.messageTimestamp) * 1000 || Date.now()),
    };
  }

  private phone(socket: WASocket): string | undefined {
    const advertised = socket.user?.phoneNumber;
    for (const address of [advertised, socket.user?.id]) {
      if (address && /^\+?[1-9]\d{1,14}$/.test(address)) return address.replace(/^\+/, '');
      const id = customerId(address);
      if (id && !id.endsWith('@lid')) return id;
    }
  }

  private updateConnection(socket: WASocket, { connection, lastDisconnect, qr, isNewLogin }: Partial<BaileysState>): void {
    if (connection === 'close') {
      const error = lastDisconnect?.error as { output?: { statusCode?: number } } | undefined;
      this.setStatus({ state: error?.output?.statusCode === DisconnectReason.loggedOut ? 'logged_out' : 'disconnected' });
    } else if (connection === 'open') {
      this.setStatus({ state: 'connected', phone: this.phone(socket) });
      // Baileys publishes the directory through groups.update. No message-history sync is enabled.
      if (this.groups) {
        this.groupDirectoryReady = false;
        void socket.groupFetchAllParticipating().catch(() => {}).finally(() => {
          if (this.socket === socket) this.groupDirectoryReady = true;
        });
      }
    } else if (qr && qr !== this.current.qr) {
      this.setStatus({ state: 'awaiting_scan', qr });
    } else if (isNewLogin || (connection === 'connecting' && !qr)) {
      this.setStatus({ state: 'connecting' });
    }
  }

  private async receive(socket: WASocket, raw: WAMessage): Promise<void> {
    const { remoteJid, remoteJidAlt, participant, participantAlt, fromMe, id } = raw.key;
    if (!remoteJid || !id) return;
    if (/@(broadcast|newsletter)$/.test(remoteJid)) return this.skip(skipReason(remoteJid));
    const group = isGroupJid(remoteJid);
    if (!group && !customerId(remoteJid) && !customerId(remoteJidAlt)) return this.skip(skipReason(remoteJid));
    if (!raw.message) return this.skip(raw.messageStubType ? 'unreadable:' + raw.messageStubType : 'empty');
    const messageContent = contentOf(raw);
    if (!messageContent) return;
    // A new group can send before its subject update arrives. Limit fallback lookups across the channel.
    if (group && this.groupDirectoryReady && !this.groupSubjects.has(remoteJid) && Date.now() >= this.nextGroupLookup) {
      this.nextGroupLookup = Date.now() + 15_000;
      void socket.groupMetadata(remoteJid).then(({ id, subject }) => {
        if (this.socket === socket) socket.ev.emit('groups.update', [{ id, subject }]);
      }).catch(() => {});
    }
    const customerWaId = group ? remoteJid : await resolveCustomerId(socket, remoteJid, remoteJidAlt);
    if (!customerWaId) return;
    const senderWaId = group
      ? await resolveCustomerId(socket, participant ?? (fromMe ? socket.user?.id : undefined), participantAlt)
      : undefined;
    await this.incoming?.({
      ...messageContent, customerWaId, conversation: group ? 'group' : 'direct',
      direction: fromMe ? 'outgoing' : 'incoming',
      customerDisplayName: group || fromMe ? undefined : raw.pushName ?? undefined,
      group: group ? { senderWaId, senderName: fromMe ? (socket.user?.name ?? raw.pushName ?? undefined) : raw.pushName ?? undefined } : undefined,
      whatsappMessageId: id,
      timestamp: new Date(toNumber(raw.messageTimestamp) * 1000 || Date.now()),
    });
  }
}
