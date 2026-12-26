import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

const password = 'phase4 test password';
const adminEnv = { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password };
const item = (text: string, quantity?: string) => ({ text, quantity });
const ids = (rows: { id: number }[]) => rows.map(row => row.id);

async function testDirectory(t: TestContext) {
  await mkdir('data', { recursive: true });
  const path = resolve(await mkdtemp('data/phase4-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('Phase 4 shortages workflows', async t => {
  const path = await testDirectory(t);
  const store = await openMessageStore(undefined, path);
  const adapter = new FakeAdapter();
  await adapter.connect();
  const shutdown = new AbortController();
  const app = createApp(adapter, store, 'test', '127.0.0.1', { shutdown: shutdown.signal });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    shutdown.abort();
    await new Promise<void>(done => server.close(() => done()));
    await adapter.close();
    await store.close();
  }
  t.after(close);
  await store.accounts.bootstrap(adminEnv);
  const [adminUser] = await store.accounts.users(false);
  const alice = (await store.accounts.addStaff('alice', 'أليس', password))!;
  const bob = (await store.accounts.addStaff('bob', 'بوب', password))!;

  async function cookie(username: string) {
    const result = await fetch(base + '/login', {
      method: 'POST', body: new URLSearchParams({ username, password }), redirect: 'manual',
    });
    assert.equal(result.status, 303);
    return result.headers.get('set-cookie')!.split(';')[0];
  }
  const [admin, a, b] = await Promise.all(['admin', 'alice', 'bob'].map(cookie));
  async function api(session: string, route: string, body?: object, status = body ? 204 : 200) {
    const result = await fetch(base + '/api' + route, {
      headers: { Cookie: session, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(result.status, status, result.status === status ? undefined : await result.text());
    return status === 204 ? undefined : result.json();
  }
  const list = (filter = 'all', q = '') => api(a, '/shortages?' + new URLSearchParams({ filter, q }));
  const read = async (id: number) => (await list()).find((card: { id: number }) => card.id === id);
  const detail = (id: number) => api(a, '/tickets/' + id);
  const create = (body: object) => api(a, '/shortages', body, 201).then(row => row.id as number);
  const change = (card: number, action: string, body = {}, session = a, status = 204) =>
    api(session, '/shortages/' + card + '/' + action, body, status);
  async function deliver(waId: string, name: string, key: string, text: string | null) {
    await adapter.deliver({
      customerWaId: waId, customerDisplayName: name, direction: 'incoming', conversation: 'direct',
      type: text === null ? 'image' : 'text', text: text ?? undefined, whatsappMessageId: key, timestamp: new Date(),
    });
    return (await store.board(true)).find(row => row.customer_wa_id === waId)!.id as number;
  }

  const ticket = await deliver('201000005678', 'اسم واتساب', 'message-1', '  بنادول\r\n\n Amoxicillin  ');
  const other = await deliver('55555@lid', 'زبون تاني', 'message-lid', null);
  await api(a, '/tickets/' + ticket + '/customer', { name: 'منى علي', notes: '', tags: [] });
  const message = (await detail(ticket)).messages[0].id;
  const from = (ticketId: number, messageId: number) => '/tickets/' + ticketId + '/shortage-defaults?message=' + messageId;
  const saveFrom = (ticketId: number, data: object, session = a, status = 201) =>
    api(session, '/tickets/' + ticketId + '/shortages', data, status);
  let linked: number;
  let linkedItem: number;
  let manual: number;
  let anonymous: number;
  let secondTicket: number;

  await t.test('creates a card from an editable multiline message and copies the customer profile', async () => {
    const defaults = await api(a, from(ticket, message));
    assert.deepEqual(defaults, {
      message_text: '  بنادول\r\n\n Amoxicillin  ', customer_name: 'منى علي', mobile: '201000005678', open_cards: [],
    });
    await saveFrom(other, { message_id: message, text: defaults.message_text }, a, 404);
    await saveFrom(ticket, { message_id: message, text: ' \n ' }, a, 400);
    const { id } = await saveFrom(ticket, {
      message_id: message, text: defaults.message_text.replace('بنادول', 'بنادول إكسترا'), quantities: ['علبتين', ''],
    });
    linked = id;
    const card = await read(linked);
    assert.equal(card.status, 'open');
    assert.equal(card.created_by, alice.id);
    assert.ok(card.created_at);
    assert.equal(card.ticket_id, ticket);
    assert.equal(card.customer_name, 'منى علي');
    assert.equal(card.mobile, '201000005678');
    assert.deepEqual(card.items.map((row: { text: string; quantity: string; message_id: number }) =>
      [row.text, row.quantity, row.message_id]), [['بنادول إكسترا', 'علبتين', message], ['Amoxicillin', null, message]]);
    linkedItem = card.items[0].id;
    assert.equal((await detail(ticket)).messages[0].added_to_shortages, true);
  });

  await t.test('appends from a later ticket to an open card for the same customer', async () => {
    await api(a, '/tickets/' + ticket + '/stage', { stage: 'done' });
    secondTicket = await deliver('201000005678', 'اسم واتساب', 'message-2', 'فيتامين د');
    assert.notEqual(secondTicket, ticket);
    const messages = (await detail(secondTicket)).messages;
    const secondMessage = messages.find((row: { ticket_id: number }) => row.ticket_id === secondTicket).id;
    assert.deepEqual(ids((await api(b, from(secondTicket, secondMessage))).open_cards), [linked]);
    assert.deepEqual(await saveFrom(secondTicket, { message_id: secondMessage, text: 'فيتامين د', card_id: linked }, b),
      { id: linked });
    const appended = (await read(linked)).items[2];
    assert.equal(appended.message_id, secondMessage);
    assert.equal(appended.source_ticket_id, secondTicket);
    assert.deepEqual(ids((await detail(ticket)).shortages), [linked]);
    assert.deepEqual(ids((await detail(secondTicket)).shortages), [linked]);
    const media = (await detail(other)).messages[0];
    await saveFrom(other, { message_id: media.id, text: 'صنف لعميل تاني', card_id: linked }, b, 409);
    const { id } = await saveFrom(other, { message_id: media.id, text: 'صنف من صورة' }, b);
    assert.equal((await read(id)).mobile, null);
    assert.deepEqual(ids((await api(b, from(other, media.id))).open_cards), [id]);
  });

  await t.test('creates manual cards with several items, with and without customer details', async () => {
    manual = await create({
      customer_name: 'نور أحمد', mobile: '٠١١٠٠٠٠٥٦٧٨', note: 'ملاحظة',
      items: [item('فيتامين سي', '3'), item('Ibuprofen')],
    });
    anonymous = await create({ items: [item('شاش'), item('Thermometer')] });
    const card = await read(manual);
    assert.equal(card.mobile, '01100005678');
    assert.equal(card.note, 'ملاحظة');
    assert.equal(card.ticket_id, null);
    assert.deepEqual(card.items.map((row: { text: string }) => row.text), ['فيتامين سي', 'Ibuprofen']);
    assert.equal((await read(anonymous)).customer_name, null);
    assert.equal((await read(anonymous)).mobile, null);
    await api(a, '/shortages', { items: [] }, 400);
    await api(a, '/shortages', { items: [item(' ')] }, 400);
    assert.deepEqual(ids((await api(a, '/shortages')).slice(0, 2)), [anonymous, manual]);
  });

  await t.test('validates local and international mobile digits and searches item, name and mobile', async () => {
    for (const mobile of ['0121234567', '+01200005678', '555-AB', '1234567890123456', 201000005678]) {
      await api(a, '/shortages', { mobile, items: [item('test')] }, 400);
    }
    const international = await create({ mobile: '+٤٤٧٧٠٠٩٠٠١٢٣', items: [item('international')] });
    assert.equal((await read(international)).mobile, '+447700900123');
    assert.deepEqual(ids(await list('all', 'نور أحمد')), [manual]);
    assert.deepEqual(ids(await list('all', 'بنادول')), [linked]);
    assert.deepEqual(ids(await list('all', 'AMOXICILLIN')), [linked]);
    assert.deepEqual(ids(await list('all', '+201100005678')), [manual]);
    assert.deepEqual(ids(await list('all', '٠١٠٠٠٠٠٥٦٧٨')), [linked]);
    assert.deepEqual(ids(await list('all', '٧٧٠٠٩٠٠')), [international]);
    assert.deepEqual(ids(await list('all', '00447700900123')), [international]);
    assert.deepEqual(await list('all', '%'), []);
  });

  await t.test('offers an open manual card by matching Egyptian local and international mobile formats', async () => {
    const id = await create({ mobile: '01000005678', items: [item('صنف يدوي')] });
    assert.deepEqual(ids((await api(a, from(ticket, message))).open_cards), [id, linked]);
    await saveFrom(ticket, { message_id: message, text: 'صنف من رسالة', card_id: id });
    const card = await read(id);
    assert.equal(card.ticket_id, ticket);
    assert.equal(card.customer_name, 'منى علي');
    assert.equal(card.mobile, '01000005678');
    await change(id, 'delete');
  });

  await t.test('ticks and unticks items, derives status and reopens a closed card when adding an item', async () => {
    const original = (await read(linked)).items;
    await change(linked, 'items/' + linkedItem + '/complete', {}, b);
    await change(linked, 'items/' + linkedItem + '/complete');
    let card = await read(linked);
    assert.equal(card.items[0].done_by, bob.id);
    assert.ok(card.items[0].done_at);
    assert.equal(card.status, 'open');
    for (const row of original.slice(1)) await change(linked, 'items/' + row.id + '/complete');
    assert.equal((await read(linked)).status, 'available');
    assert.ok(!ids(await list('open')).includes(linked));
    assert.ok(ids(await list('available')).includes(linked));
    assert.deepEqual((await api(b, from(ticket, message))).open_cards, []);
    await saveFrom(ticket, { message_id: message, text: 'مش هيتضاف', card_id: linked }, b, 409);
    await change(linked, 'items/' + linkedItem + '/reopen', {}, admin);
    card = await read(linked);
    assert.equal(card.status, 'open');
    assert.equal(card.items[0].done_at, null);
    assert.equal(card.items[0].done_by, null);
    await change(linked, 'items/' + linkedItem + '/complete', {}, b);
    await change(linked, 'items', item('صنف إضافي'), b);
    assert.equal((await read(linked)).status, 'open');
  });

  await t.test('edits cards and items and enforces delete permissions and the one-item minimum', async () => {
    const [first, second] = (await read(anonymous)).items;
    await change(anonymous, 'edit', [], b, 400);
    await change(anonymous, 'edit', { customer_name: 'سلمى', mobile: '00447700900124', note: 'تعديل' }, b);
    await change(anonymous, 'items/' + first.id + '/edit', item('شاش معقم', '2'), b);
    const card = await read(anonymous);
    assert.equal(card.customer_name, 'سلمى');
    assert.equal(card.mobile, '+447700900124');
    assert.equal(card.note, 'تعديل');
    assert.equal(card.items[0].text, 'شاش معقم');
    assert.equal(card.items[0].quantity, '2');
    await change(anonymous, 'items/' + first.id + '/delete', {}, b, 403);
    await change(anonymous, 'delete', {}, b, 403);
    const outcomes = await Promise.all([first, second].map(async row => {
      const result = await fetch(base + '/api/shortages/' + anonymous + '/items/' + row.id + '/delete', {
        method: 'POST', headers: { Cookie: a, 'Content-Type': 'application/json' }, body: '{}',
      });
      return result.status;
    }));
    assert.deepEqual(outcomes.sort(), [204, 409]);
    assert.equal((await read(anonymous)).items.length, 1);
    const remaining = (await read(anonymous)).items[0].id;
    await change(anonymous, 'items/' + remaining + '/complete', {}, b);
    await change(anonymous, 'delete');
    assert.equal(await read(anonymous), undefined);
    await change(manual, 'items/' + (await read(manual)).items[0].id + '/delete', {}, admin);
    await change(manual, 'delete', {}, admin);
    assert.equal(await read(manual), undefined);
  });

  await t.test('publishes SSE on change and never sends WhatsApp messages', async () => {
    const controller = new AbortController();
    try {
      const response = await fetch(base + '/api/events', {
        headers: { Cookie: b }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]),
      });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      async function next() {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false);
          buffer += chunk.value;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame;
      }
      assert.match(await next(), /(?:^|\n)event: update\ndata: \{\}$/);
      await change(linked, 'edit', { note: 'تعديل مباشر' });
      assert.equal(await next(), 'event: update\ndata: {}');
      const second = (await api(b, '/tickets/' + secondTicket)).shortages[0];
      assert.equal(second.note, 'تعديل مباشر');
      await change(linked, 'delete', {}, admin);
      assert.equal(await next(), 'event: update\ndata: {}');
      assert.deepEqual((await detail(ticket)).shortages, []);
      assert.equal((await detail(ticket)).messages[0].added_to_shortages, false);
      assert.equal(adapter.sendCount, 0);
    } finally {
      controller.abort();
    }
  });

  await t.test('stores acting users for creation, editing, completion, reopening and deletion', async () => {
    await close();
    const db = new PGlite(path);
    try {
      const audit = async (entity: string, id: number) => (await db.query(
        'SELECT kind, actor_id FROM work_actions WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, id],
      )).rows;
      assert.deepEqual(await audit('shortage_card', linked), [
        { kind: 'create', actor_id: alice.id }, { kind: 'edit', actor_id: alice.id }, { kind: 'delete', actor_id: adminUser.id },
      ]);
      assert.deepEqual(await audit('shortage_item', linkedItem), [
        { kind: 'create', actor_id: alice.id }, { kind: 'complete', actor_id: bob.id },
        { kind: 'reopen', actor_id: adminUser.id }, { kind: 'complete', actor_id: bob.id }, { kind: 'delete', actor_id: adminUser.id },
      ]);
      const added = await db.query(`SELECT actor_id FROM work_actions WHERE entity = 'shortage_item'
        AND kind = 'create' AND actor_id = $1`, [bob.id]);
      assert.equal(added.rows.length, 3);
      assert.deepEqual(await audit('shortage_card', anonymous), [
        { kind: 'create', actor_id: alice.id }, { kind: 'edit', actor_id: bob.id }, { kind: 'delete', actor_id: alice.id },
      ]);
    } finally {
      await db.close();
    }
  });
});

