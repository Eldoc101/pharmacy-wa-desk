import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import QRCode from 'qrcode';
import type { ChannelAdapter } from './channel.js';
import { isGroupJid } from './channel.js';
import type { MessageStore } from './db.js';
import { installBoard } from './board.js';
import type { BoardOptions } from './board.js';
import type { ManagedChannels } from './managed-channels.js';
import { avatarService } from './avatars.js';

function hash(value: string) {
  return createHash('sha256').update(value).digest();
}

export function createApp(
  channel: ManagedChannels | ChannelAdapter | readonly ChannelAdapter[], store: MessageStore, token: string, host: string,
  board?: BoardOptions,
) {
  const app = express();
  app.disable('x-powered-by');
  const expected = hash(`Bearer ${token}`);
  const local = host === '127.0.0.1' || host === '::1';
  const managed = 'legacyId' in channel ? channel : undefined;
  const adapters: readonly ChannelAdapter[] = 'legacyId' in channel ? [] : 'id' in channel ? [channel] : channel;
  const staticAdapters = new Map(adapters.map(adapter => [adapter.id, adapter]));
  const primary = managed?.legacyId ?? adapters[0].id;
  const getAdapter = (id: string) => managed?.get(id) ?? staticAdapters.get(id);
  const states = managed?.states ?? (() => adapters.map(adapter => ({
    id: adapter.id, label: adapter.label ?? adapter.id, state: adapter.status().state,
  })));
  const selectedChannel = (value: unknown) => states().find(item => item.id === (value === undefined ? primary : value));
  const sends = new Map<string, Promise<unknown>>();
  async function serializeSend<T>(channel: string, customer: string, send: () => Promise<T>) {
    const key = JSON.stringify([channel, customer.replace(/^\+/, '')]);
    const pending = (sends.get(key) ?? Promise.resolve()).catch(() => {}).then(send);
    sends.set(key, pending);
    try {
      return await pending;
    } finally {
      if (sends.get(key) === pending) sends.delete(key);
    }
  }

  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const avatars = board ? avatarService(store.avatars, getAdapter, () => staff?.publish(), board.shutdown, board.avatars) : undefined;
  const staff = board && avatars ? installBoard(app, { getAdapter, states, managed }, store, board, serializeSend, avatars) : undefined;
  function bindAdapter(current: ChannelAdapter) {
    if (staff) current.onGroups?.(async identities => {
      if (await store.groups.observe(current.id, identities)) staff.publish();
      for (const { jid } of identities) {
        if (isGroupJid(jid)) avatars?.activity(current.id, jid, 'group');
      }
    });
    if (staff) current.onReceipt?.(async (id, level) => {
      if (await store.conversations.channelReceipt(current.id, id, level)) staff.publish();
    });
    current.onIncoming(async message => {
      if (message.conversation === 'group') {
        if (staff && await store.groups.record(current.id, message)) {
          avatars?.activity(current.id, message.customerWaId, 'group');
          if (message.group?.senderWaId) avatars?.activity(current.id, message.group.senderWaId, 'member');
          staff.publish();
        }
        return;
      }
      if (message.conversation !== 'direct' || isGroupJid(message.customerWaId)) return;
      const saved = await store.receive(current.id, message);
      if (!saved) return;
      if (staff) {
        avatars?.activity(current.id, saved.customer_wa_id);
        const incoming = message.direction === 'incoming' && await store.visibleIncoming(saved.id);
        staff.publish(incoming);
        if (incoming) staff.incoming(saved.id);
      }
    });
  }
  adapters.forEach(bindAdapter);
  managed?.onAdapter(bindAdapter);

  app.use(async (req, res, next) => {
    const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.get('host') ?? '');
    if (timingSafeEqual(hash(req.get('authorization') ?? ''), expected)) return next();
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/qr') {
      const account = await staff?.signedIn(req);
      const localQr = !staff && local && loopbackHost && !req.get('x-forwarded-host');
      if (localQr || account?.role === 'admin') return next();
      if (account) return res.status(403).json({ error: 'Admin session required' });
    }
    res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Bearer token required' });
  });

  app.get('/health', (req, res) => {
    const channel = selectedChannel(req.query.channel_id);
    if (!channel) return res.status(404).json({ error: 'Unknown channel' });
    res.json({ channel_id: channel.id, state: channel.state });
  });

  app.get('/qr', async (req, res) => {
    const channel = selectedChannel(req.query.channel_id);
    if (!channel) return res.status(404).json({ error: 'Unknown channel' });
    const { state, qr } = getAdapter(channel.id)?.status() ?? { state: channel.state };
    if (!qr) {
      res.status(404).json({ state, error: 'No QR code available' });
      return;
    }
    res.type('png').send(await QRCode.toBuffer(qr, { scale: 6 }));
  });

  app.get('/messages', async (req, res) => {
    const raw = req.query.limit ?? '50';
    const limit = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      res.status(400).json({ error: 'limit must be an integer from 1 to 200' });
      return;
    }
    const channel = selectedChannel(req.query.channel_id);
    if (!channel) return res.status(404).json({ error: 'Unknown channel' });
    res.json(await store.latest(channel.id, limit));
  });

  app.post('/send', express.json({ limit: '64kb' }), async (req, res) => {
    const { to, text, mode, channel_id: requested } = req.body ?? {};
    if (typeof to !== 'string' || !/^(?:\+?[1-9]\d{1,14}|\d{1,20}@lid)$/.test(to) ||
        (mode !== undefined && mode !== 'reply') ||
        typeof text !== 'string' || !text.trim() || text.includes('\0') || text.length > 4096) {
      res.status(400).json({ error: 'Provide an international phone number or stored LID and 1–4096 characters of text' });
      return;
    }
    const channel = selectedChannel(requested);
    if (!channel) return res.status(404).json({ error: 'Unknown channel' });
    await serializeSend(channel.id, to, async () => {
      const adapter = getAdapter(channel.id);
      if (adapter?.status().state !== 'connected') {
        res.status(503).json({ error: 'Channel is not connected' });
        return;
      }

      let message;
      try {
        message = await adapter.sendText(to, text);
      } catch {
        console.error('WhatsApp send failed');
        res.status(502).json({ error: 'WhatsApp did not confirm the send' });
        return;
      }
      try {
        const saved = await store.save(adapter.id, message, undefined, 'system');
        avatars?.activity(adapter.id, saved.customer_wa_id);
        staff?.publish();
        res.status(201).json(saved);
      } catch {
        console.error('Could not store confirmed WhatsApp send');
        res.status(500).json({ error: 'Message sent but storage failed', whatsapp_message_id: message.whatsappMessageId });
      }
    });
  });

  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
    console.error('HTTP request failed');
    res.status(500).json({ error: 'Internal server error' });
  };
  app.use(handleError);
  return app;
}
