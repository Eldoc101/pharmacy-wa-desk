import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChannelMessage, ChannelStatus, ManagedChannelAdapter } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { openChannels } from '../src/managed-channels.js';
import { FakeAdapter } from './fake-adapter.js';

class FakeWhatsApp implements ManagedChannelAdapter {
  private readonly messaging = new FakeAdapter();
  private report?: (status: ChannelStatus) => Promise<void>;
  private current: ChannelStatus = { state: 'disconnected' };
  logoutCount = 0;
  resetCount = 0;

  constructor(readonly id: string, readonly authDir: string) {}

  get sendCount() { return this.messaging.sendCount; }
  status() { return this.current; }
  async close() { this.current = { state: 'disconnected' }; }
  onIncoming(handler: (message: ChannelMessage) => Promise<void>) { this.messaging.onIncoming(handler); }
  deliver(message: ChannelMessage) { return this.messaging.deliver(message); }
  sendText(to: string, text: string) { return this.messaging.sendText(to, text); }

  async connect() {
    const phone = await readFile(join(this.authDir, 'creds.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    this.current = phone ? { state: 'connected', phone } : { state: 'awaiting_scan', qr: 'first-fixture-qr' };
  }

  onStatus(handler: (status: ChannelStatus) => Promise<void>) { this.report = handler; }

  async statusUpdate(status: ChannelStatus) {
    this.current = status;
    await this.report?.(status);
  }

  async scan(phone: string) {
    await mkdir(this.authDir, { recursive: true });
    await writeFile(join(this.authDir, 'creds.json'), phone);
    await this.statusUpdate({ state: 'connected', phone });
  }

  async logout() {
    this.logoutCount++;
    this.current = { state: 'logged_out' };
    void this.report?.(this.current);
  }

  async resetAuth() {
    this.resetCount++;
    await rm(join(this.authDir, 'creds.json'), { force: true });
  }
}

test('Phase 7 WhatsApp channel management', async t => {
  const authDir = await mkdtemp(join(tmpdir(), 'wa-desk-channels-'));
  const envPhone = '201000000111';
  const legacy = { id: 'old-dev-number', label: 'رقم التجربة', authDir };
  const store = await openMessageStore(undefined, 'memory://');
  const shutdown = new AbortController();
  const password = 'channel fixture password';
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  await store.accounts.addStaff('staff', 'الموظف', password);
  await writeFile(join(authDir, 'creds.json'), envPhone);
  const incoming = (text: string, id: string) => ({
    direction: 'incoming' as const, conversation: 'direct' as const, type: 'text', text,
    whatsappMessageId: id, customerWaId: '201000000555', timestamp: new Date(),
  });
  await store.receive(legacy.id, incoming('before the upgrade', 'legacy-existing'));

  const instances = new Map<string, FakeWhatsApp>();
  const factory = (id: string, dir: string) => {
    const adapter = new FakeWhatsApp(id, dir);
    instances.set(id, adapter);
    return adapter;
  };
  const channels = await openChannels(store.channels, legacy, factory);
  const pushes: { endpoint: string; body: string; url: string }[] = [];
  const token = 'channels-test-token';
  const bearer = { Authorization: 'Bearer ' + token };
  const server = createApp(channels, store, token, '127.0.0.1', {
    shutdown: shutdown.signal, push: { publicKey: 'fake-key', async send(subscription, payload) {
      pushes.push({ endpoint: subscription.endpoint, ...JSON.parse(payload) });
    } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    shutdown.abort();
    await new Promise<void>(done => server.close(() => done()));
    await channels.close();
    await store.close();
    await rm(authDir, { recursive: true, force: true });
  });
  await channels.start();
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  async function login(username: string) {
    const response = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }),
    });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  const admin = await login('admin');
  const staff = await login('staff');
  async function request(path: string, { body, status = 200, headers = { Cookie: admin } }: {
    body?: object; status?: number; headers?: Record<string, string>;
  } = {}) {
    const response = await fetch(base + path, {
      headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response;
  }
  const api = async (path: string, body?: object, status = 200, cookie = admin) => {
    const result = await request('/api' + path, { body, status, headers: { Cookie: cookie } });
    return status === 204 ? undefined : result.json();
  };
  const settings = '/admin/channels';
  const actionPath = (id: string, action: string) => settings + '/' + id + '/' + action;
  const instance = (id: string) => instances.get(id)!;
  let first: string;
  let second: string;

  await t.test('imports the env channel once using the existing auth folder and legacy token defaults', async () => {
    assert.equal(instance(legacy.id).authDir, authDir);
    assert.equal(await readFile(join(authDir, 'creds.json'), 'utf8'), envPhone);
    const entries = await api(settings);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].phone, envPhone);
    assert.equal(entries[0].state, 'connected');
    assert.ok(entries[0].last_connected_at);
    assert.deepEqual(await (await request('/health', { headers: bearer })).json(),
      { channel_id: legacy.id, state: 'connected' });
    const messages = await (await request('/messages', { headers: bearer })).json();
    assert.equal(messages[0].channel_id, legacy.id);
    assert.equal(messages[0].text, 'before the upgrade');
    assert.equal(instance(legacy.id).sendCount, 0);
  });

  await t.test('adds channels, rotates the QR, and publishes the linked number and time', async () => {
    await api(settings, { name: ' ' }, 400);
    const entry = await api(settings, { name: 'رقم الصيدلية ١' }, 201);
    first = entry.id;
    assert.equal(instance(first).authDir, join(authDir, first));
    assert.equal(entry.state, 'awaiting_scan');
    const firstQr = await api(actionPath(first, 'pairing'));
    assert.match(firstQr.image, /^data:image\/png;base64,/);
    const legacyQr = await request('/qr?channel_id=' + first, { headers: bearer });
    assert.match(legacyQr.headers.get('content-type')!, /^image\/png/);
    assert.match(legacyQr.headers.get('cache-control')!, /no-store/);
    await instance(first).statusUpdate({ state: 'awaiting_scan', qr: 'rotated-fixture-qr' });
    assert.notEqual((await api(actionPath(first, 'pairing'))).image, firstQr.image);
    const phone = '201000000222';
    await instance(first).scan(phone);
    const paired = await api(actionPath(first, 'pairing'));
    assert.equal(paired.image, null);
    assert.equal(paired.phone, phone);
    assert.ok(paired.last_connected_at);
    assert.equal(paired.state, 'connected');
    assert.equal((await api(actionPath(first, 'rename'), { name: 'فرع الصيدلية' })).label, 'فرع الصيدلية');

    second = (await api(settings, { name: 'رقم الصيدلية ٢' }, 201)).id;
    await instance(second).scan('201000000333');
    const inbox = await api('/inbox', undefined, 200, staff);
    assert.equal(inbox.channels.length, 3);
    assert.deepEqual(Object.keys(inbox.channels[0]).sort(), ['id', 'label', 'state']);
    assert.ok((await api(settings)).every((channel: { state: string }) => channel.state === 'connected'));
    assert.ok([...instances.values()].every(adapter => adapter.sendCount === 0));
  });

  await t.test('protects every management route and QR from staff and bearer-only access', async () => {
    await api(settings, undefined, 403, staff);
    await api(settings, { name: 'محاولة' }, 403, staff);
    await api(actionPath(first, 'pairing'), undefined, 403, staff);
    for (const action of ['rename', 'start', 'stop', 'logout', 'relink']) {
      await api(actionPath(first, action), {}, 403, staff);
    }
    await request('/qr?channel_id=' + first, { headers: { Cookie: staff }, status: 403 });
    await request('/api' + settings, { headers: bearer, status: 401 });
    assert.ok([...instances.values()].every(adapter => adapter.sendCount === 0));
  });

  await t.test('receives and sends independently by channel, with no automatic replies', async () => {
    await instance(first).deliver(incoming('first inbound', 'same-whatsapp-id'));
    await instance(second).deliver(incoming('second inbound', 'same-whatsapp-id'));
    const firstTickets = (await api('/inbox?folder=channel:' + first)).tickets;
    const secondTickets = (await api('/inbox?folder=channel:' + second)).tickets;
    assert.equal(firstTickets.length, 1);
    assert.equal(secondTickets.length, 1);
    assert.notEqual(firstTickets[0].id, secondTickets[0].id);
    assert.equal(instance(first).sendCount + instance(second).sendCount, 0);
    await request('/send', {
      headers: bearer, status: 404, body: { channel_id: null, to: '201000000555', text: 'wrong channel' },
    });
    const reply = await api('/tickets/' + firstTickets[0].id + '/reply', { text: 'explicit reply' }, 201, staff);
    assert.equal(reply.channel_id, first);
    const tokenSend = await request('/send', {
      headers: bearer, status: 201, body: { channel_id: second, to: '201000000555', text: 'explicit token reply' },
    });
    assert.equal((await tokenSend.json()).channel_id, second);
    assert.equal(instance(first).sendCount, 1);
    assert.equal(instance(second).sendCount, 1);
    assert.equal(instance(legacy.id).sendCount, 0);
    const firstMessages = await (await request('/messages?channel_id=' + first, { headers: bearer })).json();
    const secondMessages = await (await request('/messages?channel_id=' + second, { headers: bearer })).json();
    assert.deepEqual(firstMessages.map((row: { text: string }) => row.text), ['explicit reply', 'first inbound']);
    assert.deepEqual(secondMessages.map((row: { text: string }) => row.text), ['explicit token reply', 'second inbound']);
  });

  await t.test('reports a disconnect once and fans in-app notifications and generic push out to admins only', async () => {
    for (const [device, cookie] of [['admin1', admin], ['admin2', admin], ['staff', staff]]) {
      await api('/push/subscribe', {
        endpoint: 'https://fcm.googleapis.com/channels/' + device,
        keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) },
      }, 204, cookie);
    }
    await instance(first).statusUpdate({ state: 'disconnected' });
    await instance(first).statusUpdate({ state: 'connecting' });
    await instance(first).statusUpdate({ state: 'disconnected' });
    const state = (await api('/board', undefined, 200, staff)).channels
      .find((item: { id: string }) => item.id === first);
    assert.equal(state.state, 'disconnected');
    const notices = await api('/notifications');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].kind, 'channel');
    assert.equal((await api('/board')).counts.channel_alerts, 1);
    assert.deepEqual(await api('/notifications', undefined, 200, staff), []);
    await api('/notifications/' + notices[0].id + '/read', { kind: 'channel' }, 404, staff);
    await api('/notifications/' + notices[0].id + '/read', { kind: 'channel' });
    assert.equal((await api('/board')).counts.channel_alerts, 0);
    for (let tries = 0; pushes.length < 2 && tries < 100; tries++) await delay(10);
    assert.deepEqual(pushes.map(entry => entry.endpoint.split('/').pop()).sort(), ['admin1', 'admin2']);
    for (const { body, url } of pushes) {
      assert.equal(body, 'قناة واتساب فصلت. راجع حالة القنوات.');
      assert.equal(url, '/#settings-page?panel=channels');
    }
    assert.equal(instance(first).sendCount, 1);
    assert.equal(instance(second).sendCount, 1);
  });

  await t.test('logs out, relinks using a new QR, and supports pause and resume', async () => {
    const previous = instance(second);
    const loggedOut = await api(actionPath(second, 'logout'), {});
    assert.equal(previous.logoutCount, 1);
    assert.equal(loggedOut.state, 'logged_out');
    assert.equal((await api(actionPath(second, 'pairing'))).image, null);
    assert.equal((await api('/notifications')).length, 2);
    await api(actionPath(second, 'start'), {}, 409);
    const relinked = await api(actionPath(second, 'relink'), {});
    assert.equal(relinked.state, 'awaiting_scan');
    assert.equal(relinked.phone, null);
    assert.notEqual(instance(second), previous);
    assert.equal(instance(second).resetCount, 1);
    await previous.statusUpdate({ state: 'connected', phone: '201000000333' });
    assert.match((await api(actionPath(second, 'pairing'))).image, /^data:image\/png/);
    await instance(second).scan('201000000444');
    const stopped = await api(actionPath(second, 'stop'), {});
    assert.equal(stopped.state, 'disconnected');
    assert.equal(stopped.enabled, false);
    assert.equal(await readFile(join(authDir, second, 'creds.json'), 'utf8'), '201000000444');
    assert.equal((await api(actionPath(second, 'start'), {})).state, 'connected');
    assert.equal(instance(second).sendCount, 0);
  });

  await t.test('starts all enabled numbers again on boot and keeps the original legacy channel', async () => {
    await instance(first).scan('201000000222');
    await channels.close();
    const restarted = await openChannels(store.channels, { ...legacy, id: 'ignored-new-env-id' }, factory);
    try {
      assert.equal(restarted.legacyId, legacy.id);
      await restarted.start();
      assert.equal(restarted.adminList().length, 3);
      assert.ok(restarted.adminList().every(channel => channel.state === 'connected'));
      assert.equal(instance(legacy.id).authDir, authDir);
      assert.equal(instance(first).authDir, join(authDir, first));
      assert.equal(instance(second).authDir, join(authDir, second));
      assert.ok([...instances.values()].every(adapter => adapter.sendCount === 0));
    } finally {
      await restarted.close();
    }
  });
});
