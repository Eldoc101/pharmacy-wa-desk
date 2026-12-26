import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

test('Delta 9 shortage batches and follow-up', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  const adapter = new FakeAdapter();
  const shutdown = new AbortController();
  const password = 'shortage follow-up fixture';
  const pushes: string[] = [];
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  const staff = (await store.accounts.addStaff('staff', 'موظف التجربة', password))!;
  await adapter.connect();
  const server = createApp(adapter, store, 'follow-up-test-token', '127.0.0.1', {
    shutdown: shutdown.signal, push: { publicKey: 'fixture-key', async send(_device, payload) { pushes.push(payload); } },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    shutdown.abort();
    await new Promise<void>(done => server.close(() => done()));
    await adapter.close();
    await store.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function login(username: string) {
    const response = await fetch(base + '/login', {
      method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }),
    });
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie')!.split(';')[0];
  }
  const admin = await login('admin');
  const user = await login('staff');
  async function api(path: string, body?: object, status = body ? 204 : 200, cookie = user) {
    const response = await fetch(base + '/api' + path, {
      headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    if (status !== 204) return response.json();
  }
  const name = 'اسم عميل للنواقص';
  const phone = '201000006789';
  const text = 'صنف خاص بالتجربة';
  await api('/push/subscribe', { endpoint: 'https://fcm.googleapis.com/delta9-fixture',
    keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) } });
  async function deliver(id: string, type: string, body?: string, address = phone) {
    await adapter.deliver({ conversation: 'direct', direction: 'incoming', type, customerWaId: address,
      customerDisplayName: name, whatsappMessageId: id, timestamp: new Date(), text: body });
  }
  await deliver('one', 'text', text);
  await deliver('two', 'image');
  await deliver('three', 'voice');
  await deliver('other', 'text', 'عميل مختلف', '201000006788');
  const cards = await api('/board');
  const ticket = cards.tickets.find((row: { customer_wa_id: string }) => row.customer_wa_id === phone).id;
  const other = cards.tickets.find((row: { customer_wa_id: string }) => row.customer_wa_id !== phone).id;
  const ticketPath = '/tickets/' + ticket;
  const listing = (await api(ticketPath)).messages;
  const [textId, imageId, voiceId] = listing.map((message: { id: number }) => message.id);
  const foreignId = (await api('/tickets/' + other)).messages[0].id;
  const items = [
    { message_id: textId, text, quantity: '2' },
    { message_id: imageId, text: '[صورة]' },
    { message_id: voiceId, text: '[فويس]' },
  ];
  let card: number;
  const cardPath = () => '/shortages/' + card;
  const read = async () => (await api('/shortages?filter=all&card=' + card))[0];
  const action = (route: string) => api(cardPath() + '/' + route, {});
  let first: number;
  let second: number;

  await t.test('multi-select creates one card with individual sources and can append to an open card', async () => {
    const defaults = await api(ticketPath + '/shortage-defaults?messages=' + [textId, imageId, voiceId].join(','));
    assert.deepEqual(defaults.messages.map((message: { type: string }) => message.type), ['text', 'image', 'voice']);
    assert.deepEqual(defaults.open_cards, []);
    await api(ticketPath + '/shortages', { items: [items[0], { ...items[1], message_id: foreignId }] }, 404);
    assert.deepEqual(await api('/shortages?filter=all'), []);
    await api(ticketPath + '/shortages', { items: [items[0], items[0]] }, 400);
    ({ id: card } = await api(ticketPath + '/shortages', { items: items.slice(0, 2) }, 201));
    const options = await api(ticketPath + '/shortage-defaults?messages=' + voiceId);
    assert.equal(options.open_cards[0].id, card);
    assert.equal((await api(ticketPath + '/shortages', { card_id: card, items: items.slice(2) }, 201)).id, card);
    const saved = await read();
    assert.deepEqual(saved.items.map((item: { message_id: number; source_ticket_id: number }) =>
      [item.message_id, item.source_ticket_id]), [[textId, ticket], [imageId, ticket], [voiceId, ticket]]);
    assert.equal(saved.ticket_id, ticket);
    assert.equal(saved.contact_id, (await api(ticketPath)).contact_id);
    [first, second] = saved.items.map((item: { id: number }) => item.id);
  });

  await t.test('partial availability has a private notification and the draft performs no send', async () => {
    // Positive control: direct incoming messages can produce device pushes on this session.
    for (let tries = 0; pushes.length < 4 && tries < 100; tries++) await delay(20);
    assert.equal(pushes.length, 4);
    assert.ok(pushes.every(payload => ![name, phone, text].some(value => payload.includes(value))));
    await api(cardPath() + '/items/' + first + '/complete', {}, 204, admin);
    const card = await read();
    assert.equal(card.status, 'open');
    assert.equal(card.awaiting_notice, true);
    assert.equal((await api('/shortages?filter=available'))[0].id, card.id);
    assert.equal((await api('/shortages/counts')).awaiting_notice, 1);
    assert.equal((await api('/dashboard')).shortages_awaiting_notice, 1);
    const notifications = await api('/notifications');
    const alert = notifications.find((entry: { kind: string }) => entry.kind === 'shortage');
    assert.ok(alert);
    const alertJSON = JSON.stringify(alert);
    assert.ok(![name, phone, text].some(value => alertJSON.includes(value)));
    assert.ok(!(await api('/notifications', undefined, 200, admin)).some((entry: { kind: string }) => entry.kind === 'shortage'));
    assert.equal((await api('/notifications/' + alert.id + '/read', { kind: 'shortage' }, 200)).card_id, card.id);
    const prepared = await api(cardPath() + '/reply-draft');
    assert.equal(prepared.ticket_id, ticket);
    assert.ok(prepared.text.includes(name));
    assert.ok(prepared.text.includes(text + ' × 2'));
    assert.ok(!prepared.text.includes('[صورة]'));
    assert.deepEqual(prepared.draft.items.map((entry: { id: number }) => entry.id), [first]);
    assert.equal(adapter.sendCount, 0);
    assert.equal(pushes.length, 4);
  });

  await t.test('a manual edited reply links the message and only advances the draft batch', async () => {
    const prepared = await api(cardPath() + '/reply-draft');
    await action('items/' + second + '/complete');
    await api('/tickets/' + other + '/reply', { text: 'wrong recipient', shortage_draft: prepared.draft }, 409);
    assert.equal(adapter.sendCount, 0);
    const sent = await api(ticketPath + '/reply', { text: prepared.text + '\nممكن تعدي علينا.', shortage_draft: prepared.draft }, 201);
    assert.equal(sent.shortage_updated, true);
    assert.equal(adapter.sendCount, 1);
    const available = await read();
    assert.ok(available.items[0].notified_at);
    assert.equal(available.items[1].notified_at, null);
    assert.equal(available.items[2].done_at, null);
    assert.equal(available.awaiting_notice, true);
    const entry = available.history.find((row: { detail: string }) => row.detail === 'notified');
    assert.equal(entry.message_id, sent.id);
    assert.equal(entry.actor_name, staff.display_name);
    const detail = await api(ticketPath);
    assert.ok(detail.shortage_events.some((event: { message_id: number }) => event.message_id === sent.id));
    const contact = await api('/contacts/' + detail.contact_id);
    assert.ok(contact.shortage_events.some((event: { message_id: number }) => event.message_id === sent.id));
    await action('deliver');
    const partial = await read();
    assert.ok(partial.items[0].delivered_at);
    assert.equal(partial.items[1].delivered_at, null);
    assert.equal(partial.status, 'open');
    await action('undo_delivered');
    assert.equal((await read()).items[0].delivered_at, null);
    await action('undo_notified');
    assert.equal((await read()).items[0].notified_at, null);
    const stale = await api(cardPath() + '/reply-draft');
    await action('undo_available');
    await api(ticketPath + '/reply', { text: stale.text, revision: sent.revision, shortage_draft: stale.draft }, 409);
    assert.equal(adapter.sendCount, 1);
  });

  await t.test('phone-only cards can be notified, delivered, and moved back without WhatsApp', async () => {
    ({ id: card } = await api('/shortages', { mobile: '01000003456', items: [{ text: 'صنف للتليفون' }] }, 201));
    const id = (await read()).items[0].id;
    await action('items/' + id + '/complete');
    assert.equal((await read()).status, 'available');
    await api(cardPath() + '/reply-draft', undefined, 409);
    await action('notify_phone');
    assert.equal((await read()).status, 'notified');
    await action('deliver');
    const closed = await read();
    assert.equal(closed.status, 'delivered');
    assert.deepEqual(closed.history.map((entry: { detail: string }) => entry.detail), ['available', 'notified_phone', 'delivered']);
    await action('undo_delivered');
    assert.equal((await read()).status, 'notified');
    await action('undo_notified');
    assert.equal((await read()).status, 'available');
    await action('undo_available');
    assert.equal((await read()).status, 'open');
    assert.equal(adapter.sendCount, 1);
    assert.equal(pushes.length, 4);
  });
});
