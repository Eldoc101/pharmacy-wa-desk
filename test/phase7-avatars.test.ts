import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import sharp from 'sharp';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { openChannels } from '../src/managed-channels.js';
import { FakeAdapter } from './fake-adapter.js';

test('Phase 7 cached customer pictures with a fake WhatsApp adapter', async t => {
  const db = await openMessageStore(undefined, 'memory://');
  const adapter = new class extends FakeAdapter {
    readonly lookups: { phone: string; time: number }[] = [];
    readonly pictures = new Map<string, Buffer>();
    async profilePicture(phone: string) {
      this.lookups.push({ phone, time: performance.now() });
      return this.pictures.get(phone);
    }
  }();
  await adapter.connect();
  const dataDir = await mkdtemp(join(tmpdir(), 'desk-avatars-'));
  const intervalMs = 45;
  const initial = new Date('2026-10-01T12:00:00Z').valueOf();
  let now = initial;
  const abort = new AbortController();
  const pushed: unknown[] = [];
  const password = 'avatars fixture password';
  await db.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  await db.accounts.addStaff('staff', 'موظف', password);
  const server = createApp(adapter, db, 'avatars-test-token', '127.0.0.1', {
    shutdown: abort.signal, avatars: { dataDir, intervalMs, now: () => new Date(now) },
    push: { publicKey: 'fake', async send(_subscription, payload) { pushed.push(JSON.parse(payload)); } },
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    abort.abort();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function login(username: string) {
    const response = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }),
    });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  const staff = await login('staff');
  const admin = await login('admin');
  function get(path: string, cookie = staff, extra?: HeadersInit) {
    return fetch(base + '/api' + path, { headers: { ...extra, ...(cookie && { Cookie: cookie }) } });
  }
  function post(path: string, body: object, cookie = staff) {
    return fetch(base + '/api' + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) });
  }
  async function wait(ready: () => boolean | Promise<boolean>) {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await ready()) return;
      await delay(10);
    }
    assert.fail('Timed out waiting for avatar work');
  }
  const phone = '201000002000';
  const hiddenPhone = '201000002001';
  const phoneName = 'عميل بالصورة';
  function deliver(number: string, name: string) {
    return adapter.deliver({
      conversation: 'direct', direction: 'incoming', whatsappMessageId: randomUUID(), timestamp: new Date(),
      customerWaId: number, customerDisplayName: name, type: 'text', text: 'رسالة اختبار',
    });
  }
  async function contact(number = phone) {
    const result = await get('/contacts?q=' + number);
    assert.equal(result.status, 200);
    return (await result.json()).contacts[0];
  }
  const input = await sharp({
    create: { width: 460, height: 290, channels: 3, background: '#398567' },
  }).png().toBuffer();
  adapter.pictures.set(phone, input);
  const file = join(dataDir, 'avatars', adapter.id, phone + '.jpg');
  const lookups = (number = phone) => adapter.lookups.filter(item => item.phone === number).length;
  let firstVersion: string;
  let avatarPath: string;

  await t.test('fetches once, stores a 128-pixel JPEG, and exposes it on each customer surface', async () => {
    const sub = await post('/push/subscribe', {
      endpoint: 'https://fcm.googleapis.com/avatar-fixture',
      keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) },
    });
    assert.equal(sub.status, 204);
    await deliver(phone, phoneName);
    await deliver(phone, phoneName);
    await wait(async () => Boolean((await contact())?.avatar_version));
    const person = await contact();
    avatarPath = '/contacts/' + person.id + '/avatar';
    firstVersion = person.avatar_version;
    assert.equal(lookups(), 1);
    const { format, width, height } = await sharp(await readFile(file)).metadata();
    assert.deepEqual({ format, width, height }, { format: 'jpeg', width: 128, height: 128 });
    const inbox = (await (await get('/inbox')).json()).tickets[0];
    const board = (await (await get('/board')).json()).tickets[0];
    const ticket = await (await get('/tickets/' + inbox.id)).json();
    const profile = await (await get('/contacts/' + person.id)).json();
    const results = await (await get('/search?categories=contact,ticket,message&q=' + encodeURIComponent('رسالة اختبار'))).json();
    const contactResult = (await (await get('/search?categories=contact&q=' + phone)).json())[0];
    for (const row of [inbox, board, ticket, profile, contactResult, ...results]) {
      assert.equal(row.avatar_version, firstVersion);
    }
    await wait(() => pushed.length === 2);
    assert.deepEqual(pushed, Array(2).fill({ body: 'رسالة جديدة من عميل', url: '/?ticket=' + inbox.id }));
    assert.equal(adapter.sendCount, 0);
  });

  await t.test('serves only authenticated staff and revalidates its private browser cache', async () => {
    const picture = await get(avatarPath);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get('content-type'), 'image/jpeg');
    assert.equal(picture.headers.get('cache-control'), 'private, no-cache');
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), await readFile(file));
    const etag = picture.headers.get('etag');
    assert.ok(etag);
    const revalidation = { 'If-None-Match': etag, 'Cache-Control': 'max-age=0' };
    assert.equal((await get(avatarPath, staff, revalidation)).status, 304);
    assert.equal((await get(avatarPath, '', revalidation)).status, 401);
    assert.equal((await post(avatarPath + '/refresh', {}, '')).status, 401);
  });

  await t.test('automatically refreshes only after 24 hours and a new message', async () => {
    now = initial + 86_400_000 - 1;
    await deliver(phone, phoneName);
    await delay(intervalMs * 2);
    assert.equal(lookups(), 1);
    assert.equal((await contact()).avatar_version, firstVersion);
    now++;
    await delay(intervalMs * 2);
    assert.equal(lookups(), 1);
    await deliver(phone, phoneName);
    await wait(async () => (await contact()).avatar_version !== firstVersion);
    assert.equal(lookups(), 2);
  });

  await t.test('negatively caches an unavailable photo and removes a photo that becomes private on manual refresh', async () => {
    await deliver(hiddenPhone, 'مش مظهر الصورة');
    await wait(() => lookups(hiddenPhone) === 1);
    const hidden = await contact(hiddenPhone);
    assert.equal(hidden.avatar_version, null);
    assert.equal((await get('/contacts/' + hidden.id + '/avatar')).status, 404);
    await deliver(hiddenPhone, 'مش مظهر الصورة');
    await delay(intervalMs * 2);
    assert.equal(lookups(hiddenPhone), 1);
    adapter.pictures.delete(phone);
    assert.equal((await post(avatarPath + '/refresh', {}, staff)).status, 202);
    await wait(async () => (await contact()).avatar_version === null);
    assert.equal((await get(avatarPath)).status, 404);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    adapter.pictures.set(phone, input);
    assert.equal((await post(avatarPath + '/refresh', {}, admin)).status, 202);
    await wait(async () => Boolean((await contact()).avatar_version));
    assert.equal(lookups(), 4);
  });

  await t.test('spaces the queue across different contacts and performs no automatic sends', async () => {
    const numbers = ['201000003000', '201000003001', '201000003002'];
    await Promise.all(numbers.map(number => deliver(number, 'اختبار الدور')));
    await wait(() => numbers.every(number => lookups(number) === 1));
    const times = adapter.lookups.filter(item => numbers.includes(item.phone));
    for (let index = 1; index < times.length; index++) {
      assert.ok(times[index].time - times[index - 1].time >= intervalMs - 1);
    }
    assert.equal(adapter.sendCount, 0);
  });
});

