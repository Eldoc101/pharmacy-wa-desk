import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { hashPassword, verifyPassword } from '../src/accounts.js';
import type { ChannelMessage } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import type { MessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

const adminEnv = { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: 'initial test password' };
const token = 'phase2-test-token';
const staffPassword = 'staff test password';
const waId = '15550100600';

function arrival(id: string, customer = waId): ChannelMessage {
  return {
    customerWaId: customer, customerDisplayName: 'عميل', direction: 'incoming', conversation: 'direct',
    type: 'text', text: 'رسالة تجريبية', whatsappMessageId: id, timestamp: new Date(),
  };
}

async function databasePath(t: TestContext) {
  await mkdir('data', { recursive: true });
  const path = resolve(await mkdtemp('data/phase2-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function start(store: MessageStore) {
  const adapter = new FakeAdapter();
  await adapter.connect();
  const shutdown = new AbortController();
  const server = createApp(adapter, store, token, '127.0.0.1', { shutdown: shutdown.signal }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = (username: string, password: string) => fetch(base + '/login', {
    method: 'POST', body: new URLSearchParams({ username, password }), redirect: 'manual',
  });
  const cookie = async (username: string, password: string) => {
    const response = await login(username, password);
    assert.equal(response.status, 303);
    return response.headers.get('set-cookie')!.split(';')[0];
  };
  const api = (cookie: string, path: string, body?: object) => fetch(base + '/api' + path, {
    headers: { Cookie: cookie, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  return {
    adapter, base, api, login, cookie,
    async close() {
      shutdown.abort();
      await new Promise<void>(done => server.close(() => done()));
      await adapter.close();
    },
  };
}

async function expectStatus(response: Response, status: number) {
  assert.equal(response.status, status, response.status === status ? undefined : await response.text());
  return response;
}

test('bootstraps the first admin from env and keeps existing credentials', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  t.after(() => store.close());
  await assert.rejects(store.accounts.bootstrap({}), /first admin credentials/);
  assert.equal(await store.accounts.bootstrap(adminEnv), true);
  assert.equal(await store.accounts.bootstrap({}), false);
  assert.equal(await store.accounts.bootstrap({ ADMIN_USERNAME: 'replacement', ADMIN_PASSWORD: 'different' }), false);
  const [admin] = await store.accounts.users(false);
  assert.equal(admin.role, 'admin');
  assert.equal(admin.username, adminEnv.ADMIN_USERNAME);
  assert.ok(await store.accounts.login(admin.username, adminEnv.ADMIN_PASSWORD, ''));
  assert.equal(await store.accounts.login(admin.username, 'different', ''), undefined);
});

test('scrypt verifies the right password and salts each hash', async () => {
  const hash = await hashPassword(staffPassword);
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(hash, await hashPassword(staffPassword));
  assert.equal(await verifyPassword(staffPassword, hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
});

test('an authenticated cookie remains valid after a store and server reopen', async t => {
  const path = await databasePath(t);
  const store = await openMessageStore(undefined, path);
  let cookie: string;
  try {
    await store.accounts.bootstrap(adminEnv);
    const app = await start(store);
    try {
      const response = await app.login(adminEnv.ADMIN_USERNAME, adminEnv.ADMIN_PASSWORD);
      assert.equal(response.status, 303);
      const header = response.headers.get('set-cookie')!;
      assert.match(header, /Max-Age=43200/i);
      cookie = header.split(';')[0];
    } finally {
      await app.close();
    }
  } finally {
    await store.close();
  }
  const reopened = await openMessageStore(undefined, path);
  try {
    const app = await start(reopened);
    try {
      assert.equal((await app.api(cookie, '/board')).status, 200);
      assert.equal((await fetch(app.base + '/logout', { method: 'POST', headers: { Cookie: cookie }, redirect: 'manual' })).status, 303);
      assert.equal((await app.api(cookie, '/board')).status, 401);
    } finally {
      await app.close();
    }
  } finally {
    await reopened.close();
  }
});

test('Phase 2 team board with a fake adapter', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  await store.accounts.bootstrap(adminEnv);
  const app = await start(store);
  t.after(async () => {
    await app.close();
    await store.close();
  });
  const admin = await app.cookie(adminEnv.ADMIN_USERNAME, adminEnv.ADMIN_PASSWORD);
  const add = async (username: string, name: string) => {
    const response = await expectStatus(await app.api(admin, '/admin/users', { username, name, password: staffPassword }), 201);
    return response.json();
  };
  const ahmed = await add('ahmed', 'أحمد');
  const sara = await add('sara', 'سارة');
  const disabled = await add('inactive', 'موظف معطل');
  const ahmedCookie = await app.cookie('ahmed', staffPassword);
  const saraCookie = await app.cookie('sara', staffPassword);
  const detail = async (id: number) => (await expectStatus(await app.api(ahmedCookie, '/tickets/' + id), 200)).json();

  await t.test('disabling a staff account ends its sessions and prevents login', async () => {
    const old = await app.cookie('inactive', staffPassword);
    const otherSession = await app.cookie('inactive', staffPassword);
    const control = new AbortController();
    try {
      const stream = await fetch(app.base + '/api/events', { headers: { Cookie: old }, signal: control.signal });
      const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
      assert.match((await reader.read()).value!, /event: update/);
      await expectStatus(await app.api(admin, `/admin/users/${disabled.id}/active`, { active: false }), 204);
      assert.match((await reader.read()).value!, /event: expired/);
      assert.equal((await reader.read()).done, true);
    } finally {
      control.abort();
    }
    assert.equal((await app.api(old, '/board')).status, 401);
    assert.equal((await app.api(otherSession, '/board')).status, 401);
    assert.equal((await app.login('inactive', staffPassword)).status, 401);
    await expectStatus(await app.api(admin, `/admin/users/${disabled.id}/active`, { active: true }), 204);
    assert.equal((await app.api(old, '/board')).status, 401);
    assert.equal((await app.login('inactive', staffPassword)).status, 303);
    await expectStatus(await app.api(admin, `/admin/users/${disabled.id}/active`, { active: false }), 204);
  });

  await t.test('staff cannot open the Arabic admin page or user APIs', async () => {
    assert.equal((await fetch(app.base + '/admin', { headers: { Cookie: ahmedCookie } })).status, 403);
    const page = await fetch(app.base + '/admin', { headers: { Cookie: admin } });
    assert.match(await page.text(), /إدارة الفريق/);
    assert.equal((await app.api(ahmedCookie, '/admin/users')).status, 403);
    assert.equal((await app.api(ahmedCookie, '/admin/users', {})).status, 403);
    assert.equal((await app.api(ahmedCookie, `/admin/users/${sara.id}/active`, { active: false })).status, 403);
  });

  await app.adapter.deliver(arrival('first'));
  await app.adapter.deliver(arrival('second', '15550100601'));
  const tickets = await store.board(true);
  const id = tickets.find(row => row.customer_wa_id === waId)!.id;
  const unowned = tickets.find(row => row.customer_wa_id !== waId)!.id;
  let firstRevision: number;

  await t.test('the first reply assigns the sender and mine and unowned filter by account', async () => {
    assert.equal((await detail(id)).owner_id, null);
    const sent = await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/reply`, { text: 'رد أحمد', revision: 0 }), 201);
    firstRevision = (await sent.json()).revision;
    assert.equal((await detail(id)).owner_id, ahmed.id);
    const rows = async (cookie: string, scope: string) => (await (await app.api(cookie, '/board?owner=' + scope)).json()).tickets;
    assert.equal((await rows(ahmedCookie, 'mine'))[0].owner_name, 'أحمد');
    assert.deepEqual(await rows(saraCookie, 'mine'), []);
    assert.deepEqual((await rows(ahmedCookie, 'unowned')).map((ticket: { id: number }) => ticket.id), [unowned]);
    assert.equal((await rows(saraCookie, 'all')).length, 2);
  });

  await t.test('audits reply, owner, stage, card edit and internal note with the acting user', async () => {
    await expectStatus(await app.api(saraCookie, `/tickets/${id}/stage`, { stage: 'preparing' }), 204);
    await expectStatus(await app.api(saraCookie, `/tickets/${id}/customer`, { name: 'اسم', notes: 'خاص', tags: [] }), 204);
    await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/owner`, { owner: sara.id }), 204);
    await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/owner`, { owner: disabled.id }), 400);
    const sends = app.adapter.sendCount;
    await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/notes`, { text: 'ملاحظة للفريق' }), 201);
    assert.equal(app.adapter.sendCount, sends);
    const ticket = await detail(id);
    assert.equal(ticket.owner_id, sara.id);
    assert.equal(ticket.messages.find((message: { direction: string }) => message.direction === 'outgoing').actor_id, ahmed.id);
    assert.ok(ticket.messages.every((message: { text: string }) => message.text !== 'ملاحظة للفريق'));
    assert.deepEqual(ticket.actions.map((action: { kind: string; actor_id: number }) => [action.kind, action.actor_id]), [
      ['reply', ahmed.id], ['owner', ahmed.id], ['stage', sara.id], ['customer', sara.id], ['owner', ahmed.id], ['note', ahmed.id],
    ]);
    assert.equal(ticket.actions.at(-1).detail, 'ملاحظة للفريق');
  });

  await t.test('mentions notify only the mentioned active user, deduplicate and mark read', async () => {
    await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/notes`, {
      text: 'يا @SARA، راجعي التذكرة @sara. @inactive @unknown email@admin.example',
    }), 201);
    const notifications = async (cookie: string) => (await (await app.api(cookie, '/notifications')).json());
    assert.deepEqual(await notifications(admin), []);
    assert.deepEqual(await notifications(ahmedCookie), []);
    const [mention, duplicate] = await notifications(saraCookie);
    assert.equal(duplicate, undefined);
    assert.equal(mention.ticket_id, id);
    assert.equal(mention.read_at, null);
    assert.equal((await (await app.api(saraCookie, '/board')).json()).counts.mentions, 1);
    await expectStatus(await app.api(ahmedCookie, `/notifications/${mention.id}/read`, {}), 404);
    const read = await expectStatus(await app.api(saraCookie, `/notifications/${mention.id}/read`, {}), 200);
    assert.equal((await read.json()).ticket_id, id);
    assert.ok((await notifications(saraCookie))[0].read_at);
    assert.equal((await (await app.api(saraCookie, '/board')).json()).counts.mentions, 0);
    await expectStatus(await app.api(admin, `/admin/users/${disabled.id}/active`, { active: true }), 204);
    assert.deepEqual(await notifications(await app.cookie('inactive', staffPassword)), []);
  });

  await t.test('only admin can manage saved replies and staff can read them', async () => {
    const data = { title: 'التوصيل', text: 'هل تريد التوصيل؟' };
    assert.equal((await app.api(ahmedCookie, '/admin/snippets')).status, 403);
    assert.equal((await app.api(ahmedCookie, '/admin/snippets', data)).status, 403);
    const created = await expectStatus(await app.api(admin, '/admin/snippets', data), 201);
    const snippet = await created.json();
    assert.deepEqual(await (await app.api(ahmedCookie, '/snippets')).json(), [snippet]);
    assert.equal((await app.api(ahmedCookie, '/admin/snippets/' + snippet.id, data)).status, 403);
    assert.equal((await app.api(ahmedCookie, '/admin/snippets/' + snippet.id + '/delete', {})).status, 403);
    const edit = await expectStatus(await app.api(admin, '/admin/snippets/' + snippet.id, { ...data, title: 'طلب توصيل' }), 200);
    assert.equal((await edit.json()).title, 'طلب توصيل');
    await expectStatus(await app.api(admin, '/admin/snippets/' + snippet.id + '/delete', {}), 204);
    assert.deepEqual(await (await app.api(saraCookie, '/snippets')).json(), []);
  });

  await t.test('typing presence reaches a colleague over SSE and expires after idle', async () => {
    const control = new AbortController();
    try {
      const response = await fetch(app.base + '/api/events', {
        headers: { Cookie: saraCookie }, signal: AbortSignal.any([control.signal, AbortSignal.timeout(12_000)]),
      });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      assert.match((await reader.read()).value!, /event: update/);
      await expectStatus(await app.api(ahmedCookie, `/tickets/${id}/typing`, { typing: true }), 204);
      const event = (await reader.read()).value!;
      assert.match(event, /event: presence/);
      assert.deepEqual(JSON.parse(event.split('data: ')[1]), { ticket_id: id, users: [{ id: ahmed.id, name: 'أحمد' }] });
      assert.deepEqual((await detail(id)).typing, [{ id: ahmed.id, name: 'أحمد' }]);
      const expired = (await reader.read()).value!;
      assert.deepEqual(JSON.parse(expired.split('data: ')[1]), { ticket_id: id, users: [] });
    } finally {
      control.abort();
    }
  });

  await t.test('concurrent replies yield a conflict and confirmation uses the new outgoing revision', async () => {
    const count = app.adapter.sendCount;
    const path = `/tickets/${id}/reply`;
    const responses = await Promise.all([
      app.api(ahmedCookie, path, { text: 'رد متزامن أ', revision: firstRevision }),
      app.api(saraCookie, path, { text: 'رد متزامن ب', revision: firstRevision }),
    ]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    const [sent, conflict] = await Promise.all([responses.find(response => response.status === 201)!.json(),
      responses.find(response => response.status === 409)!.json()]);
    assert.equal(app.adapter.sendCount, count + 1);
    assert.equal(conflict.outgoing.text, sent.text);
    assert.equal(conflict.outgoing.revision, sent.revision);
    await expectStatus(await app.api(saraCookie, path, { text: 'رد بعد التأكيد', revision: conflict.outgoing.revision }), 201);
    assert.equal(app.adapter.sendCount, count + 2);
    assert.equal((await detail(id)).owner_id, sara.id);
  });

  await t.test('bearer sends are audited as system and participate in stale checking', async () => {
    const before = (await detail(id)).outgoing_revision;
    const response = await fetch(app.base + '/send', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: waId, text: 'رد الأداة' }),
    });
    await expectStatus(response, 201);
    const ticket = await detail(id);
    assert.equal(ticket.actions.at(-1).actor_id, null);
    assert.equal(ticket.actions.at(-1).system_actor, true);
    assert.equal(ticket.messages.at(-1).system_actor, true);
    assert.equal((await app.api(ahmedCookie, `/tickets/${id}/reply`, { text: 'رد', revision: before })).status, 409);
  });

  await t.test('only fresh incoming deliveries signal a chime and the WAV is served locally', async () => {
    const asset = await fetch(app.base + '/assets/chime.wav', { headers: { Cookie: ahmedCookie } });
    assert.equal(asset.status, 200);
    const wav = Buffer.from(await asset.arrayBuffer());
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.ok(wav.length < 16_384);
    const control = new AbortController();
    try {
      const response = await fetch(app.base + '/api/events', {
        headers: { Cookie: ahmedCookie }, signal: AbortSignal.any([control.signal, AbortSignal.timeout(2500)]),
      });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      assert.match((await reader.read()).value!, /event: update/);
      const incoming = arrival('chime');
      await app.adapter.deliver(incoming);
      assert.match((await reader.read()).value!, /data: {"incoming":true}/);
      await app.adapter.deliver(incoming);
      await app.adapter.deliver({ ...arrival('phone-reply'), direction: 'outgoing' });
      assert.equal((await reader.read()).value, 'event: update\ndata: {}\n\n');
    } finally {
      control.abort();
    }
  });

  await t.test('staff password change and admin reset both revoke old sessions', async () => {
    await expectStatus(await app.api(saraCookie, '/password', { current: staffPassword, password: 'self change' }), 204);
    assert.equal((await app.api(saraCookie, '/board')).status, 401);
    assert.equal((await app.login('sara', staffPassword)).status, 401);
    const changed = await app.cookie('sara', 'self change');
    await expectStatus(await app.api(admin, `/admin/users/${sara.id}/password`, { password: 'admin reset' }), 204);
    assert.equal((await app.api(changed, '/board')).status, 401);
    assert.equal((await app.login('sara', 'self change')).status, 401);
    assert.equal((await app.login('sara', 'admin reset')).status, 303);
  });
});

test('migrating a Phase 1 database preserves its ticket, customer and messages', async t => {
  const path = await databasePath(t);
  const legacy = new PGlite(path);
  try {
    for (const name of ['001_messages.sql', '002_tickets.sql']) {
      await legacy.exec(await readFile(new URL('../../migrations/' + name, import.meta.url), 'utf8'));
    }
    await legacy.exec(`
      INSERT INTO messages (channel_id, customer_wa_id, direction, type, text, whatsapp_message_id, timestamp)
      VALUES ('legacy', '15550100600', 'incoming', 'text', 'عميل', 'p1-in', '2026-01-01Z'),
             ('legacy', '15550100600', 'outgoing', 'text', 'قديم', 'p1-out', '2026-01-02Z');
      UPDATE customers SET display_name = 'اسم محفوظ', notes = 'ملاحظة قديمة', tags = ARRAY['قديم'];
      SELECT move_ticket(1, 'preparing');
      UPDATE tickets SET read_count = 1 WHERE id = 1;
    `);
  } finally {
    await legacy.close();
  }
  const store = await openMessageStore(undefined, path);
  try {
    const ticket = await store.ticket(1);
    assert.equal(ticket.stage, 'preparing');
    assert.equal(ticket.incoming_count, 1);
    assert.equal(ticket.read_count, 1);
    assert.equal(ticket.display_name, 'اسم محفوظ');
    assert.equal(ticket.notes, 'ملاحظة قديمة');
    assert.deepEqual(ticket.tags, ['قديم']);
    assert.equal(ticket.owner_id, null);
    assert.equal(ticket.outgoing_revision, 0);
    assert.equal(ticket.actions, null);
    assert.deepEqual(ticket.messages.map((message: { text: string; actor_id: number | null; system_actor: boolean }) =>
      [message.text, message.actor_id, message.system_actor]), [['عميل', null, false], ['قديم', null, false]]);
  } finally {
    await store.close();
  }
});
