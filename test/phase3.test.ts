import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { hashPassword } from '../src/accounts.js';
import { openMessageStore } from '../src/db.js';
import type { MessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

const pass = 'phase3 test password';
const adminEnv = { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: pass };
const past = '2020-04-02T11:30';
const future = '2099-04-02T11:30';

async function testDirectory(t: TestContext) {
  await mkdir('data', { recursive: true });
  const path = resolve(await mkdtemp('data/phase3-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function start(store: MessageStore, reminderIntervalMs?: number) {
  const adapter = new FakeAdapter();
  await adapter.connect();
  const shutdown = new AbortController();
  const app = createApp(adapter, store, 'test', '127.0.0.1', { shutdown: shutdown.signal, reminderIntervalMs });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return {
    adapter, base,
    async cookie(username: string) {
      const result = await fetch(base + '/login', {
        method: 'POST', body: new URLSearchParams({ username, password: pass }), redirect: 'manual',
      });
      assert.equal(result.status, 303);
      return result.headers.get('set-cookie')!.split(';')[0];
    },
    async api(cookie: string, path: string, body?: object, status = body ? 204 : 200) {
      const result = await fetch(base + '/api' + path, {
        headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
      });
      assert.equal(result.status, status, result.status === status ? undefined : await result.text());
      return status === 204 ? undefined : result.json();
    },
    async stream(cookie: string, signal: AbortSignal) {
      const response = await fetch(base + '/api/events', { headers: { Cookie: cookie }, signal });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      return async function next() {
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read();
          assert.equal(chunk.done, false);
          buffer += chunk.value;
        }
        const end = buffer.indexOf('\n\n');
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return frame;
      };
    },
    async close() {
      shutdown.abort();
      await new Promise<void>(done => server.close(() => done()));
      await adapter.close();
    },
  };
}

function ids(rows: { id: number }[]) {
  return rows.map(row => row.id);
}

test('Phase 3 task and handover workflows', async t => {
  const path = await testDirectory(t);
  const store = await openMessageStore(undefined, path);
  const app = await start(store);
  let closed = false;
  t.after(async () => {
    if (!closed) {
      await app.close();
      await store.close();
    }
  });
  await store.accounts.bootstrap(adminEnv);
  const [adminUser] = await store.accounts.users(false);
  const alice = (await store.accounts.addStaff('alice', 'أليس', pass))!;
  const bob = (await store.accounts.addStaff('bob', 'بوب', pass))!;
  const [admin, a, b] = await Promise.all(['admin', 'alice', 'bob'].map(app.cookie));
  for (const [index, name] of ['عميل التجهيز', 'عميل الاستقبال'].entries()) {
    await app.adapter.deliver({
      customerWaId: '1555010060' + index, customerDisplayName: name, direction: 'incoming',
      conversation: 'direct', type: 'text', text: '  أول الرسالة\n باقي الكلام  ',
      whatsappMessageId: 'phase3-' + index, timestamp: new Date(),
    });
  }
  const tickets = await store.board(true);
  const ticket = tickets.find(row => row.name === 'عميل التجهيز')!.id;
  const otherTicket = tickets.find(row => row.name === 'عميل الاستقبال')!.id;
  await app.api(a, `/tickets/${ticket}/owner`, { owner: alice.id });
  await app.api(a, `/tickets/${ticket}/stage`, { stage: 'preparing' });
  const read = (id: number) => app.api(a, '/tasks/' + id);
  const create = (fields: object, cookie = a) => app.api(cookie, '/tasks', fields, 201).then(row => row.id as number);
  const list = (filter: string, cookie = a) => app.api(cookie, '/tasks?filter=' + filter);
  const action = (id: number, name: string, cookie = a, fields = {}, status = 204) =>
    app.api(cookie, `/tasks/${id}/${name}`, fields, status);
  let linked: number;
  let fromMessage: number;
  let done: number;
  let removed: number;
  let handover: number;

  await t.test('creates linked tasks using ticket defaults and falls back to the acting owner', async () => {
    const defaults = await app.api(b, `/tickets/${ticket}/task-defaults`);
    assert.deepEqual(defaults, { title: 'عميل التجهيز', owner_id: alice.id });
    linked = (await app.api(b, `/tickets/${ticket}/tasks`, {}, 201)).id;
    const row = await read(linked);
    assert.equal(row.title, 'عميل التجهيز');
    assert.equal(row.owner_id, alice.id);
    assert.equal(row.ticket_id, ticket);
    assert.equal(row.created_by, bob.id);
    assert.ok(row.created_at);
    const fallback = await app.api(b, `/tickets/${otherTicket}/tasks`, {}, 201);
    assert.equal((await read(fallback.id)).owner_id, bob.id);
  });

  await t.test('prefills from the chosen message and rejects a message from another ticket', async () => {
    const detail = await app.api(a, `/tickets/${ticket}`);
    const message = detail.messages[0].id;
    assert.deepEqual(await app.api(a, `/tickets/${ticket}/task-defaults?message=${message}`),
      { title: 'أول الرسالة باقي الكلام', owner_id: alice.id });
    fromMessage = (await app.api(a, `/tickets/${ticket}/tasks`, { message_id: message }, 201)).id;
    assert.equal((await read(fromMessage)).title, 'أول الرسالة باقي الكلام');
    await app.api(a, `/tickets/${otherTicket}/tasks`, { message_id: message }, 404);
    await action(linked, 'complete', b);
    assert.deepEqual(ids((await app.api(a, `/tickets/${ticket}`)).tasks), [fromMessage, linked]);
    await action(linked, 'reopen', b);
  });

  const overdue = await create({ title: 'متأخرة', due: past, owner: alice.id });
  const later = await create({ title: 'مستقبلية', due: future, owner: alice.id });
  const unowned = await create({ title: 'مشتركة' });
  done = await create({ title: 'تمت', owner: alice.id });
  await action(done, 'complete', b);
  const teamOverdue = await create({ title: 'متأخرة لبوب', due: '2020-04-03T11:30', owner: bob.id });

  await t.test('filters mine, all, overdue, unowned, and done in due and creation order', async () => {
    assert.deepEqual(ids(await list('mine')), [overdue, later, fromMessage, linked]);
    assert.deepEqual(ids((await list('all')).slice(0, 3)), [overdue, teamOverdue, later]);
    assert.equal((await list('all')).length, 8);
    assert.deepEqual(ids(await list('overdue')), [overdue, teamOverdue]);
    assert.equal((await list('overdue'))[0].overdue, true);
    assert.deepEqual(ids(await list('unowned')), [unowned]);
    assert.deepEqual(ids(await list('done')), [done]);
  });

  await t.test('completes and reopens with the acting user, edits and assigns', async () => {
    assert.equal((await read(done)).done_by, bob.id);
    assert.ok((await read(done)).done_at);
    await action(done, 'complete');
    assert.equal((await read(done)).done_by, bob.id);
    await action(done, 'reopen', admin);
    const reopened = await read(done);
    assert.equal(reopened.status, 'open');
    assert.equal(reopened.done_by, null);
    assert.equal(reopened.done_at, null);
    await action(done, 'edit', b, { title: 'اتفتحت تاني', notes: 'ملاحظة', owner: bob.id });
    await action(done, 'assign', admin, { owner: null });
    assert.equal((await read(done)).notes, 'ملاحظة');
    assert.equal((await read(done)).owner_id, null);
    await action(done, 'complete', b);
  });

  await t.test('permits deletion only for admins or the creator of an open task', async () => {
    removed = await create({ title: 'مهمة للحذف', owner: bob.id });
    await action(removed, 'delete', b, {}, 403);
    await action(removed, 'delete');
    await app.api(a, '/tasks/' + removed, undefined, 404);
    await action(done, 'delete', a, {}, 403);
    await action(done, 'delete', admin);
    await app.api(a, '/tasks/' + done, undefined, 404);
  });

  let todayTask: number;
  await t.test('My day contains only the signed-in user’s open work and unread mentions', async () => {
    const cairoDate = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Africa/Cairo',
    }).format(new Date());
    todayTask = await create({ title: 'النهارده', due: cairoDate + 'T23:59', owner: alice.id });
    await app.api(b, `/tickets/${otherTicket}/owner`, { owner: bob.id });
    await app.api(b, `/tickets/${ticket}/notes`, { text: '@alice متابعة' }, 201);
    await app.api(a, `/tickets/${otherTicket}/notes`, { text: '@bob متابعة' }, 201);
    const myDay = await app.api(a, '/my-day');
    assert.deepEqual(ids(myDay.tickets), [ticket]);
    assert.deepEqual(ids(myDay.due), [overdue, todayTask]);
    assert.deepEqual(ids(myDay.undated), [fromMessage, linked]);
    assert.deepEqual(myDay.mentions.map((n: { ticket_id: number }) => n.ticket_id), [ticket]);
    await app.api(a, '/notifications/' + myDay.mentions[0].id + '/read', {}, 200);
    assert.deepEqual((await app.api(a, '/my-day')).mentions, []);
    assert.deepEqual(ids((await app.api(b, '/my-day')).tickets), [otherTicket]);
  });

  await t.test('snapshots handover items and delivers task and handover SSE updates within two seconds', async () => {
    const control = new AbortController();
    try {
      const stream = await app.stream(b, AbortSignal.any([control.signal, AbortSignal.timeout(2000)]));
      assert.match(await stream(), /event: update/);
      await action(fromMessage, 'edit', a, { notes: 'تعديل مباشر' });
      assert.match(await stream(), /event: update/);
      assert.equal((await app.api(b, '/tasks/' + fromMessage)).notes, 'تعديل مباشر');
      const entry = await app.api(a, '/handovers', { note: 'تابعوا التجهيز' }, 201);
      handover = entry.id;
      assert.match(await stream(), /event: update/);
      assert.deepEqual(entry.snapshot.tickets, [{ id: ticket, title: 'عميل التجهيز' }]);
      assert.deepEqual(entry.snapshot.overdue.filter((item: { id: number }) => item.id !== todayTask),
        [{ id: overdue, title: 'متأخرة' }, { id: teamOverdue, title: 'متأخرة لبوب' }]);
      assert.deepEqual(entry.snapshot.today, [{ id: todayTask, title: 'النهارده' }]);
      await action(overdue, 'edit', a, { title: 'عنوان أحدث' });
      const history = (await app.api(b, '/handovers')).history;
      assert.deepEqual(history[0].snapshot, entry.snapshot);
    } finally {
      control.abort();
    }
  });

  await t.test('acknowledges the newest handover once per recipient', async () => {
    assert.equal((await app.api(a, '/my-day')).handover, null);
    assert.equal((await app.api(b, '/my-day')).handover.id, handover);
    const ack = `/handovers/${handover}/ack`;
    await app.api(a, ack, {}, 404);
    await app.api(b, ack, {});
    await app.api(b, ack, {});
    assert.equal((await app.api(b, '/my-day')).handover, null);
    assert.equal((await app.api(admin, '/my-day')).handover.id, handover);
    await app.api(admin, ack, {});
    const { history } = await app.api(a, '/handovers');
    assert.deepEqual(history[0].acks.map((row: { user_id: number }) => row.user_id), [bob.id, adminUser.id]);
    assert.ok(history[0].acks.every((row: { acknowledged_at: string }) => row.acknowledged_at));
  });

  await t.test('persists actors for mutations and keeps deletion audit after removing the task', async () => {
    assert.equal(app.adapter.sendCount, 0);
    await app.close();
    await store.close();
    closed = true;
    const db = new PGlite(path);
    try {
      const actions = async (entity: string, id: number) => (await db.query(
        'SELECT kind, actor_id FROM work_actions WHERE entity = $1 AND entity_id = $2 ORDER BY id', [entity, id],
      )).rows;
      assert.deepEqual(await actions('task', linked), [
        { kind: 'create', actor_id: bob.id }, { kind: 'complete', actor_id: bob.id }, { kind: 'reopen', actor_id: bob.id },
      ]);
      assert.deepEqual(await actions('task', done), [
        { kind: 'create', actor_id: alice.id }, { kind: 'complete', actor_id: bob.id },
        { kind: 'reopen', actor_id: adminUser.id }, { kind: 'edit', actor_id: bob.id }, { kind: 'assign', actor_id: bob.id },
        { kind: 'assign', actor_id: adminUser.id }, { kind: 'complete', actor_id: bob.id }, { kind: 'delete', actor_id: adminUser.id },
      ]);
      assert.deepEqual(await actions('task', removed), [
        { kind: 'create', actor_id: alice.id }, { kind: 'delete', actor_id: alice.id },
      ]);
      assert.deepEqual(await actions('handover', handover), [
        { kind: 'create', actor_id: alice.id }, { kind: 'ack', actor_id: bob.id }, { kind: 'ack', actor_id: adminUser.id },
      ]);
    } finally {
      await db.close();
    }
  });
});