test('the service worker leaves avatar requests alone even when opened directly', async () => {
  let handle: ((event: { request: { method: string; url: string; mode: string }; respondWith: () => void }) => void) | undefined;
  runInNewContext(await readFile(new URL('../../web/sw.js', import.meta.url), 'utf8'), {
    URL, self: { location: { origin: 'https://desk.example' }, addEventListener(kind: string, listener: typeof handle) {
      if (kind === 'fetch') handle = listener;
    } },
  });
  assert.ok(handle);
  for (const mode of ['no-cors', 'navigate']) {
    handle({
      request: { method: 'GET', url: 'https://desk.example/api/contacts/12/avatar?v=fixture', mode },
      respondWith() { assert.fail('Avatar intercepted by the service worker'); },
    });
  }
});

test('original channel uses the current AUTH_DIR after a move, not the saved absolute path', async t => {
  const db = await openMessageStore(undefined, 'memory://');
  t.after(() => db.close());
  const root = await mkdtemp(join(tmpdir(), 'desk-auth-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previouslySaved = join(root, 'old-sandbox-auth');
  const current = join(root, 'current-sandbox-auth');
  await mkdir(current);
  await writeFile(join(current, 'fake-login'), 'fixture only');
  await db.channels.initialize('original', 'تجربة', previouslySaved);
  const used: string[] = [];
  const channels = await openChannels(db.channels, { id: 'original', label: 'تجربة', authDir: current }, (_id, path) =>
    new class extends FakeAdapter {
      override async connect() {
        used.push(path);
        assert.equal(await readFile(join(path, 'fake-login'), 'utf8'), 'fixture only');
        await super.connect();
      }
      onStatus() {}
      logout() { return this.close(); }
      async resetAuth() {}
    }());
  t.after(() => channels.close());
  await channels.start();
  assert.deepEqual(used, [current]);
  assert.equal(channels.states()[0].state, 'connected');
  assert.equal(channels.legacyId, 'original');
});
