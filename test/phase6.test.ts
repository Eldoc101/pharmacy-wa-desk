import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { generateVAPIDKeys } from 'web-push';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { configurePush } from '../src/push.js';
import { FakeAdapter } from './fake-adapter.js';

const password = 'phase6 test password';
const privateName = 'Private Customer';
const privatePhone = '201000003456';
const privateText = 'private item and conversation';
const origin = 'https://desk.example.test';
const vapid = generateVAPIDKeys();

function device(name: string, host = 'fcm.googleapis.com') {
  return {
    endpoint: 'https://' + host + '/wp/' + name,
    keys: { p256dh: generateVAPIDKeys().publicKey, auth: Buffer.alloc(16, 1).toString('base64url') },
  };
}

test('Phase 6 device push with authenticated HTTP and WhatsApp events', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  const adapter = new FakeAdapter();
  adapter.current = { state: 'awaiting_scan', qr: 'test-only-qr' };
  const shutdown = new AbortController();
  const sent: { endpoint: string; payload: string }[] = [];
  const dead = new Map<string, number>();
  const server = createApp(adapter, store, 'test-token', '0.0.0.0', {
    shutdown: shutdown.signal,
    trustProxy: '127.0.0.1',
    reminderIntervalMs: 50,
    push: {
      publicKey: vapid.publicKey,
      async send(subscription, payload) {
        sent.push({ endpoint: subscription.endpoint, payload });
        if (dead.has(subscription.endpoint)) throw { statusCode: dead.get(subscription.endpoint) };
      },
    },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  t.after(async () => {
    shutdown.abort();
    await new Promise<void>(done => server.close(() => done()));
    await store.close();
  });
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  const alice = (await store.accounts.addStaff('alice', 'Alice', password))!;
  const bob = (await store.accounts.addStaff('bob', 'Bob', password))!;
  const disabled = (await store.accounts.addStaff('disabled', 'Disabled', password))!;

  async function login(username: string, next = '/') {
    const response = await fetch(base + '/login', {
      method: 'POST', body: new URLSearchParams({ username, password, next }), redirect: 'manual',
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '198.51.100.7' },
    });
    assert.equal(response.status, 303);
    return {
      cookie: response.headers.get('set-cookie')!.split(';')[0],
      setCookie: response.headers.get('set-cookie'),
      next: response.headers.get('location'),
    };
  }
  const admin = (await login('admin')).cookie;
  const a = (await login('alice')).cookie;
  const b = (await login('bob')).cookie;
  const d = (await login('disabled')).cookie;
  const adminPhone = device('admin');
  const alicePhone = device('alice-phone');
  const aliceDesk = device('alice-desk', 'updates.push.services.mozilla.com');
  const bobPhone = device('bob');
  const disabledPhone = device('disabled');
  async function api(cookie: string, path: string, body?: object, status = body ? 204 : 200) {
    const response = await fetch(base + '/api' + path, {
      headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return status === 204 ? undefined : response.json();
  }
  async function enabled(cookie: string, endpoint: string) {
    return (await api(cookie, '/push/status', { endpoint }, 200)).enabled;
  }
  async function deliver(id: string) {
    await adapter.deliver({
      direction: 'incoming', conversation: 'direct', type: 'text',
      customerWaId: privatePhone, customerDisplayName: privateName, text: privateText,
      whatsappMessageId: id, timestamp: new Date(),
    });
  }
  async function deliveries(devices: ReturnType<typeof device>[], body: string, url: string) {
    for (let attempts = 0; sent.length < devices.length && attempts < 100; attempts++) await delay(10);
    const batch = sent.splice(0);
    assert.deepEqual(batch.map(entry => entry.endpoint).sort(), devices.map(entry => entry.endpoint).sort());
    for (const { payload } of batch) {
      assert.deepEqual(JSON.parse(payload), { body, url });
      for (const secret of [privateName, privatePhone, privateText, 'Alice', 'Bob']) {
        assert.equal(payload.includes(secret), false);
      }
    }
  }

  await t.test('saves and removes subscriptions per user and browser', async () => {
    assert.deepEqual(await api(a, '/push/config'), { publicKey: vapid.publicKey });
    await api('', '/push/subscribe', alicePhone, 401);
    await api(a, '/push/subscribe', { ...alicePhone, endpoint: 'https://127.0.0.1/private' }, 400);
    await api(admin, '/push/subscribe', adminPhone);
    await api(a, '/push/subscribe', alicePhone);
    await api(a, '/push/subscribe', aliceDesk);
    await api(b, '/push/subscribe', bobPhone);
    await api(d, '/push/subscribe', disabledPhone);
    await api(b, '/push/subscribe', { ...alicePhone, keys: bobPhone.keys }, 409);
    assert.equal(await enabled(b, alicePhone.endpoint), false);
    await api(b, '/push/unsubscribe', alicePhone);
    assert.equal(await enabled(a, alicePhone.endpoint), true);
    await api(a, '/push/unsubscribe', alicePhone);
    assert.equal(await enabled(a, alicePhone.endpoint), false);
    assert.equal(await enabled(a, aliceDesk.endpoint), true);
    await api(a, '/push/subscribe', alicePhone);
    await api(b, '/push/subscribe', alicePhone);
    assert.equal(await enabled(a, alicePhone.endpoint), false);
    assert.equal(await enabled(b, alicePhone.endpoint), true);
    await api(a, '/push/subscribe', alicePhone);
  });

  await t.test('disabling a user deletes the device and revokes login', async () => {
    await api(admin, '/admin/users/' + disabled.id + '/active', { active: false });
    assert.equal(await store.push.has(disabled.id, disabledPhone.endpoint), false);
    await api(d, '/push/subscribe', disabledPhone, 401);
    assert.equal(await store.push.save(disabled.id, disabledPhone), false);
  });

  let ticket: number;
  await t.test('a new unowned WhatsApp ticket notifies all active devices and replay sends nothing', async () => {
    await deliver('unowned');
    ticket = (await api(a, '/board')).tickets[0].id;
    await deliveries([adminPhone, alicePhone, aliceDesk, bobPhone], 'رسالة جديدة من عميل', '/?ticket=' + ticket);
    await deliver('unowned');
    await delay(80);
    assert.deepEqual(sent, []);
  });
  await t.test('an owned WhatsApp ticket notifies only the owner', async () => {
    await api(a, '/tickets/' + ticket + '/owner', { owner: alice.id });
    await deliver('owned');
    await deliveries([alicePhone, aliceDesk], 'رسالة جديدة من عميل', '/?ticket=' + ticket);
  });
  await t.test('mentions notify only the mentioned active staff', async () => {
    await api(a, '/tickets/' + ticket + '/notes', { text: '@bob @bob @disabled ' + privateText }, 201);
    await deliveries([bobPhone], 'زميل أشار إليك في تذكرة', '/?ticket=' + ticket);
  });
  await t.test('a task becoming due notifies its owner once', async () => {
    await api(a, '/tasks', { title: privateText, owner: alice.id, due: '2099-12-18T12:00' }, 201);
    const task = await api(a, '/tasks', { title: privateText, notes: privateName, owner: bob.id, due: '2020-01-01T12:00' }, 201);
    await deliveries([bobPhone], 'عندك مهمة دلوقتي', '/?task=' + task.id + '#tasks-page');
    await delay(110);
    assert.deepEqual(sent, []);
  });
  await t.test('handover goes to active recipients other than the author', async () => {
    const entry = await api(a, '/handovers', { note: privateText }, 201);
    await deliveries([adminPhone, bobPhone], 'في تسليم وردية جديد', '/?handover=' + entry.id + '#handover-page');
    assert.equal(adapter.sendCount, 0);
  });
  await t.test('404 and 410 device responses delete dead subscriptions', async () => {
    dead.set(alicePhone.endpoint, 410);
    dead.set(aliceDesk.endpoint, 404);
    await deliver('cleanup');
    await deliveries([alicePhone, aliceDesk], 'رسالة جديدة من عميل', '/?ticket=' + ticket);
    for (let attempts = 0; await store.push.has(alice.id, aliceDesk.endpoint) && attempts < 100; attempts++) await delay(10);
    assert.equal(await enabled(a, alicePhone.endpoint), false);
    assert.equal(await enabled(a, aliceDesk.endpoint), false);
    assert.equal(await enabled(b, bobPhone.endpoint), true);
    await deliver('after-cleanup');
    await delay(80);
    assert.deepEqual(sent, []);
  });
  await t.test('remote QR requires admin or bearer token and is uncached', async () => {
    assert.equal((await fetch(base + '/qr')).status, 401);
    assert.equal((await fetch(base + '/qr', { headers: { Cookie: a } })).status, 403);
    for (const headers of [new Headers({ Cookie: admin }), new Headers({ Authorization: 'Bearer test-token' })]) {
      const response = await fetch(base + '/qr', { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('content-type'), 'image/png');
    }
  });
  await t.test('preserves the notification deep link through a proxied secure sign-in', async () => {
    const response = await fetch(base + '/?task=18', { headers: { 'X-Forwarded-Proto': 'https', Origin: origin } });
    assert.match(await response.text(), /name="next" value="\/\?task=18#tasks-page"/);
    const result = await login('admin', '/?task=18#tasks-page');
    assert.equal(result.next, '/?task=18#tasks-page');
    assert.match(result.setCookie!, /HttpOnly; Secure; SameSite=Lax/);
    assert.equal((await login('admin', '//other.example/path')).next, '/');
    const manifest = await fetch(base + '/manifest.webmanifest');
    assert.match(manifest.headers.get('content-type')!, /manifest\+json/);
    assert.equal((await manifest.json()).name, 'صيدلية — مساحة العمل');
  });
  await t.test('signing out removes only that user’s current browser subscription', async () => {
    const other = device('bob-tablet');
    await api(b, '/push/subscribe', other);
    const result = await fetch(base + '/logout', {
      method: 'POST', redirect: 'manual', headers: { Cookie: b },
      body: new URLSearchParams({ pushEndpoint: bobPhone.endpoint }),
    });
    assert.equal(result.status, 303);
    assert.equal(await store.push.has(bob.id, bobPhone.endpoint), false);
    assert.equal(await store.push.has(bob.id, other.endpoint), true);
  });
});

test('VAPID configuration keeps the private key out of the browser config', () => {
  assert.equal(configurePush({}), undefined);
  assert.throws(() => configurePush({ VAPID_PUBLIC_KEY: vapid.publicKey }));
  const config = configurePush({
    VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: 'mailto:test@example.test',
  });
  assert.deepEqual(Object.keys(config!).sort(), ['publicKey', 'send']);
});

test('the service worker caches only allowed shell responses and opens a notification target', async () => {
  const listeners = new Map<string, (event: any) => void>();
  const stored = new Map<string, Response>();
  const opened: string[] = [];
  let focused = false;
  let online = true;
  let clients: { url: string; navigate?: (url: string) => void }[] = [];
  runInNewContext(await readFile(new URL('../../web/sw.js', import.meta.url), 'utf8'), {
    self: {
      addEventListener: (event: string, callback: (event: any) => void) => listeners.set(event, callback),
      location: { origin },
      skipWaiting() {},
      clients: { matchAll: async () => clients, openWindow: async (url: string) => opened.push(url) },
    },
    caches: { open: async () => ({ put: (path: string, response: Response) => stored.set(path, response), match: (path: string) => stored.get(path) }) },
    fetch: async (request: Request | string) => {
      if (!online) throw new Error('offline');
      if (typeof request === 'string' && request === '/assets/board.js') return new Response('unauthorized', { status: 401 });
      const login = typeof request !== 'string' && request.url.includes('ticket=99');
      return new Response(login ? 'login' : 'static shell', { headers: login ? {} : { 'X-App-Shell': '1' } });
    },
    URL, Response, AbortController, setTimeout, clearTimeout,
  });
  const dispatch = (type: string, props: object = {}) => new Promise<void>(resolve => {
    listeners.get(type)!({ ...props, waitUntil: (work: Promise<void>) => resolve(work) });
  });
  const request = (path: string, mode = 'cors', method = 'GET') => {
    let result: Promise<Response> | undefined;
    listeners.get('fetch')!({
      request: { url: new URL(path, origin).href, mode, method },
      respondWith: (response: Promise<Response>) => { result = response; },
    });
    return result;
  };
  await dispatch('install');
  await dispatch('message', { data: 'warm-board-shell' });
  assert.equal(stored.has('/assets/board.js'), false);
  await request('/?ticket=99', 'navigate');
  assert.equal(await stored.get('/')?.text(), 'static shell');
  for (const path of ['/api', '/api/board', '/api/events', '/api/tickets/1', '/messages', '/qr', 'https://elsewhere.example/assets/pwa.js']) {
    assert.equal(request(path), undefined);
    assert.equal(request(path, 'navigate'), undefined);
    assert.equal(request(path, 'cors', 'POST'), undefined);
  }
  assert.ok([...stored.keys()].every(path => path === '/' ||
    /^\/assets\/(?:board\.css|pwa\.js|work\.js|shortages\.js|device-push\.js|chime\.wav|icon-(?:192|512|maskable-512)\.png)$/.test(path) ||
    path === '/offline.html' || path === '/manifest.webmanifest'));
  online = false;
  assert.equal(await request('/login', 'navigate'), stored.get('/offline.html'));
  assert.equal(await request('/?ticket=2', 'navigate'), stored.get('/'));
  const url = '/?task=2#tasks-page';
  const notification = { data: { url }, close() {} };
  await dispatch('notificationclick', { notification });
  assert.deepEqual(opened, [origin + url]);
  clients = [{
    url: origin + '/',
    navigate: async target => ({ url: target, focus: () => { focused = true; } }),
  }];
  await dispatch('notificationclick', { notification });
  assert.equal(focused, true);
  assert.deepEqual(opened, [origin + url]);
});