test('the server timer reminds the owner once per due time and never calls the adapter', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  const app = await start(store, 100);
  const control = new AbortController();
  t.after(async () => {
    control.abort();
    await app.close();
    await store.close();
  });
  await store.accounts.bootstrap(adminEnv);
  const owner = (await store.accounts.addStaff('owner', 'صاحب المهمة', pass))!;
  const [admin, staff] = await Promise.all(['admin', 'owner'].map(app.cookie));
  const stream = await app.stream(staff, AbortSignal.any([control.signal, AbortSignal.timeout(4000)]));
  const otherStream = await app.stream(admin, control.signal);
  assert.match(await stream(), /event: update/);
  assert.match(await otherStream(), /event: update/);
  const { id } = await app.api(admin, '/tasks', { title: 'تذكير', due: past, owner: owner.id }, 201);
  assert.match(await stream(), /event: update/);
  assert.match(await otherStream(), /event: update/);
  assert.match(await stream(), /event: reminder/);
  assert.match(await otherStream(), /event: update/);
  assert.equal((await app.api(admin, '/notifications')).length, 0);
  assert.deepEqual(await store.tasks.remind(), []);
  const [reminder] = await app.api(staff, '/notifications');
  assert.equal(reminder.task_id, id);
  assert.equal(reminder.kind, 'reminder');
  assert.equal((await app.api(staff, '/board')).counts.reminders, 1);
  await app.api(admin, `/notifications/${reminder.id}/read`, { kind: 'reminder' }, 404);
  assert.deepEqual(await app.api(staff, `/notifications/${reminder.id}/read`, { kind: 'reminder' }, 200), { task_id: id });
  assert.equal((await app.api(staff, '/board')).counts.reminders, 0);
  await app.api(admin, `/tasks/${id}/edit`, { title: 'تذكير معدل', due: past });
  assert.deepEqual(await store.tasks.remind(), []);
  await app.api(admin, `/tasks/${id}/edit`, { due: future });
  assert.deepEqual(await store.tasks.remind(), []);
  await app.api(admin, `/tasks/${id}/edit`, { due: '2020-04-02T11:31' });
  let frame: string;
  do { frame = await stream(); } while (!frame.includes('event: reminder'));
  const notifications = await app.api(staff, '/notifications');
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0].read_at, null);
  assert.notEqual(notifications[0].id, reminder.id);
  assert.deepEqual(await Promise.all([store.tasks.remind(), store.tasks.remind()]), [[], []]);
  assert.equal(app.adapter.sendCount, 0);
});

