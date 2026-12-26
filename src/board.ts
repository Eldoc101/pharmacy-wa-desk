import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Express, Request, Response } from 'express';
import QRCode from 'qrcode';
import type { ChannelAdapter, ConnectionState } from './channel.js';
import { channelActions } from './managed-channels.js';
import type { ManagedChannels } from './managed-channels.js';
import { normalizeUsername, validPassword } from './accounts.js';
import type { User } from './accounts.js';
import { stages } from './db.js';
import type { MessageStore, Stage } from './db.js';
import { taskFilters } from './tasks.js';
import type { TaskFields } from './tasks.js';
import {
  messageShortageItems, selectedShortageItems, shortageDetails, shortageDraft, shortageFilters, shortageFollowups,
  shortageItem, shortageItems,
} from './shortages.js';
import { pushDispatcher, pushEndpoint, pushSubscription } from './push.js';
import type { PushDelivery } from './push.js';
import { installProductRoutes } from './product-routes.js';
import { snoozePresets, validLocalTime } from './conversation.js';
import type { AvatarOptions, AvatarService } from './avatars.js';

export interface BoardOptions {
  trustProxy?: string;
  shutdown?: AbortSignal;
  reminderIntervalMs?: number;
  snoozeIntervalMs?: number;
  push?: PushDelivery;
  avatars?: AvatarOptions;
}

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const cookieName = 'pharmacy_session';
const expired = 'انتهت الجلسة. سجّل الدخول مرة أخرى.';
const missing = 'التذكرة غير موجودة.';
const invalid = 'تحقق من البيانات المدخلة.';
type SerializeSend = <T>(channel: string, customer: string, send: () => Promise<T>) => Promise<T>;
const validText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && Boolean(value.trim()) && !value.includes('\0');

function loginPage(res: Response, status: number, error = '', next = '/', challenge = '') {
  res.status(status).send(`<!doctype html>
<html lang="ar" dir="ltr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f5f5f5">
<title>دخول فريق الصيدلية</title><script src="/assets/theme.js"></script>
  <link rel="stylesheet" href="/assets/heroui.css">
  <link rel="stylesheet" href="/assets/board.css">
<link rel="manifest" href="/manifest.webmanifest"><script src="/assets/pwa.js" defer></script></head>
<body class="login"><main class="card card--default" dir="rtl"><header class="login-header"><h1>محادثات الصيدلية</h1><button class="button button--ghost button--sm" type="button" data-theme-toggle aria-pressed="false">الوضع الداكن</button></header>
<p id="offline" class="offline alert alert--warning" role="status" hidden>تعذّر الاتصال بالخادم. اتأكد من الإنترنت وحاول تاني.</p>
${error ? `<p role="alert" class="error alert alert--danger">${error}</p>` : ''}
<form class="stack" method="post" action="/login">
<input type="hidden" name="next" value="${next}">
${challenge ? `<input type="hidden" name="challenge" value="${challenge}">
<label class="label" for="code">رمز تطبيق التحقق أو كود الاسترداد</label>
<input class="input" id="code" name="code" dir="ltr" autocomplete="one-time-code" maxlength="32" required autofocus>
<a class="link" href="/login">الرجوع لتسجيل الدخول</a>` : `
<label class="label" for="username">اسم المستخدم</label>
<input class="input" id="username" name="username" dir="auto" autocomplete="username" maxlength="40" required autofocus>
<label class="label" for="password">كلمة المرور</label>
<input class="input" type="password" id="password" name="password" autocomplete="current-password" maxlength="256" required>`}
<button class="primary button button--primary" type="submit">${challenge ? 'تأكيد الدخول' : 'دخول'}</button>
</form></main></body></html>`);
}

function error(res: Response, status: number, message: string) {
  return res.status(status).json({ error: message });
}

function numberParam(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return 0;
  const id = Number(value);
  return id <= 2147483647 ? id : 0;
}

function loginTarget(ticket: unknown, task: unknown, handover: unknown, message?: unknown) {
  if (numberParam(ticket)) return '/?ticket=' + Number(ticket) + (numberParam(message) ? '&message=' + Number(message) : '');
  if (numberParam(task)) return '/?task=' + Number(task) + '#tasks-page';
  if (numberParam(handover)) return '/?handover=' + Number(handover) + '#handover-page';
  return '/';
}

function loginRedirect(value: unknown) {
  if (typeof value !== 'string' || value.length > 80 || !value.startsWith('/?')) return '/';
  const params = new URLSearchParams(value.slice(2).split('#', 1)[0]);
  return loginTarget(params.get('ticket'), params.get('task'), params.get('handover'), params.get('message'));
}

function numericId(value: unknown): value is number {
  return typeof value === 'number' && Boolean(numberParam(String(value)));
}

function taskFields(body: unknown): TaskFields | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const { title, notes, owner, due } = body as Record<string, unknown>;
  if (title !== undefined && (!validText(title, 360) || [...title.trim()].length > 180)) return;
  if (notes !== undefined && (typeof notes !== 'string' || notes.length > 4000 || notes.includes('\0'))) return;
  if (owner !== undefined && owner !== null && !numericId(owner)) return;
  if (due !== undefined && due !== null) {
    if (typeof due !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(due)) return;
    const parsed = new Date(due + 'Z');
    if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 16) !== due) return;
  }
  return { title: title?.trim(), notes, owner, due };
}