test('migrates a Phase 3 database with existing messages, tasks, reminders, handovers and audit history', async t => {
  const path = await testDirectory(t);
  const legacy = new PGlite(path);
  try {
    for (const file of ['001_messages.sql', '002_tickets.sql', '003_team.sql', '004_tasks.sql']) {
      await legacy.exec(await readFile(new URL('../../migrations/' + file, import.meta.url), 'utf8'));
    }
    await legacy.exec(`
      INSERT INTO staff_users (username, display_name, password_hash, role)
        VALUES ('admin', 'المشرف', 'unused', 'admin'), ('staff', 'الموظف', 'unused', 'staff');
      INSERT INTO messages (channel_id, customer_wa_id, direction, type, text, whatsapp_message_id, timestamp)
        VALUES ('legacy', '201000005678', 'incoming', 'text', 'رسالة محفوظة', 'legacy-p3', '2026-01-01Z');
      UPDATE tickets SET owner_id = 2;
      INSERT INTO tasks (title, owner_id, ticket_id, created_by, due_at, reminder_sent)
        VALUES ('مهمة محفوظة', 2, 1, 1, '2026-01-01Z', true);
      INSERT INTO task_reminders (task_id, user_id) VALUES (1, 2);
      INSERT INTO handovers (note, snapshot, created_by) VALUES ('تسليم محفوظ', '{"tickets":[]}', 1);
      INSERT INTO handover_acks (handover_id, user_id) VALUES (1, 2);
      INSERT INTO work_actions (entity, entity_id, actor_id, kind)
        VALUES ('task', 1, 1, 'create'), ('handover', 1, 1, 'create'), ('handover', 1, 2, 'ack');
    `);
  } finally {
    await legacy.close();
  }
  const store = await openMessageStore(undefined, path);
  try {
    const ticket = await store.ticket(1);
    assert.equal(ticket.messages[0].text, 'رسالة محفوظة');
    assert.equal(ticket.owner_id, 2);
    assert.equal((await store.tasks.linked(1))[0].title, 'مهمة محفوظة');
    assert.equal((await store.tasks.handovers())[0].acks[0].user_id, 2);
    assert.equal((await store.notifications(2))[0].kind, 'reminder');
    assert.deepEqual(await store.shortages.linked(1), []);
    const [actor] = await store.accounts.users(false);
    const created = await store.shortages.change('create', null, null, actor, { items: [item('صنف قديم')] }, 1, 1);
    assert.equal(created.outcome, 'ok');
  } finally {
    await store.close();
  }
  const reopened = await openMessageStore(undefined, path);
  try {
    assert.equal((await reopened.shortages.linked(1))[0].items[0].text, 'صنف قديم');
  } finally {
    await reopened.close();
  }
  const upgraded = new PGlite(path);
  try {
    assert.deepEqual((await upgraded.query('SELECT entity, kind FROM work_actions ORDER BY id')).rows, [
      { entity: 'task', kind: 'create' }, { entity: 'handover', kind: 'create' }, { entity: 'handover', kind: 'ack' },
      { entity: 'shortage_card', kind: 'create' }, { entity: 'shortage_item', kind: 'create' },
    ]);
  } finally {
    await upgraded.close();
  }
});