test('migrates a Phase 2 database and preserves staff, sessions, tickets, actions, mentions, and snippets', async t => {
  const path = await testDirectory(t);
  const legacy = new PGlite(path);
  try {
    for (const name of ['001_messages.sql', '002_tickets.sql', '003_team.sql']) {
      await legacy.exec(await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8'));
    }
    await legacy.query(`INSERT INTO staff_users (username, display_name, password_hash, role)
      VALUES ('admin', 'المشرف', $1, 'admin'), ('staff', 'الموظف', $1, 'staff')`, [await hashPassword(pass)]);
    await legacy.exec(`
      INSERT INTO messages (channel_id, customer_wa_id, direction, type, text, whatsapp_message_id, timestamp)
        VALUES ('legacy', '15550100600', 'incoming', 'text', 'رسالة محفوظة', 'legacy-p2', '2026-01-01Z');
      UPDATE tickets SET owner_id = 2;
      SELECT move_ticket_as(1, 'preparing', 1);
      INSERT INTO ticket_actions (ticket_id, actor_id, kind, detail) VALUES (1, 1, 'note', 'ملاحظة محفوظة');
      INSERT INTO staff_notifications (action_id, user_id) VALUES (2, 2);
      INSERT INTO reply_snippets (title, text) VALUES ('رد', 'رد محفوظ');
    `);
    const sessionToken = 'a'.repeat(64);
    const { createHash } = await import('node:crypto');
    await legacy.query(`INSERT INTO staff_sessions VALUES ($1, 2, now() + interval '1 hour', 0)`,
      [createHash('sha256').update(sessionToken).digest('hex')]);
  } finally {
    await legacy.close();
  }
  const store = await openMessageStore(undefined, path);
  try {
    assert.equal(await store.accounts.bootstrap({}), false);
    assert.equal((await store.accounts.session('a'.repeat(64)))?.id, 2);
    const ticket = await store.ticket(1);
    assert.equal(ticket.owner_id, 2);
    assert.equal(ticket.stage, 'preparing');
    assert.equal(ticket.messages[0].text, 'رسالة محفوظة');
    assert.equal(ticket.actions[1].detail, 'ملاحظة محفوظة');
    assert.equal((await store.notifications(2))[0].ticket_id, 1);
    assert.equal((await store.snippets())[0].text, 'رد محفوظ');
    assert.deepEqual(await store.tasks.linked(1), []);
    await store.tasks.create({}, 1, 1, null);
  } finally {
    await store.close();
  }
  const reopened = await openMessageStore(undefined, path);
  try {
    assert.equal((await reopened.tasks.linked(1))[0].owner_id, 2);
    assert.equal((await reopened.notifications(2)).length, 1);
  } finally {
    await reopened.close();
  }
});
