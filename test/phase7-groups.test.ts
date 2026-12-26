import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import type { ChannelMessage, ChannelStatus, GroupIdentity, ManagedChannelAdapter } from '../src/channel.js';
import { isGroupJid } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { openChannels } from '../src/managed-channels.js';
import { FakeAdapter } from './fake-adapter.js';

class GroupAdapter implements ManagedChannelAdapter {
  private readonly messaging = new FakeAdapter();
  private groups?: (groups: readonly GroupIdentity[]) => Promise<void>;
  readonly destinations: string[] = [];
  readonly pictures: string[] = [];

  constructor(readonly id: string, private readonly thumbnail: Buffer) {}
  status() { return this.messaging.status(); }
  connect() { return this.messaging.connect(); }
  close() { return this.messaging.close(); }
  logout() { return this.close(); }
  async resetAuth() {}
  onStatus(_handler: (status: ChannelStatus) => Promise<void>) {}
  onIncoming(handler: (message: ChannelMessage) => Promise<void>) { this.messaging.onIncoming(handler); }
  onGroups(handler: (groups: readonly GroupIdentity[]) => Promise<void>) { this.groups = handler; }
  async listGroups(groups: GroupIdentity[]) { await this.groups?.(groups); }
  deliver(message: ChannelMessage) { return this.messaging.deliver(message); }

  async profilePicture(waId: string) {
    this.pictures.push(waId);
    return this.thumbnail;
  }

  async sendText(to: string, text: string): Promise<ChannelMessage> {
    this.destinations.push(to);
    const message = await this.messaging.sendText(to, text);
    if (!isGroupJid(to)) return message;
    const outgoing: ChannelMessage = { ...message, conversation: 'group', group: { senderWaId: '201000000333' } };
    // A phone echo may reach storage before the reply endpoint attaches the staff actor.
    await this.deliver(outgoing);
    return outgoing;
  }
}