export function installBoard(
  app: Express, channels: {
    getAdapter(id: string): ChannelAdapter | undefined;
    states(): { id: string; label: string; state: ConnectionState }[];
    managed?: ManagedChannels;
  },
  store: MessageStore, options: BoardOptions, serializeSend: SerializeSend, avatars: AvatarService,
) {
  if (options.trustProxy) app.set('trust proxy', options.trustProxy);
  const push = pushDispatcher(store.push, options.push);
  const { states, managed } = channels;
  const sessionKey = (req: Request) => req.get('cookie')?.match(/(?:^|;\s*)pharmacy_session=([a-f0-9]{64})(?:;|$)/)?.[1] ?? '';
  const signedIn = (req: Request) => store.accounts.session(sessionKey(req));
  const user = (res: Response): User => res.locals.user;
  const failures = new Map<string, number>();
  let failureWindowEnd = 0;
  let totalFailures = 0;
  const listeners = new Map<Response, { token: string; userId: number }>();
  const typing = new Map<number, Map<number, { name: string; timer: ReturnType<typeof setTimeout> }>>();
  const presence = (id: number) => Array.from(typing.get(id) ?? [], ([id, value]) => ({ id, name: value.name }));
  const sendEvent = (event: string, data: unknown, omitUser?: number) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [res, listener] of listeners) {
      if (listener.userId !== omitUser && !res.write(frame)) res.destroy();
    }
  };
  const publish = (incoming = false) => sendEvent('update', incoming ? { incoming: true } : {});
  managed?.onChange(alerts => {
    publish();
    for (const id of alerts) void push('channel', id);
  });
  async function deliverSnoozePush() {
    if (options.shutdown?.aborted) return;
    try {
      const notifications = await store.conversations.claimWakePush();
      if (!options.shutdown?.aborted) for (const notification of notifications) void push('snooze', notification);
    } catch {
      if (!options.shutdown?.aborted) console.error('Could not deliver snooze notifications');
    }
  }
  let waking = false;
  const snoozeTimer = setInterval(async () => {
    if (waking || options.shutdown?.aborted) return;
    waking = true;
    try {
      if ((await store.conversations.wakeDue()).length && !options.shutdown?.aborted) publish();
      await deliverSnoozePush();
    } catch {
      if (!options.shutdown?.aborted) console.error('Could not check snoozed tickets');
    } finally {
      waking = false;
    }
  }, options.snoozeIntervalMs ?? 10_000);
  snoozeTimer.unref();
  let reminding = false;
  const reminderTimer = setInterval(async () => {
    if (reminding) return;
    reminding = true;
    try {
      const reminders = await store.tasks.claimReminders();
      const owners = new Set(reminders.map(reminder => reminder.user_id));
      if (options.shutdown?.aborted || !owners.size) return;
      for (const [res, listener] of listeners) {
        if (owners.has(listener.userId) && !res.write('event: reminder\ndata: {}\n\n')) res.destroy();
      }
      publish();
      for (const reminder of reminders) void push('task', reminder.id);
    } catch {
      console.error('Could not check task reminders');
    } finally {
      reminding = false;
    }
  }, options.reminderIntervalMs ?? 60_000);
  reminderTimer.unref();
  let autoClosing = false;
  const autoCloseTimer = setInterval(async () => {
    if (autoClosing || options.shutdown?.aborted) return;
    autoClosing = true;
    try {
      if ((await store.product.autoClose()).length && !options.shutdown?.aborted) publish();
    } catch {
      if (!options.shutdown?.aborted) console.error('Could not check automatic closure');
    } finally {
      autoClosing = false;
    }
  }, 60_000);
  autoCloseTimer.unref();
  function updatePresence(ticketId: number, userId: number, name?: string) {
    const viewers = typing.get(ticketId) ?? new Map();
    const previous = viewers.get(userId);
    if (previous) clearTimeout(previous.timer);
    if (name) {
      const timer = setTimeout(() => updatePresence(ticketId, userId), 8000);
      viewers.set(userId, { name, timer });
      typing.set(ticketId, viewers);
    } else {
      viewers.delete(userId);
      if (!viewers.size) typing.delete(ticketId);
    }
    if (Boolean(name) !== Boolean(previous)) {
      sendEvent('presence', { ticket_id: ticketId, users: presence(ticketId) }, userId);
    }
  }
  function revokeStreams(match: (listener: { token: string; userId: number }) => boolean) {
    for (const [res, listener] of listeners) {
      if (match(listener)) {
        listeners.delete(res);
        res.end('event: expired\ndata: {}\n\n');
      }
    }
  }
  options.shutdown?.addEventListener('abort', () => {
    clearInterval(reminderTimer);
    clearInterval(autoCloseTimer);
    clearInterval(snoozeTimer);
    for (const res of listeners.keys()) res.end();
    for (const viewers of typing.values()) for (const value of viewers.values()) clearTimeout(value.timer);
  });

  app.use((req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    res.set('X-Content-Type-Options', 'nosniff');
    const origin = req.get('origin');
    const staffPost = req.method === 'POST' &&
      (req.path === '/login' || req.path === '/logout' || req.path.startsWith('/api/'));
    if (staffPost &&
        (req.get('sec-fetch-site') === 'cross-site' || (origin && origin !== `${req.protocol}://${req.get('host')}`))) {
      return error(res, 403, 'الطلب غير مسموح.');
    }
    next();
  });

  app.get('/', async (req, res) => {
    if (!await signedIn(req)) return loginPage(res, 200, '',
      loginTarget(req.query.ticket, req.query.task, req.query.handover, req.query.message));
    res.set('X-App-Shell', '1').sendFile('board.html', { root: web });
  });
  app.get('/login', async (req, res) => {
    const next = loginRedirect(req.query.next);
    return await signedIn(req) ? res.redirect(303, next) : loginPage(res, 200, '', next);
  });
  app.post('/login', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const next = loginRedirect(req.body?.next);
    const challenge = typeof req.body?.challenge === 'string' && /^[a-f0-9]{64}$/.test(req.body.challenge)
      ? req.body.challenge : '';
    const token = sessionKey(req);
    if (challenge) {
      const result = await store.accounts.security.completeLogin(challenge, req.body?.code, token);
      if (result.outcome === 'limited') {
        res.set('Retry-After', String(result.retryAfter));
        return loginPage(res, 429, 'محاولات كثيرة. جرّب بعد خمس دقايق.', next, challenge);
      }
      if (result.outcome !== 'ok') {
        return loginPage(res, 401, result.outcome === 'expired'
          ? 'انتهت المحاولة. سجّل الدخول من جديد.' : 'الرمز غير صحيح أو اتستخدم قبل كده.',
        next, result.outcome === 'expired' ? '' : challenge);
      }
      return finishLogin(req, res, result.session, next, token);
    }
    const now = Date.now();
    if (now >= failureWindowEnd) {
      failures.clear();
      totalFailures = 0;
      failureWindowEnd = now + 60_000;
    }
    const ip = req.ip ?? '';
    const attempts = failures.get(ip) ?? 0;
    if (attempts >= 5 || totalFailures >= 100) {
      res.set('Retry-After', String(Math.ceil((failureWindowEnd - now) / 1000)));
      return loginPage(res, 429, 'محاولات كثيرة. انتظر دقيقة ثم حاول مرة أخرى.', next);
    }
    failures.set(ip, attempts + 1);
    totalFailures++;
    const login = await store.accounts.login(normalizeUsername(req.body?.username), req.body?.password, token);
    if (!login) return loginPage(res, 401, 'اسم المستخدم أو كلمة المرور غير صحيحة.', next);
    if (now >= failureWindowEnd - 60_000) {
      failures.delete(ip);
      totalFailures--;
    }
    if (login.session) return finishLogin(req, res, login.session, next, token);
    return loginPage(res, 200, '', next, login.challenge);
  });
  function finishLogin(req: Request, res: Response, session: { token: string; lifetime: number }, next: string, oldToken: string) {
    revokeStreams(listener => listener.token === oldToken);
    res.cookie(cookieName, session.token, {
      path: '/', httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: session.lifetime,
    });
    res.redirect(303, next);
  }
  app.post('/logout', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const token = sessionKey(req);
    const endpoint = pushEndpoint(req.body?.pushEndpoint);
    const account = endpoint ? await signedIn(req) : undefined;
    if (account && endpoint) await store.push.remove(account.id, endpoint);
    await store.accounts.logout(token);
    revokeStreams(listener => listener.token === token);
    res.clearCookie(cookieName, { path: '/', httpOnly: true, sameSite: 'lax', secure: req.secure });
    res.redirect(303, '/login');
  });
  const publicShell = {
    '/assets/heroui.css': 'heroui.css',
    '/assets/theme.js': 'theme.js',
    '/assets/plex-arabic-400.woff2': 'plex-arabic-400.woff2',
    '/assets/plex-arabic-500.woff2': 'plex-arabic-500.woff2',
    '/assets/plex-arabic-600.woff2': 'plex-arabic-600.woff2',
    '/assets/plex-arabic-700.woff2': 'plex-arabic-700.woff2',
    '/assets/board.css': 'board.css',
    '/assets/product.css': 'product.css',
    '/assets/icons.svg': 'icons.svg',
    '/assets/pwa.js': 'pwa.js',
    '/assets/icon-192.png': 'icon-192.png',
    '/assets/icon-512.png': 'icon-512.png',
    '/assets/icon-maskable-512.png': 'icon-maskable-512.png',
    '/offline.html': 'offline.html',
    '/manifest.webmanifest': 'manifest.webmanifest',
    '/sw.js': 'sw.js',
  };
  for (const [path, file] of Object.entries(publicShell)) {
    app.get(path, (_req, res) => res.set('X-App-Shell', '1').sendFile(file, { root: web }));
  }
  app.get('/connection', (_req, res) => res.sendStatus(204));
  app.get('/assets/:file', async (req, res, next) => {
    if (!['board.js', 'work.js', 'shortages.js', 'admin.js', 'product.js', 'conversation.js', 'device-push.js', 'chime.wav'].includes(req.params.file)) return next();
    if (!await signedIn(req)) return loginPage(res, 401);
    res.set('X-App-Shell', '1').sendFile(req.params.file, { root: web });
  });
  app.get('/admin', async (req, res) => {
    const account = await signedIn(req);
    if (!account) return loginPage(res, 401, expired);
    if (account.role !== 'admin') return error(res, 403, 'هذه الصفحة للمدير فقط.');
    res.redirect(303, '/#settings-page?panel=people');
  });

  const api = express.Router();
  app.use('/api', api);
  api.use(async (req, res, next) => {
    const account = await signedIn(req);
    if (!account) return error(res, 401, expired);
    if (req.method === 'POST' && !req.is('application/json')) return error(res, 415, invalid);
    res.locals.user = account;
    next();
  });
  const json = express.json({ limit: '256kb' });
  const importJson = express.json({ limit: '12mb' });
  const selectionJson = express.json({ limit: '2mb' });
  api.use((req, res, next) => {
    const parser = req.path === '/admin/contacts/import' ? importJson : /^\/tickets\/\d+\/shortages\/?$/.test(req.path)
      ? selectionJson : json;
    parser(req, res, next);
  });
  api.param('id', (req, res, next, id) => {
    if (!numberParam(id)) return error(res, 404, missing);
    next();
  });
  api.get('/board', async (req, res) => {
    const account = user(res);
    const owner = req.query.owner === 'mine' ? account.id : req.query.owner === 'unowned' ? null : undefined;
    const [tickets, counts] = await Promise.all([store.board(req.query.older === '1', owner), store.counts(account.id)]);
    res.json({ tickets, counts, user: account, channels: states() });
  });
  api.get('/contacts/:id/avatar', async (req, res) => {
    sendAvatar(res, await avatars.read(Number(req.params.id)));
  });
  function sendAvatar(res: Response, picture?: Buffer) {
    if (!picture) return res.sendStatus(404);
    return res.vary('Cookie').set('Cache-Control', 'private, no-cache')
      .set('X-Content-Type-Options', 'nosniff').type('jpeg').send(picture);
  }
  const missingGroup = 'الجروب مش موجود أو العرض مقفول على القناة.';
  api.get('/groups/:id/avatar', async (req, res) => {
    sendAvatar(res, await avatars.readGroup(Number(req.params.id)));
  });
  api.get('/groups/:id/members/:memberId/avatar', async (req, res) => {
    const member = numberParam(req.params.memberId);
    if (!member) return res.sendStatus(404);
    sendAvatar(res, await avatars.readGroup(Number(req.params.id), member));
  });
  api.get('/groups/:id', async (req, res) => {
    const before = req.query.before === undefined ? null : numberParam(req.query.before);
    if (before === 0) return error(res, 400, invalid);
    const group = await store.groups.thread(Number(req.params.id), user(res).id, before);
    if (!group) return error(res, 404, missingGroup);
    res.json(group);
  });
  api.post('/groups/:id/read', async (req, res) => {
    const count = req.body?.count;
    if (!Number.isInteger(count) || count < 0 || count > 2147483647) return error(res, 400, invalid);
    const id = Number(req.params.id);
    if (!await store.groups.address(id)) return error(res, 404, missingGroup);
    if (await store.groups.markRead(id, user(res).id, count)) publish();
    res.sendStatus(204);
  });
  api.post('/groups/:id/hidden', async (req, res) => {
    const hidden = req.body?.hidden;
    if (typeof hidden !== 'boolean') return error(res, 400, invalid);
    if (!await store.groups.setHidden(Number(req.params.id), hidden)) return error(res, 404, missingGroup);
    publish();
    res.sendStatus(204);
  });
  api.post('/groups/:id/reply', async (req, res) => {
    const text = req.body?.text;
    if (!validText(text, 4096)) return error(res, 400, 'اكتب رسالة من ١ إلى ٤٠٩٦ حرفًا.');
    const id = Number(req.params.id);
    const group = await store.groups.address(id);
    if (!group) return error(res, 404, missingGroup);
    await serializeSend(group.channel_id, group.jid, async () => {
      const account = await signedIn(req);
      if (!account) return error(res, 401, expired);
      if (!await store.groups.address(id)) return error(res, 404, missingGroup);
      const adapter = channels.getAdapter(group.channel_id);
      if (adapter?.status().state !== 'connected') {
        return error(res, 503, 'واتساب غير متصل. انتظر الاتصال ثم حاول الإرسال مرة أخرى.');
      }
      let message;
      try {
        message = await adapter.sendText(group.jid, text);
      } catch {
        console.error('WhatsApp group send failed');
        return error(res, 502, 'تعذر تأكيد الإرسال عبر واتساب. تحقق من وصول الرسالة قبل إعادة المحاولة.');
      }
      try {
        if (message.conversation !== 'group' || message.direction !== 'outgoing' || message.customerWaId !== group.jid) {
          throw new Error('WhatsApp confirmed an unexpected address');
        }
        await store.groups.record(group.channel_id, message, account.id);
        if (message.group?.senderWaId) avatars.activity(group.channel_id, message.group.senderWaId, 'member');
        publish();
        res.status(201).json({ sent: true });
      } catch {
        console.error('Could not store confirmed WhatsApp group send');
        return error(res, 500, 'أرسل واتساب الرسالة وتعذر حفظها هنا. تحقق من وصولها قبل إعادة الإرسال.');
      }
    });
  });
  api.post('/contacts/:id/avatar/refresh', async (req, res) => {
    const result = await avatars.refresh(Number(req.params.id));
    if (result === 'unavailable') return error(res, 409, 'مفيش قناة متصلة تقدر تحدّث صورة العميل.');
    if (result === 'busy') return error(res, 429, 'في صور كتير بتتحدّث دلوقتي. حاول بعد شوية.');
    res.status(202).json({ queued: true });
  });
  api.get('/users', async (_req, res) => res.json(await store.accounts.users(true)));
  api.get('/push/config', (_req, res) => res.json({ publicKey: options.push?.publicKey ?? null }));
  api.post('/push/status', async (req, res) => {
    const endpoint = pushEndpoint(req.body?.endpoint);
    if (!endpoint) return error(res, 400, invalid);
    res.json({ enabled: await store.push.has(user(res).id, endpoint) });
  });
  api.post('/push/subscribe', async (req, res) => {
    const subscription = pushSubscription(req.body);
    if (!subscription) return error(res, 400, invalid);
    if (!options.push) return error(res, 503, 'تنبيهات الأجهزة غير متاحة.');
    if (!await store.push.save(user(res).id, subscription)) return error(res, 409, 'تعذّر تسجيل الجهاز.');
    res.sendStatus(204);
  });
  api.post('/push/unsubscribe', async (req, res) => {
    const endpoint = pushEndpoint(req.body?.endpoint);
    if (!endpoint) return error(res, 400, invalid);
    await store.push.remove(user(res).id, endpoint);
    res.sendStatus(204);
  });
  api.get('/snippets', async (_req, res) => res.json(await store.snippets()));
  api.get('/notifications', async (_req, res) => res.json(await store.notifications(user(res).id)));
  api.post('/notifications/:id/read', async (req, res) => {
    const kind = req.body?.kind;
    const notification = await store.readNotification(user(res).id, Number(req.params.id),
      kind === 'reminder' || kind === 'snooze' || kind === 'channel' || kind === 'shortage' ? kind : 'mention');
    if (!notification) return error(res, 404, 'التنبيه غير موجود.');
    publish();
    res.json(notification);
  });
  api.get('/tasks', async (req, res) => {
    const filter = taskFilters.find(value => value === (req.query.filter ?? 'all'));
    if (!filter) return error(res, 400, invalid);
    res.json(await store.tasks.list(filter, user(res).id));
  });
  api.get('/tasks/:id', async (req, res) => {
    const task = await store.tasks.get(Number(req.params.id));
    if (!task) return error(res, 404, 'المهمة غير موجودة.');
    res.json(task);
  });
  api.get('/tickets/:id/task-defaults', async (req, res) => {
    const message = req.query.message === undefined ? null : numberParam(req.query.message);
    if (message === 0) return error(res, 400, invalid);
    const defaults = await store.tasks.defaults(Number(req.params.id), message, user(res).id);
    if (!defaults) return error(res, 404, 'التذكرة أو الرسالة غير موجودة.');
    res.json(defaults);
  });
  api.post(['/tasks', '/tickets/:id/tasks'], async (req, res) => {
    const ticket = req.params.id === undefined ? null : Number(req.params.id);
    const fields = taskFields(req.body);
    const message = req.body?.message_id ?? null;
    if (!fields || (!ticket && !fields.title) || (message !== null && (!ticket || !numericId(message)))) {
      return error(res, 400, invalid);
    }
    const created = await store.tasks.create(fields, user(res).id, ticket, message);
    if (created === 'missing') return error(res, 404, 'التذكرة أو الرسالة غير موجودة.');
    if (created === 'inactive') return error(res, 400, 'اختر موظفًا نشطًا.');
    publish();
    res.status(201).json(created);
  });
  api.post('/tasks/:id/:action', async (req, res) => {
    const action = req.params.action;
    if (action !== 'edit' && action !== 'assign' && action !== 'complete' && action !== 'reopen' && action !== 'delete') {
      return error(res, 404, 'الصفحة غير موجودة.');
    }
    const fields = taskFields(req.body);
    if (!fields || (action === 'assign' && fields.owner === undefined)) return error(res, 400, invalid);
    const edits = action === 'edit' ? fields : action === 'assign' ? { owner: fields.owner } : {};
    const outcome = await store.tasks.change(Number(req.params.id), action, edits, user(res));
    if (outcome === 'missing') return error(res, 404, 'المهمة غير موجودة.');
    if (outcome === 'inactive') return error(res, 400, 'اختر موظفًا نشطًا.');
    if (outcome === 'forbidden') return error(res, 403, 'لا يمكنك حذف هذه المهمة.');
    publish();
    res.sendStatus(204);
  });
  const shortageError = {
    missing: [404, 'كارت النواقص أو الصنف مش موجود.'],
    missing_source: [404, 'التذكرة أو الرسالة غير موجودة.'],
    forbidden: [403, 'الحذف متاح للمدير أو اللي عمل الكارت.'],
    unavailable: [409, 'الكارت ده مش متاح للعميل. اختار كارت جديد أو افتح الفورم تاني.'],
    last_item: [409, 'الكارت لازم يبقى فيه صنف. لو عايز تشيله كله، احذف الكارت.'],
  } as const;
  function shortageResponse(res: Response, result: Awaited<ReturnType<MessageStore['shortages']['change']>>, created = false) {
    const { outcome, card_id } = result;
    if (outcome !== 'ok' && outcome !== 'unchanged') {
      const [status, message] = shortageError[outcome];
      return error(res, status, message);
    }
    if (outcome === 'ok') publish();
    if (created) return res.status(201).json({ id: card_id });
    res.sendStatus(204);
  }
  api.get('/shortages', async (req, res) => {
    const filter = shortageFilters.find(value => value === (req.query.filter ?? 'open'));
    const query = req.query.q ?? '';
    const card = req.query.card === undefined ? null : numberParam(req.query.card);
    if (!filter || typeof query !== 'string' || query.length > 200 || query.includes('\0') || card === 0) {
      return error(res, 400, invalid);
    }
    res.json(await store.shortages.list(filter, query.trim(), card));
  });
  api.get('/shortages/counts', async (_req, res) => res.json(await store.shortages.counts()));
  api.post('/shortages', async (req, res) => {
    const details = shortageDetails(req.body);
    const items = shortageItems(req.body?.items);
    if (!details || !items) return error(res, 400, invalid);
    shortageResponse(res, await store.shortages.change('create', null, null, user(res), { ...details, items }), true);
  });
  api.get('/tickets/:id/shortage-defaults', async (req, res) => {
    if (typeof req.query.messages === 'string') {
      const ids = req.query.messages.split(',').map(numberParam);
      if (!ids.length || ids.length > 100 || ids.includes(0) || new Set(ids).size !== ids.length) return error(res, 400, invalid);
      const defaults = await store.shortages.selectedDefaults(Number(req.params.id), ids);
      return defaults ? res.json(defaults) : error(res, ...shortageError.missing_source);
    }
    const message = numberParam(req.query.message);
    if (!message) return error(res, 400, invalid);
    const defaults = await store.shortages.defaults(Number(req.params.id), message);
    if (!defaults) return error(res, ...shortageError.missing_source);
    res.json(defaults);
  });
  api.post('/tickets/:id/shortages', async (req, res) => {
    const ticket = Number(req.params.id);
    const { message_id: message, card_id: card = null, text, quantities, items: selection } = req.body ?? {};
    if (card !== null && !numericId(card)) return error(res, 400, invalid);
    if (selection !== undefined) {
      const items = selectedShortageItems(selection);
      if (!items) return error(res, 400, invalid);
      return shortageResponse(res, await store.shortages.saveSelected(ticket, card, items, user(res)), true);
    }
    const items = messageShortageItems(text, quantities);
    if (!numericId(message) || !items) return error(res, 400, invalid);
    const result = await store.shortages.change(card === null ? 'create' : 'add', card, null,
      user(res), { items }, ticket, message);
    shortageResponse(res, result, true);
  });
  api.get('/shortages/:id/reply-draft', async (req, res) => {
    const prepared = await store.shortages.prepareReply(Number(req.params.id));
    if (!prepared) return error(res, 409, 'مفيش أصناف متوفرة للتبليغ في محادثة العميل.');
    const ticket = await store.ticketCustomer(prepared.ticket_id);
    if (!ticket || ticket.blocked) return error(res, 409, 'المحادثة مش متاحة لإرسال رد للعميل.');
    res.json(prepared);
  });
  api.post('/shortages/:id/:action', async (req, res) => {
    const card = Number(req.params.id);
    const action = req.params.action;
    const followup = shortageFollowups.find(value => value === action);
    if (followup) return shortageResponse(res, await store.shortages.followup(card, followup, user(res)));
    if (action === 'edit') {
      const details = shortageDetails(req.body);
      if (!details) return error(res, 400, invalid);
      return shortageResponse(res, await store.shortages.change(action, card, null, user(res), details));
    }
    if (action === 'items') {
      const item = shortageItem(req.body);
      if (!item) return error(res, 400, invalid);
      return shortageResponse(res, await store.shortages.change('add', card, null, user(res), { items: [item] }));
    }
    if (action === 'delete') {
      return shortageResponse(res, await store.shortages.change(action, card, null, user(res), {}));
    }
    return error(res, 404, 'الصفحة غير موجودة.');
  });
  api.post('/shortages/:id/items/:item/:action', async (req, res) => {
    const item = numberParam(req.params.item);
    const action = req.params.action;
    if (!item || (action !== 'edit' && action !== 'complete' && action !== 'reopen' && action !== 'delete')) {
      return error(res, 404, shortageError.missing[1]);
    }
    const fields = action === 'edit' ? shortageItem(req.body) : {};
    if (!fields) return error(res, 400, invalid);
    const change = action === 'edit' ? 'edit_item' : action === 'delete' ? 'delete_item' : action;
    shortageResponse(res, await store.shortages.change(change, Number(req.params.id), item, user(res), fields));
  });
  api.get('/my-day', async (_req, res) => {
    const id = user(res).id;
    const [day, mentions] = await Promise.all([store.tasks.day(id), store.notifications(id, true)]);
    res.json({ ...day, mentions });
  });
  api.get('/handovers', async (_req, res) => {
    const [history, snapshot] = await Promise.all([store.tasks.handovers(), store.tasks.snapshot()]);
    res.json({ history, snapshot });
  });
  api.post('/handovers', async (req, res) => {
    const note = req.body?.note;
    if (!validText(note, 1000)) return error(res, 400, invalid);
    const handover = await store.tasks.handover(note.trim(), user(res).id);
    publish();
    void push('handover', handover.id);
    res.status(201).json(handover);
  });
  api.post('/handovers/:id/ack', async (req, res) => {
    if (!await store.tasks.ack(Number(req.params.id), user(res).id)) {
      return error(res, 404, 'التسليم غير موجود أو كتبته بنفسك.');
    }
    publish();
    res.sendStatus(204);
  });
  api.post('/password', async (req, res) => {
    const { current, password } = req.body ?? {};
    if (!validPassword(password)) return error(res, 400, invalid);
    const account = await store.accounts.passwordMatches(user(res).username, current);
    if (!account) return error(res, 403, 'كلمة المرور الحالية غير صحيحة.');
    if (!await store.accounts.setPassword(account.id, password, account.password_hash)) return error(res, 409, expired);
    revokeStreams(listener => listener.userId === account.id);
    res.clearCookie(cookieName, { path: '/', httpOnly: true, sameSite: 'lax', secure: req.secure });
    res.sendStatus(204);
  });
  api.use('/admin', (_req, res, next) => {
    if (user(res).role !== 'admin') return error(res, 403, 'هذه الصفحة للمدير فقط.');
    next();
  });
  if (managed) {
    const missingChannel = 'قناة واتساب مش موجودة.';
    api.get('/admin/channels', (_req, res) => res.json(managed.adminList()));
    api.get('/admin/channels/:channelId/pairing', async (req, res) => {
      const pairing = managed.pairing(req.params.channelId);
      if (!pairing) return error(res, 404, missingChannel);
      res.json({ ...pairing.channel, image: pairing.qr ? await QRCode.toDataURL(pairing.qr, { scale: 5 }) : null });
    });
    api.post('/admin/channels', async (req, res) => {
      if (!validText(req.body?.name, 80)) return error(res, 400, invalid);
      res.status(201).json(await managed.add(req.body.name.trim()));
    });
    api.post('/admin/channels/:channelId/:action', async (req, res) => {
      if (req.params.action === 'groups') {
        if (typeof req.body?.show_groups !== 'boolean') return error(res, 400, invalid);
        const channel = await managed.setGroups(req.params.channelId, req.body.show_groups);
        if (!channel) return error(res, 404, missingChannel);
        return res.json(channel);
      }
      if (req.params.action === 'rename') {
        if (!validText(req.body?.name, 80)) return error(res, 400, invalid);
        const channel = await managed.rename(req.params.channelId, req.body.name.trim());
        if (!channel) return error(res, 404, missingChannel);
        return res.json(channel);
      }
      const action = channelActions.find(item => item === req.params.action);
      if (!action) return error(res, 404, missingChannel);
      const result = await managed.act(req.params.channelId, action);
      if (!result) return error(res, 404, missingChannel);
      if (typeof result === 'string') return error(res, 409, {
        relink_required: 'استخدم «اربط تاني» وامسح الباركود.',
        logout_required: 'افصل الجهاز من واتساب قبل ما تربطه تاني.',
        connection_required: 'شغّل القناة واستنى الاتصال قبل ما تفصل الجهاز من واتساب.',
      }[result]);
      res.json(result);
    });
  }
  installProductRoutes(api, store, publish, sessionKey, states);
  api.get('/admin/users', async (_req, res) => res.json(await store.accounts.users(false)));
  api.post('/admin/users', async (req, res) => {
    const username = normalizeUsername(req.body?.username);
    const { name, password } = req.body ?? {};
    if (!username || !validText(name, 120) || !validPassword(password)) return error(res, 400, invalid);
    const account = await store.accounts.addStaff(username, name.trim(), password);
    if (!account) return error(res, 409, 'اسم المستخدم موجود بالفعل.');
    publish();
    res.status(201).json(account);
  });
  api.post('/admin/users/:id/active', async (req, res) => {
    const { active } = req.body ?? {};
    const id = Number(req.params.id);
    if (typeof active !== 'boolean') return error(res, 400, invalid);
    if (!await store.accounts.setActive(id, active)) return error(res, 404, 'الموظف غير موجود.');
    if (!active) {
      revokeStreams(listener => listener.userId === id);
      for (const ticketId of typing.keys()) updatePresence(ticketId, id);
    }
    publish();
    res.sendStatus(204);
  });
  api.post('/admin/users/:id/password', async (req, res) => {
    const { password } = req.body ?? {};
    const id = Number(req.params.id);
    if (!validPassword(password)) return error(res, 400, invalid);
    if (!await store.accounts.setPassword(id, password)) return error(res, 404, 'الموظف غير موجود.');
    revokeStreams(listener => listener.userId === id);
    res.sendStatus(204);
  });
  api.get('/admin/snippets', async (_req, res) => res.json(await store.snippets()));
  api.post(['/admin/snippets', '/admin/snippets/:id'], async (req, res) => {
    const { title, text } = req.body ?? {};
    if (!validText(title, 80) || !validText(text, 4096)) return error(res, 400, invalid);
    const id = req.params.id === undefined ? undefined : Number(req.params.id);
    const snippet = await store.saveSnippet(title.trim(), text, id);
    if (!snippet) return error(res, 404, 'الرد المحفوظ غير موجود.');
    res.status(id === undefined ? 201 : 200).json(snippet);
  });
  api.post('/admin/snippets/:id/delete', async (req, res) => {
    if (!await store.deleteSnippet(Number(req.params.id))) return error(res, 404, 'الرد المحفوظ غير موجود.');
    res.sendStatus(204);
  });
  api.get('/tickets/:id', async (req, res) => {
    const id = Number(req.params.id);
    const [ticket, tasks, shortages] = await Promise.all([store.ticket(id), store.tasks.linked(id), store.shortages.linked(id)]);
    if (!ticket) return error(res, 404, missing);
    res.json({ ...ticket, tasks, shortages, typing: presence(id) });
  });
  api.post('/tickets/:id/owner', async (req, res) => {
    const { owner } = req.body ?? {};
    if (owner !== null && (typeof owner !== 'number' || !numberParam(String(owner)))) return error(res, 400, invalid);
    const result = await store.changeOwner(Number(req.params.id), owner, user(res).id);
    if (result === 'missing') return error(res, 404, missing);
    if (result === 'inactive') return error(res, 400, 'اختر موظفًا نشطًا.');
    publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/notes', async (req, res) => {
    const { text } = req.body ?? {};
    if (!validText(text, 4096)) return error(res, 400, invalid);
    const mentions = Array.from(new Set(Array.from(
      text.matchAll(/(?:^|[^\p{L}\p{N}\p{M}_@-])@([\p{L}\p{N}\p{M}_-]+)/gu),
      match => normalizeUsername(match[1]),
    ).filter(Boolean)));
    const note = await store.addNote(Number(req.params.id), text, user(res).id, mentions);
    if (!note) return error(res, 404, missing);
    publish();
    if (mentions.length) void push('mention', note.id);
    res.status(201).json(note);
  });
  api.post('/tickets/:id/typing', async (req, res) => {
    const { typing: active } = req.body ?? {};
    const id = Number(req.params.id);
    if (typeof active !== 'boolean') return error(res, 400, invalid);
    if (active && !await store.ticketCustomer(id)) return error(res, 404, missing);
    const account = user(res);
    updatePresence(id, account.id, active ? account.display_name : undefined);
    res.sendStatus(204);
  });
  api.post(['/tickets/:id/move', '/tickets/:id/stage'], async (req, res) => {
    const { stage, category = null, note = '' }: { stage: Stage; category?: number | null; note?: string } = req.body ?? {};
    if (!stages.includes(stage) || (category !== null && !numericId(category)) ||
      typeof note !== 'string' || note.includes('\0') || note.length > 4000) return error(res, 400, invalid);
    // Older clients used /stage before closing categories existed.
    const legacy = req.path.endsWith('/stage') && req.body?.category === undefined;
    const result = await store.product.move(Number(req.params.id), stage, user(res).id, category, note.trim(), legacy);
    if (result === 'missing') return error(res, 404, missing);
    if (result === 'already_open') return error(res, 409, 'لهذا العميل تذكرة مفتوحة بالفعل.');
    if (result === 'category_required') return error(res, 400, 'اختار فئة الإغلاق.');
    publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/read', async (req, res) => {
    const count = req.body?.count;
    if (!Number.isInteger(count) || count < 0 || count > 2147483647) return error(res, 400, invalid);
    if (await store.markRead(Number(req.params.id), count)) publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/unread', async (req, res) => {
    if (!await store.conversations.markUnread(Number(req.params.id))) return error(res, 404, missing);
    publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/snooze', async (req, res) => {
    const { preset, local_time: time } = req.body ?? {};
    const choice = snoozePresets.find(key => key === preset);
    if (!choice || (choice === 'custom' && !validLocalTime(time))) return error(res, 400, invalid);
    const result = await store.conversations.snooze(Number(req.params.id), user(res).id, choice, choice === 'custom' ? time : undefined);
    if (result === 'missing') return error(res, 404, missing);
    if (result === 'closed') return error(res, 409, 'التذكرة مقفولة.');
    if (result === 'past') return error(res, 400, 'اختار وقت لسه مجاش.');
    publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/unsnooze', async (req, res) => {
    if (!await store.conversations.unsnooze(Number(req.params.id), user(res).id)) return error(res, 404, missing);
    publish();
    void deliverSnoozePush();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/customer', async (req, res) => {
    const { name, notes, tags } = req.body ?? {};
    if (typeof name !== 'string' || name.length > 120 || name.includes('\0') ||
        typeof notes !== 'string' || notes.length > 4000 || notes.includes('\0') ||
        !Array.isArray(tags) || tags.length > 20 ||
        !tags.every(tag => typeof tag === 'string' && tag.trim() && tag.length <= 32 && !tag.includes('\0'))) {
      return error(res, 400, 'الاسم حتى ١٢٠ حرفًا، والملاحظات حتى ٤٠٠٠ حرف، والوسوم حتى ٢٠ وسمًا من ٣٢ حرفًا.');
    }
    if (!await store.editCustomer(Number(req.params.id), name.trim(), notes, [...new Set(tags.map(tag => tag.trim()))], user(res).id)) {
      return error(res, 404, missing);
    }
    publish();
    res.sendStatus(204);
  });
  api.post('/tickets/:id/reply', async (req, res) => {
    const { text, revision = 0, mode, shortage_draft } = req.body ?? {};
    const draft = shortage_draft === undefined ? undefined : shortageDraft(shortage_draft);
    if (shortage_draft !== undefined && !draft) return error(res, 400, invalid);
    if (mode !== undefined && mode !== 'reply') return error(res, 400, 'احفظ الملاحظات من الملاحظة الداخلية.');
    if (!validText(text, 4096)) {
      return error(res, 400, 'اكتب رسالة من ١ إلى ٤٠٩٦ حرفًا.');
    }
    const ticket = await store.ticketCustomer(Number(req.params.id));
    if (!ticket) return error(res, 404, missing);
    if (ticket.blocked) return error(res, 409, 'العميل محظور.');
    if (!Number.isInteger(revision) || revision < 0 || revision > ticket.outgoing_revision) return error(res, 400, invalid);
    await serializeSend(ticket.channel_id, ticket.customer_wa_id, async () => {
      const account = await signedIn(req);
      if (!account) return error(res, 401, expired);
      if ((await store.ticketCustomer(ticket.id))?.blocked) return error(res, 409, 'العميل محظور.');
      const adapter = channels.getAdapter(ticket.channel_id);
      if (adapter?.status().state !== 'connected') {
        return error(res, 503, 'واتساب غير متصل. انتظر الاتصال ثم حاول الإرسال مرة أخرى.');
      }
      const outgoing = await store.outgoingSince(ticket.id, revision);
      if (outgoing) return res.status(409).json({ error: 'اتبعث رد جديد من وقت ما فتحت التذكرة.', outgoing });
      if (draft && !await store.shortages.validateReply(ticket.id, draft)) {
        return error(res, 409, 'كارت النواقص اتغيّر. افتح «بلّغ العميل» تاني علشان تحدّث المسودة.');
      }
      let message;
      try {
        message = await adapter.sendText(ticket.customer_wa_id, text);
      } catch {
        console.error('WhatsApp send failed');
        return error(res, 502, 'تعذر تأكيد الإرسال عبر واتساب. تحقق من وصول الرسالة قبل إعادة المحاولة.');
      }
      try {
        const saved = draft
          ? await store.saveShortageReply(adapter.id, message, ticket.id, account.id, draft)
          : await store.save(adapter.id, message, ticket.id, account.id);
        avatars.activity(adapter.id, saved.customer_wa_id);
        const outgoingRevision = await store.outgoingRevision(ticket.id, saved.id);
        updatePresence(ticket.id, account.id);
        publish();
        res.status(201).json({ ...saved, revision: outgoingRevision });
      } catch {
        console.error('Could not store confirmed WhatsApp send');
        return error(res, 500, 'أرسل واتساب الرسالة وتعذر حفظها هنا. تحقق من وصولها قبل إعادة الإرسال.');
      }
    });
  });
  api.get('/events', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 800\nevent: update\ndata: {}\n\n');
    listeners.set(res, { token: sessionKey(req), userId: user(res).id });
    let previous = JSON.stringify(states());
    let lastHeartbeat = Date.now();
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const account = await signedIn(req);
        if (res.writableEnded || res.destroyed) return;
        if (!account) {
          res.end('event: expired\ndata: {}\n\n');
          return;
        }
        const current = JSON.stringify(states());
        if (current !== previous) {
          previous = current;
          if (!res.write(`event: channels\ndata: ${current}\n\n`)) res.destroy();
        } else if (Date.now() - lastHeartbeat >= 15_000) {
          lastHeartbeat = Date.now();
          if (!res.write(': heartbeat\n\n')) res.destroy();
        }
      } catch {
        res.destroy();
      } finally {
        checking = false;
      }
    }, 1000);
    res.on('close', () => {
      clearInterval(timer);
      listeners.delete(res);
    });
  });
  api.use((_req, res) => error(res, 404, 'الصفحة غير موجودة.'));

  return { publish, signedIn, incoming: (message: number) => {
    void push('incoming', message);
    void deliverSnoozePush();
  } };
}
