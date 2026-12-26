import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { ChannelMessage } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

const username = 'phase1-admin';
const password = 'shared password';
const token = 'phase1-token';

function message(whatsappMessageId: string, customerWaId = '15550100123', direction: ChannelMessage['direction'] = 'incoming'): ChannelMessage {
  return {
    conversation: 'direct', direction, type: 'text', text: 'رسالة',
    customerWaId, customerDisplayName: direction === 'incoming' ? 'اسم واتساب' : undefined,
    whatsappMessageId, timestamp: new Date(),
  };
}

test('Phase 1 board with fake channels and embedded Postgres', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  const adapter = new FakeAdapter();
  const second = new FakeAdapter();
  Object.defineProperty(second, 'id', { value: 'other-channel' });
  await Promise.all([adapter.connect(), second.connect()]);
  const closing = new AbortController();
  await store.accounts.bootstrap({ ADMIN_USERNAME: username, ADMIN_PASSWORD: password });
  const server = createApp([adapter, second], store, token, '127.0.0.1', {
    trustProxy: 'loopback', shutdown: closing.signal,
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    closing.abort();
    await new Promise<void>(done => server.close(() => done()));
    await Promise.all([adapter.close(), second.close(), store.close()]);
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = (value: string, headers: Record<string, string> = {}) => fetch(`${base}/login`, {
    method: 'POST', body: new URLSearchParams({ username, password: value }), redirect: 'manual', headers,
  });
  const session = await login(password);
  assert.equal(session.status, 303);
  const rawCookie = session.headers.get('set-cookie')!;
  const cookie = rawCookie.split(';')[0];
  const staff = { Cookie: cookie };
  const api = (path: string, data?: object) => fetch(`${base}/api${path}`, {
    headers: { ...staff, ...(data && { 'Content-Type': 'application/json' }) },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
  });
  const detail = async (id: number) => {
    const response = await api(`/tickets/${id}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const board = async () => {
    const response = await api('/board');
    assert.equal(response.status, 200);
    return response.json();
  };
  const ticketFor = (waId: string) => store.board(true).then(rows =>
    rows.find(row => row.customer_wa_id === waId && row.channel_id === adapter.id));

  await t.test('requires a session for the board, its script and staff APIs', async () => {
    const loginPage = await fetch(base);
    assert.match(await loginPage.text(), /اسم المستخدم/);
    const page = await fetch(base, { headers: staff });
    assert.match(await page.text(), /التجهيز والرد/);
    assert.equal((await fetch(base + '/assets/board.js')).status, 401);
    assert.match((await fetch(base + '/assets/board.js', { headers: staff })).headers.get('content-type')!, /javascript/);
    for (const path of ['/api/board', '/api/events', '/api/tickets/1', '/qr']) {
      assert.equal((await fetch(base + path)).status, 401);
    }
    assert.equal((await fetch(base + '/api/tickets/1/reply', { method: 'POST' })).status, 401);
    const bearer = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(base + '/api/board', { headers: bearer })).status, 401);
    assert.equal((await fetch(base + '/messages', { headers: bearer })).status, 200);
    assert.equal(adapter.sendCount, 0);
  });

  await t.test('rejects the wrong password, throttles repeated failures, and secures HTTPS cookies', async () => {
    assert.match(rawCookie, /; HttpOnly; SameSite=Lax/i);
    assert.doesNotMatch(rawCookie, /; Secure/i);
    const tls = await login(password, { 'X-Forwarded-Proto': 'https' });
    assert.equal(tls.status, 303);
    assert.match(tls.headers.get('set-cookie')!, /; Secure/i);
    for (let attempt = 0; attempt < 5; attempt++) {
      const wrong = await login('wrong');
      assert.equal(wrong.status, 401);
      assert.equal(wrong.headers.get('set-cookie'), null);
    }
    const throttled = await login('wrong');
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) > 0);
  });

  const first = message('arrival');
  let firstTicket: number;
  let nextTicket: number;
  await t.test('opens a ticket in reception and marks it unread until viewed', async () => {
    await adapter.deliver(first);
    const result = await board();
    assert.equal(result.tickets.length, 1);
    const [ticket] = result.tickets;
    firstTicket = ticket.id;
    assert.equal(ticket.stage, 'reception');
    assert.equal(ticket.unread, true);
    assert.equal(ticket.name, 'اسم واتساب');
    assert.equal(ticket.last_customer_message_at, first.timestamp.toISOString());
    const opened = await detail(firstTicket);
    assert.equal((await api(`/tickets/${firstTicket}/read`, { count: opened.incoming_count })).status, 204);
    assert.equal((await board()).tickets[0].unread, false);
  });

  await t.test('joins the open ticket and deduplicates arrivals', async () => {
    const next = message('second-arrival');
    await Promise.all([adapter.deliver(next), adapter.deliver(next)]);
    const result = await board();
    assert.equal(result.tickets.length, 1);
    assert.equal(result.tickets[0].unread, true);
    assert.equal(result.tickets[0].id, firstTicket);
    assert.equal((await detail(firstTicket)).incoming_count, 2);
  });

  await t.test('moves through preparing and records the close time when moved to done', async () => {
    const path = `/tickets/${firstTicket}/stage`;
    assert.equal((await api(path, { stage: 'preparing' })).status, 204);
    assert.equal((await ticketFor(first.customerWaId))!.stage, 'preparing');
    assert.equal((await detail(firstTicket)).closed_at, null);
    const beforeClose = Date.now();
    assert.equal((await api(path, { stage: 'done' })).status, 204);
    const closed = await detail(firstTicket);
    assert.equal(closed.stage, 'done');
    assert.ok(Date.parse(closed.closed_at) >= beforeClose);
    assert.ok(Date.parse(closed.closed_at) <= Date.now());
    assert.ok((await board()).tickets.some((row: { id: number }) => row.id === firstTicket));
  });

  await t.test('opens a new ticket for an incoming message after done', async () => {
    await adapter.deliver(first); // A replay of an old delivery cannot reopen the customer.
    assert.equal((await board()).tickets.length, 1);
    await adapter.deliver(message('after-done'));
    const result = await board();
    const open = result.tickets.find((row: { stage: string }) => row.stage === 'reception');
    nextTicket = open.id;
    assert.notEqual(nextTicket, firstTicket);
    assert.deepEqual((await detail(nextTicket)).tickets.map((ticket: { id: number }) => ticket.id), [firstTicket, nextTicket]);
    assert.equal((await api(`/tickets/${firstTicket}/stage`, { stage: 'reception' })).status, 409);
  });

  await t.test('stores phone-originated sends on open, latest closed, or no ticket', async () => {
    const waId = '15550100456';
    await adapter.deliver(message('orphan-outgoing', waId, 'outgoing'));
    assert.equal(await ticketFor(waId), undefined);
    await adapter.deliver(message('first-incoming', waId));
    const id = (await ticketFor(waId))!.id;
    await adapter.deliver(message('open-outgoing', waId, 'outgoing'));
    assert.equal(await store.move(id, 'done'), 'ok');
    await adapter.deliver(message('closed-outgoing', waId, 'outgoing'));
    const ticket = await detail(id);
    assert.equal(ticket.stage, 'done');
    assert.deepEqual(ticket.messages.map((row: { ticket_id: number | null }) => row.ticket_id), [null, id, id, id]);
    assert.equal(ticket.incoming_count, 1);
  });

  await t.test('routes Arabic replies to the ticket channel and preserves the exact text', async () => {
    await second.deliver(message('other-arrival'));
    const other = (await board()).tickets.find((ticket: { channel_id: string }) => ticket.channel_id === second.id);
    const text = 'الدواء متوفر اليوم\nهل تريد التوصيل؟';
    const response = await api(`/tickets/${other.id}/reply`, { text });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.direction, 'outgoing');
    assert.equal(result.text, text);
    assert.equal(adapter.sendCount, 0);
    assert.equal(second.sendCount, 1);
    const ticket = await detail(other.id);
    const sent = ticket.messages.find((row: { id: number }) => row.id === result.id);
    assert.equal(sent.text, text);
    assert.equal(sent.ticket_id, other.id);
    second.current = { state: 'disconnected' };
    const disconnected = await api(`/tickets/${other.id}/reply`, { text });
    assert.equal(disconnected.status, 503);
    assert.match((await disconnected.json()).error, /غير متصل/);
    assert.equal(second.sendCount, 1);
  });

  await t.test('streams message, move, card edit and reply updates to two SSE clients', async () => {
    const sessions = [new AbortController(), new AbortController()];
    try {
      const readers = await Promise.all(sessions.map(async session => {
        const response = await fetch(base + '/api/events', {
          headers: staff, signal: AbortSignal.any([session.signal, AbortSignal.timeout(2000)]),
        });
        assert.equal(response.status, 200);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        return async () => {
          while (!buffer.includes('\n\n')) {
            const chunk = await reader.read();
            assert.equal(chunk.done, false);
            buffer += chunk.value;
          }
          const index = buffer.indexOf('\n\n');
          const event = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          assert.match(event, /event: update/);
        };
      }));
      const checkEvents = () => Promise.all(readers.map(read => read()));
      await checkEvents();
      await adapter.deliver(message('live-message'));
      await checkEvents();
      assert.equal((await api(`/tickets/${nextTicket}/stage`, { stage: 'preparing' })).status, 204);
      await checkEvents();
      assert.equal((await api(`/tickets/${nextTicket}/customer`, {
        name: 'الاسم المعدل', notes: 'ملاحظات', tags: ['مزمن', 'توصيل'],
      })).status, 204);
      await checkEvents();
      assert.equal((await api(`/tickets/${nextTicket}/reply`, { text: 'رد مباشر' })).status, 201);
      await checkEvents();
      const ticket = await detail(firstTicket);
      assert.equal(ticket.display_name, 'الاسم المعدل');
      assert.equal(ticket.whatsapp_name, 'اسم واتساب');
      assert.equal(ticket.notes, 'ملاحظات');
      assert.deepEqual(ticket.tags, ['مزمن', 'توصيل']);
    } finally {
      for (const session of sessions) session.abort();
    }
  });
});

test('backfills legacy rows chronologically and keeps the migration idempotent', async t => {
  await mkdir('data', { recursive: true });
  const path = resolve(await mkdtemp('data/phase1-migration-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const legacy = new PGlite(path);
  try {
    await legacy.exec(await readFile(new URL('../../migrations/001_messages.sql', import.meta.url), 'utf8'));
    await legacy.exec(`
      INSERT INTO messages (channel_id, customer_wa_id, customer_display_name, direction, type,
                            whatsapp_message_id, timestamp)
      VALUES ('legacy', '15550100123', NULL, 'outgoing', 'text', 'after', '2025-01-03Z'),
             ('legacy', '15550100123', NULL, 'outgoing', 'text', 'before', '2025-01-01Z'),
             ('legacy', '15550100123', 'Legacy contact', 'incoming', 'text', 'first', '2025-01-02Z'),
             ('legacy', '15550100123', NULL, 'incoming', 'image', 'second', '2025-01-04Z')
    `);
  } finally {
    await legacy.close();
  }
  const migrated = await openMessageStore(undefined, path);
  let id: number;
  const beforeMove = Date.now();
  try {
    const rows = await migrated.board(false);
    assert.equal(rows.length, 1);
    id = rows[0].id;
    const ticket = await migrated.ticket(id);
    assert.equal(ticket.whatsapp_name, 'Legacy contact');
    assert.equal(ticket.incoming_count, 2);
    assert.deepEqual(ticket.messages.map((row: { ticket_id: number | null }) => row.ticket_id), [null, id, id, id]);
    assert.equal(await migrated.move(id, 'done'), 'ok');
  } finally {
    await migrated.close();
  }

  const fixture = new PGlite(path);
  try {
    const { rows } = await fixture.query<{ closed_at: Date }>('SELECT closed_at FROM tickets WHERE id = $1', [id]);
    assert.ok(rows[0].closed_at.getTime() >= beforeMove);
    assert.ok(rows[0].closed_at.getTime() <= Date.now());
    await fixture.query("UPDATE tickets SET closed_at = now() - interval '2 days' WHERE id = $1", [id]);
  } finally {
    await fixture.close();
  }
  const reopened = await openMessageStore(undefined, path);
  try {
    assert.equal((await reopened.board(false)).length, 0);
    assert.equal((await reopened.board(true)).length, 1);
    assert.equal((await reopened.ticket(id)).incoming_count, 2);
  } finally {
    await reopened.close();
  }
});