test('WhatsApp groups have private threads, manual replies, and independent visibility', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wa-desk-groups-'));
  const thumbnail = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#28a675' } }).png().toBuffer();
  const store = await openMessageStore(undefined, 'memory://');
  const stop = new AbortController();
  const password = 'group fixture password';
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  await store.accounts.addStaff('staff', 'موظف الجروب', password);
  const adapters = new Map<string, GroupAdapter>();
  const factory = (id: string) => {
    const adapter = new GroupAdapter(id, thumbnail);
    adapters.set(id, adapter);
    return adapter;
  };
  const main = { id: 'groups-main', label: 'الرقم الأول', authDir: root };
  const channels = await openChannels(store.channels, main, factory);
  const pushes: string[] = [];
  const server = createApp(channels, store, 'groups-token', '127.0.0.1', {
    shutdown: stop.signal, avatars: { dataDir: root, intervalMs: 5 },
    push: { publicKey: 'fixture-key', async send(_subscription, payload) { pushes.push(payload); } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    stop.abort();
    await new Promise<void>(done => server.close(() => done()));
    await channels.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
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
  async function call(path: string, body?: object, status = 200, cookie = staff) {
    const response = await fetch(base + path, {
      headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response;
  }
  const get = async (path: string, cookie = staff) => (await call('/api' + path, undefined, 200, cookie)).json();
  const post = (path: string, body: object, status = 204, cookie = staff) => call('/api' + path, body, status, cookie);
  const inbox = (folder: string, cookie = staff) => get('/inbox?folder=' + folder, cookie);
  const jid = '120363000000123456@g.us';
  const otherJid = '123456789-123456789@g.us';
  const participant = '123456789012345@lid';
  const primary = adapters.get(main.id)!;
  const postChannel = '/admin/channels/' + main.id + '/groups';
  const groups = () => inbox('groups');
  const outgoingText = 'استلمت الدرج';
  const incoming: ChannelMessage = {
    direction: 'incoming', conversation: 'group', customerWaId: jid, whatsappMessageId: 'group-1',
    timestamp: new Date(Date.now() - 5000), type: 'image', text: 'صورة اختبار',
    group: { senderWaId: participant, senderName: 'اسم المرسل' },
  };
  let groupId: number;
  let secondId: number;
  const groupPath = () => '/groups/' + groupId;
  const subscription = { endpoint: 'https://fcm.googleapis.com/group-fixture',
    keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) } };
  await post('/push/subscribe', subscription);
  const initialDashboard = await get('/dashboard');

  await t.test('discovers subjects and records sender, media, and unread per channel', async () => {
    const channel = (await get('/admin/channels', admin))[0];
    assert.equal(channel.show_groups, true);
    const second = await (await post('/admin/channels', { name: 'الرقم الثاني' }, 201, admin)).json();
    const secondAdapter = adapters.get(second.id)!;
    await primary.listGroups([{ jid, subject: 'الحضور وتسليم الدرج' }, { jid: otherJid, subject: 'جروب تاني' }]);
    await secondAdapter.deliver({ ...incoming, group: { ...incoming.group, subject: 'على الرقم الثاني' } });
    await Promise.all([primary.deliver(incoming), primary.deliver(incoming)]);
    const data = await groups();
    assert.equal(data.tickets.length, 0);
    assert.equal(data.groups.length, 3);
    assert.deepEqual(data.group_counts, { unread: 2, hidden: 0 });
    groupId = data.groups.find((group: { subject: string }) => group.subject === 'الحضور وتسليم الدرج').id;
    secondId = data.groups.find((group: { subject: string }) => group.subject === 'على الرقم الثاني').id;
    assert.notEqual(groupId, secondId);
    const group = await get(groupPath());
    assert.equal(group.incoming_count, 1);
    assert.equal(group.messages.length, 1);
    assert.equal(group.messages[0].sender_name, 'اسم المرسل');
    assert.equal(group.messages[0].type, 'image');
    assert.equal(group.messages[0].text, 'صورة اختبار');
    assert.ok(group.messages[0].member_id);
    await post(groupPath() + '/read', { count: group.incoming_count });
    assert.equal((await groups()).group_counts.unread, 1);
    assert.equal((await inbox('groups', admin)).group_counts.unread, 2);
  });

  await t.test('stays out of customer counts, workflow, bearer messages, and push', async () => {
    for (const [i, conversation] of (['group', 'broadcast', 'newsletter', 'unknown'] as const).entries()) {
      await primary.deliver({ ...incoming, conversation, customerWaId: '201000000123', whatsappMessageId: 'ignored-' + i });
    }
    await primary.deliver({ ...incoming, whatsappMessageId: 'group-2', type: 'text', timestamp: new Date() });
    for (const folder of ['all', 'mine', 'stage:reception', 'unreplied', 'channel:' + main.id]) {
      const data = await inbox(folder);
      assert.equal(data.tickets.length, 0);
      assert.equal(data.counts.all, 0);
      assert.equal(data.counts.unreplied, 0);
    }
    assert.equal((await get('/board')).tickets.length, 0);
    assert.equal((await get('/contacts')).contacts.length, 0);
    assert.deepEqual((await get('/dashboard')).counts, initialDashboard.counts);
    assert.deepEqual(await store.latest(main.id, 50), []);
    assert.deepEqual(pushes, []);
    assert.deepEqual(primary.destinations, []);
  });

  await t.test('shares cached avatar processing and scopes member pictures to the group', async () => {
    let thread;
    for (let tries = 0; tries < 100; tries++) {
      thread = await get(groupPath());
      if (thread.avatar_version && thread.messages[0].avatar_version) break;
      await delay(20);
    }
    assert.ok(thread.avatar_version);
    assert.ok(thread.messages[0].avatar_version);
    assert.equal(primary.pictures.filter(address => address === jid).length, 1);
    assert.equal(primary.pictures.filter(address => address === participant).length, 1);
    const member = thread.messages[0].member_id;
    for (const path of [groupPath() + '/avatar', groupPath() + '/members/' + member + '/avatar']) {
      await call('/api' + path, undefined, 401, '');
      const image = await call('/api' + path);
      assert.equal(image.headers.get('content-type'), 'image/jpeg');
      assert.equal(image.headers.get('cache-control'), 'private, no-cache');
      assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).width, 128);
    }
    await call('/api/groups/' + secondId + '/members/' + member + '/avatar', undefined, 404);
  });

  await t.test('sends only on explicit reply to the stored group JID and saves the staff actor once', async () => {
    await post(groupPath() + '/reply', { text: '' }, 400);
    await post(groupPath() + '/reply', { text: outgoingText }, 201);
    assert.deepEqual(primary.destinations, [jid]);
    const messages = (await get(groupPath())).messages;
    const sent = messages.filter((message: { text: string }) => message.text === outgoingText);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sender_name, 'موظف الجروب');
    assert.equal(sent[0].direction, 'outgoing');
    assert.equal((await get(groupPath())).incoming_count, 2);
    assert.deepEqual(pushes, []);
  });

  await t.test('hides and restores a noisy group and applies the admin switch only to its channel', async () => {
    await post(groupPath() + '/hidden', { hidden: true });
    assert.ok(!(await groups()).groups.some((group: { id: number }) => group.id === groupId));
    assert.equal((await inbox('hidden-groups')).groups[0].id, groupId);
    assert.equal((await groups()).group_counts.unread, 1);
    await post(groupPath() + '/hidden', { hidden: false });
    assert.ok((await groups()).groups.some((group: { id: number }) => group.id === groupId));
    await post(postChannel, { show_groups: false }, 403);
    await post(postChannel, { show_groups: false }, 200, admin);
    assert.deepEqual((await groups()).groups.map((group: { id: number }) => group.id), [secondId]);
    await call('/api' + groupPath(), undefined, 404);
    await call('/api' + groupPath() + '/avatar', undefined, 404);
    await post(groupPath() + '/reply', { text: 'ما يتبعتش' }, 404);
    await primary.deliver({ ...incoming, whatsappMessageId: 'while-hidden', timestamp: new Date() });
    await post(postChannel, { show_groups: true }, 200, admin);
    assert.equal((await get(groupPath())).incoming_count, 3);
    assert.deepEqual(primary.destinations, [jid]);
    assert.deepEqual(pushes, []);
  });

  await t.test('the subscribed device still receives direct conversation push', async () => {
    await primary.deliver({ ...incoming, conversation: 'direct', customerWaId: '201000000101',
      whatsappMessageId: 'direct-control', timestamp: new Date(), group: undefined });
    for (let tries = 0; !pushes.length && tries < 100; tries++) await delay(20);
    assert.equal(pushes.length, 1);
    assert.deepEqual(primary.destinations, [jid]);
  });
});
