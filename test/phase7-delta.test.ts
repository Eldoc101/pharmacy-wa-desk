import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

test('Phase 7 Delta conversation comfort', async t => {
  const store = await openMessageStore(process.env.PHASE7_DELTA_TEST_DATABASE_URL, 'memory://');
  const adapter = new FakeAdapter();
  await adapter.connect();
  const shutdown = new AbortController();
  const pushes: string[] = [];
  const server = createApp(adapter, store, 'delta-test-token', '127.0.0.1', {
    shutdown: shutdown.signal, snoozeIntervalMs: 25,
    push: { publicKey: 'test-only', async send(_subscription, payload) { pushes.push(payload); } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    shutdown.abort();
    await new Promise<void>(done => server.close(() => done()));
    await store.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const password = 'delta fixture password';
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  const staff = (await store.accounts.addStaff('staff', 'موظفة', password))!;
  const colleague = (await store.accounts.addStaff('colleague', 'زميل', password))!;
  const disabled = (await store.accounts.addStaff('disabled', 'موقوف', password))!;
  await store.accounts.setActive(disabled.id, false);

  async function login(username: string) {
    const response = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }),
    });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie')!.split(';', 1)[0];
  }
  const session = await login(staff.username);
  const other = await login(colleague.username);
  async function api(path: string, body?: object, status = body ? 204 : 200, cookie = session) {
    const response = await fetch(base + '/api' + path, {
      headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    return response.status === 204 ? undefined : response.json();
  }
  const phone = '201000009876';
  const path = (id: number) => '/tickets/' + id;
  const incoming = (text: string, timestamp = new Date()) => ({
    customerWaId: phone, customerDisplayName: 'اسم عربي', type: 'text', text, timestamp,
    direction: 'incoming' as const, conversation: 'direct' as const, whatsappMessageId: randomUUID(),
  });
  const seed = incoming('رسالة لسه ما اتردش عليها');
  await adapter.deliver(seed);
  const id = (await api('/inbox')).tickets[0].id;

  await t.test('quick actions use the same authenticated assignment, move, task and shortage routes', async () => {
    await api(path(id) + '/owner', { owner: staff.id }, 401, '');
    await api(path(id) + '/snooze', { preset: 'hour' }, 401, '');
    await api(path(id) + '/owner', { owner: disabled.id }, 400);
    await api(path(id) + '/owner', { owner: staff.id });
    await api(path(id) + '/move', { stage: 'preparing' });
    await api(path(id) + '/move', { stage: 'done' }, 400);
    const ticket = await api(path(id));
    assert.equal(ticket.owner_id, staff.id);
    assert.equal(ticket.stage, 'preparing');
    const note = await api(path(id) + '/tasks', { title: 'متابعة' }, 201);
    assert.ok(note.id);
    const message = ticket.messages.find((row: { ticket_id: number }) => row.ticket_id === id);
    const shortage = await api(path(id) + '/shortages', { text: 'نواقص', message_id: message.id }, 201);
    assert.ok(shortage.id);
    await api(path(id) + '/read', { count: ticket.incoming_count });
    await api(path(id) + '/unread', {});
    assert.equal((await api('/inbox')).tickets[0].marked_unread, true);
    await api(path(id) + '/read', { count: ticket.incoming_count });
    assert.equal((await api('/inbox')).tickets[0].marked_unread, false);
    assert.equal(adapter.sendCount, 0);
  });

  const subscribe = await api('/push/subscribe', {
    endpoint: 'https://fcm.googleapis.com/phase7-delta/staff',
    keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) },
  });
  assert.equal(subscribe, undefined);
  await api('/profile', { notification_settings: { mine: false, snooze: true } });

  await t.test('snooze hides the row until its time and alerts only the owner once', async () => {
    await api(path(id) + '/snooze', { preset: 'custom', local_time: '2026-02-30T14:00' }, 400);
    await api(path(id) + '/snooze', { preset: 'custom', local_time: '2000-01-01T14:00' }, 400);
    await api(path(id) + '/snooze', { preset: 'hour' });
    assert.deepEqual((await api('/board')).tickets, []);
    assert.deepEqual((await api('/inbox?folder=mine')).tickets, []);
    const snoozed = await api('/inbox?folder=snoozed');
    assert.equal(snoozed.counts.snoozed, 1);
    assert.equal(snoozed.tickets[0].id, id);
    const wakeAt = new Date(snoozed.tickets[0].snoozed_until);
    assert.deepEqual(await store.conversations.wakeDue(new Date(wakeAt.valueOf() - 1)), []);
    const afterWake = new Date(wakeAt.valueOf() + 1);
    assert.deepEqual(await store.conversations.wakeDue(afterWake), [id]);
    assert.deepEqual(await store.conversations.wakeDue(afterWake), []);
    assert.equal((await api('/inbox?folder=mine')).tickets[0].id, id);
    const notices = (await api('/notifications')).filter((row: { kind: string }) => row.kind === 'snooze');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].ticket_id, id);
    assert.deepEqual(await api('/notifications', undefined, 200, other), []);
    await api('/notifications/' + notices[0].id + '/read', { kind: 'snooze' }, 404, other);
    await api('/notifications/' + notices[0].id + '/read', { kind: 'snooze' }, 200);
    for (let i = 0; i < 30 && !pushes.length; i++) await delay(20);
    assert.equal(pushes.length, 1);
    assert.ok(!pushes[0].includes(phone) && !pushes[0].includes(seed.text));
    assert.equal(adapter.sendCount, 0);
  });

  await t.test('a fresh customer message wakes a ticket, a replay does not, and push respects settings', async () => {
    await api('/profile', { notification_settings: { snooze: false } });
    await api(path(id) + '/snooze', { preset: 'morning' });
    await adapter.deliver(seed);
    assert.equal((await api('/inbox?folder=snoozed')).tickets.length, 1);
    const later = incoming('العميل بعت رسالة جديدة');
    await adapter.deliver(later);
    await adapter.deliver(later);
    assert.equal((await api('/inbox?folder=snoozed')).tickets.length, 0);
    assert.equal((await api('/inbox?folder=mine')).tickets[0].id, id);
    const ticket = await api(path(id));
    assert.ok(ticket.actions.some((entry: { kind: string; detail: string }) => entry.kind === 'wake' && entry.detail === 'customer'));
    assert.equal((await api('/notifications')).filter((row: { kind: string }) => row.kind === 'snooze').length, 2);
    await delay(70);
    assert.equal(pushes.length, 1);
    assert.equal(adapter.sendCount, 0);
  });

  await t.test('search categories, filters and density persist independently and can be cleared', async () => {
    const state = { q: 'العميل', categories: ['message'], inbox_q: 'اسم عربي', inbox_sort: 'oldest',
      inbox_filters: { owner: 'mine', unreplied: true } };
    await api('/profile', { search_state: state, density: 'compact' });
    await api('/profile', { search_state: { categories: ['ticket'] } }, 204, other);
    assert.deepEqual((await api('/profile')).search_state, state);
    assert.deepEqual((await api('/profile', undefined, 200, other)).search_state, { categories: ['ticket'] });
    assert.equal((await api('/profile')).density, 'compact');
    assert.equal((await api('/profile', undefined, 200, other)).density, 'comfortable');
    const q = encodeURIComponent('العميل');
    const results = await api('/search?q=' + q + '&categories=message');
    assert.ok(results.length > 0);
    assert.ok(results.every((item: { kind: string; ticket_id: number }) => item.kind === 'message' && item.ticket_id === id));
    await api('/search?q=' + q + '&categories=unknown', undefined, 400);
    await api('/profile', { search_state: { q: '', categories: [], inbox_q: '', inbox_sort: 'newest', inbox_filters: {} } });
    assert.deepEqual((await api('/profile')).search_state,
      { q: '', categories: [], inbox_q: '', inbox_sort: 'newest', inbox_filters: {} });
  });

  await t.test('private and shared saved filters respect visibility, ownership and live counts', async () => {
    const filters = { stage: 'preparing', owner: 'mine', unreplied: true };
    const mine = await api('/inbox/folders', { name: 'متابعتي', shared: false, filters }, 200);
    const shared = await api('/inbox/folders', { name: 'فريق', shared: true, filters: { ...filters, owner: 'owned' } }, 200);
    const folder = (value: number) => '/inbox?folder=custom:' + value;
    assert.equal((await api(folder(mine.id))).folders.find((entry: { id: number }) => entry.id === mine.id).count, 1);
    assert.equal((await api(folder(mine.id), undefined, 200, other)).tickets.length, 0);
    assert.deepEqual((await api('/inbox', undefined, 200, other)).folders.map((entry: { id: number }) => entry.id), [shared.id]);
    assert.equal((await api(folder(shared.id), undefined, 200, other)).tickets.length, 1);
    await api('/inbox/folders/' + shared.id + '/delete', {}, 404, other);
    await api(path(id) + '/snooze', { preset: 'evening' });
    assert.equal((await api('/inbox')).folders.find((entry: { id: number }) => entry.id === shared.id).count, 0);
    await api(path(id) + '/unsnooze', {});
    assert.equal((await api('/inbox')).folders.find((entry: { id: number }) => entry.id === shared.id).count, 1);
  });

  await t.test('internal-note submissions cannot pass through WhatsApp and real receipts advance monotonically', async () => {
    await api(path(id) + '/reply', { mode: 'note', text: '@staff خاص' }, 400);
    const raw = await fetch(base + '/send', { method: 'POST',
      headers: { Authorization: 'Bearer delta-test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'note', text: 'خاص', to: phone }),
    });
    assert.equal(raw.status, 400);
    const saved = await api(path(id) + '/notes', { text: '@staff خاص' }, 201);
    const detail = await api(path(id));
    assert.ok(detail.actions.some((entry: { id: number; kind: string }) => entry.id === saved.id && entry.kind === 'note'));
    assert.ok(detail.messages.every((entry: { text: string }) => entry.text !== '@staff خاص'));
    assert.equal(adapter.sendCount, 0);
    const reply = await api(path(id) + '/reply', { mode: 'reply', text: 'تمام', revision: detail.outgoing_revision }, 201);
    assert.equal(adapter.sendCount, 1);
    await store.conversations.channelReceipt(adapter.id, reply.whatsapp_message_id, 2);
    assert.equal(await store.conversations.channelReceipt(adapter.id, reply.whatsapp_message_id, 1), false);
    const latest = (await api('/inbox')).tickets[0];
    assert.equal(latest.last_direction, 'outgoing');
    assert.equal(latest.receipt, 2);
  });
});
