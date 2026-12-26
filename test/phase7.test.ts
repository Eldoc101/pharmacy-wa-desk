import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { ChannelMessage } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { contactCsv, parseContactCsv } from '../src/product.js';
import { totpCode } from '../src/totp.js';
import { FakeAdapter } from './fake-adapter.js';

const password = 'phase seven test password';
const now = Date.now();
const days = (count: number) => count * 24 * 60 * 60 * 1000;

function message(phone: string, text: string, age = 0, direction: ChannelMessage['direction'] = 'incoming') {
  return {
    customerWaId: phone, customerDisplayName: 'اسم واتساب', conversation: 'direct' as const,
    direction, type: 'text', text, timestamp: new Date(now - age), whatsappMessageId: randomUUID(),
  };
}

test('Phase 7 product endpoints', async t => {
  const store = await openMessageStore(process.env.PHASE7_TEST_DATABASE_URL, 'memory://');
  const channel = new FakeAdapter();
  const otherChannel = new FakeAdapter();
  Object.defineProperty(otherChannel, 'id', { value: 'fake-second-number' });
  const shutdown = new AbortController();
  const delivered: { endpoint: string; payload: string }[] = [];
  const server = createApp([channel, otherChannel], store, 'local-test-token', '127.0.0.1', {
    shutdown: shutdown.signal,
    push: {
      publicKey: 'test-only',
      async send(sub, payload) { delivered.push({ endpoint: sub.endpoint, payload }); },
    },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    shutdown.abort();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await store.close();
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  await store.accounts.bootstrap({ ADMIN_USERNAME: 'admin', ADMIN_PASSWORD: password });
  const alice = (await store.accounts.addStaff('alice', 'سارة', password))!;
  const bob = (await store.accounts.addStaff('bob', 'علي', password))!;

  const authenticate = (fields: Record<string, string>) => fetch(base + '/login', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
  });
  const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';', 1)[0];
  async function login(username: string) {
    const response = await authenticate({ username, password });
    assert.equal(response.status, 303);
    return cookie(response);
  }
  async function challenge(username: string) {
    const response = await authenticate({ username, password, next: '/?ticket=7' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
    const page = await response.text();
    assert.match(page, /name="code"/);
    const token = page.match(/name="challenge" value="([a-f0-9]{64})"/)?.[1];
    assert.ok(token);
    return token;
  }
  async function api(session: string, path: string, body?: object, status = body ? 204 : 200) {
    const response = await fetch(base + '/api' + path, {
      headers: { Cookie: session, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    assert.equal(response.status, status, response.status === status ? undefined : await response.text());
    if (response.status !== 204) return path.endsWith('/export') ? response.text() : response.json();
  }
  const admin = await login('admin');
  const a = await login('alice');
  const b = await login('bob');
  const adminProfile = await api(admin, '/profile');
  const primary = '201000005678';
  const later = '201000005679';
  const old = '201100005670';
  const newMessage = message(primary, 'عبوة بانادول');
  const secondMessage = message(later, 'وصفة خاصة', 1000);
  let firstTicket = 0;
  let secondTicket = 0;
  let firstContact = 0;
  let secondContact = 0;

  await t.test('live folder counts, latest customer direction, order, channels and inbox search', async () => {
    await channel.deliver(newMessage);
    await otherChannel.deliver(secondMessage);
    const inbox = await api(a, '/inbox');
    [firstTicket, secondTicket] = inbox.tickets.map((ticket: { id: number }) => ticket.id);
    [firstContact, secondContact] = inbox.tickets.map((ticket: { contact_id: number }) => ticket.contact_id);
    assert.equal(inbox.counts.reception, 2);
    assert.equal(inbox.counts.unreplied, 2);
    assert.equal(inbox.counts.unowned, 2);
    assert.deepEqual(inbox.channel_counts.map((row: { count: number }) => row.count), [1, 1]);
    await api(a, '/tickets/' + firstTicket + '/owner', { owner: alice.id });
    await api(a, '/tickets/' + firstTicket + '/move', { stage: 'preparing' });
    await channel.deliver({ ...message(primary, 'اترد عليها', 0, 'outgoing'), timestamp: new Date(now + 1) });
    const unread = await api(a, '/inbox?folder=unreplied');
    assert.deepEqual(unread.tickets.map((row: { id: number }) => row.id), [secondTicket]);
    assert.equal(unread.counts.unreplied, 1);
    assert.equal(unread.counts.mine, 1);
    assert.equal(unread.counts.preparing, 1);
    assert.equal((await api(b, '/inbox?folder=mine')).tickets.length, 0);
    assert.equal((await api(a, '/inbox?folder=channel:' + otherChannel.id)).tickets[0].id, secondTicket);
    assert.equal((await api(a, '/inbox?sort=oldest')).tickets[0].id, secondTicket);
    for (const query of ['بانادول', '+20 1000005678']) {
      const result = await api(a, '/inbox?q=' + encodeURIComponent(query));
      assert.deepEqual(result.tickets.map((row: { id: number }) => row.id), [firstTicket]);
    }
    assert.equal((await api(a, '/inbox?q=whatsapp')).tickets.length, 0);
    assert.equal((await api(a, '/inbox?q=' + encodeURIComponent('اسم واتساب'))).tickets.length, 2);
  });

  await t.test('default views and notification preferences belong to each user', async () => {
    assert.equal((await api(a, '/profile')).default_view, null);
    await api(a, '/profile', { default_view: 'inbox', notification_settings: { sound: true } });
    await api(b, '/profile', { default_view: 'board' });
    assert.equal((await api(a, '/profile')).default_view, 'inbox');
    assert.equal((await api(b, '/profile')).default_view, 'board');
    assert.equal((await api(a, '/profile')).notification_settings.sound, true);
    assert.equal((await api(b, '/profile')).notification_settings.sound, false);
  });

  await t.test('segments, managed tags and manual add without outbound activity', async () => {
    await channel.deliver(message(old, 'عميل قديم', days(31)));
    const before = (await store.latest(channel.id, 100)).length;
    const manual = await api(a, '/contacts', { name: 'منى، علي', mobile: '٠١٠ ٠٠٠٠٨٨٨٨' }, 201);
    assert.equal((await api(a, '/contacts/' + manual.id)).mobile, '201000008888');
    await api(admin, '/admin/tags', { name: 'توصيل، عاجل', colour: '#8126a0' }, 200);
    await api(a, '/contacts/' + manual.id, { name: 'منى، علي', notes: 'السطر الأول\n"دواء"', tags: ['توصيل، عاجل'] });
    assert.equal((await store.latest(channel.id, 100)).length, before);
    assert.equal(channel.sendCount, 0);
    assert.equal(otherChannel.sendCount, 0);
    const newContacts = await api(a, '/contacts?segment=new');
    assert.ok(newContacts.contacts.some((card: { id: number }) => card.id === manual.id));
    const inactive = await api(a, '/contacts?segment=inactive');
    assert.deepEqual(inactive.contacts.map((card: { mobile: string }) => card.mobile), [old]);
    const open = await api(a, '/contacts?segment=open');
    assert.equal(open.contacts.length, 3);
    assert.equal(open.counts.open, 3);
    const tagged = await api(a, '/contacts?segment=tagged&tag=' + encodeURIComponent('توصيل، عاجل'));
    assert.deepEqual(tagged.contacts.map((card: { id: number }) => card.id), [manual.id]);
    await api(a, '/contacts/' + manual.id, { name: 'منى', notes: '', tags: ['غير موجود'] }, 400);
  });

  await t.test('admin CSV round-trips Arabic, quotes, multiline notes and tags', async () => {
    const exportText = await api(admin, '/admin/contacts/export');
    const items = parseContactCsv(exportText);
    assert.ok(items);
    assert.deepEqual(items.find(item => item.mobile === '201000008888'), {
      name: 'منى، علي', mobile: '201000008888', notes: 'السطر الأول\n"دواء"', tags: ['توصيل، عاجل'], blocked: false,
    });
    const csv = contactCsv(items.filter(item => item.mobile === '201000008888'));
    await api(a, '/admin/contacts/import', { csv }, 403);
    assert.deepEqual(await api(admin, '/admin/contacts/import', { csv }, 201), { imported: 1 });
    const imported = await api(a, '/contacts?q=' + encodeURIComponent('منى، علي'));
    assert.equal(imported.contacts.length, 2);
    assert.ok(imported.contacts.every((card: { notes: string }) => card.notes === 'السطر الأول\n"دواء"'));
    assert.equal(channel.sendCount, 0);
  });

  let taskId = 0;
  let shortageId = 0;
  await t.test('suggests same or similar phones and merges linked records with an actor', async () => {
    await api(a, '/contacts/' + firstContact, { name: 'نفس الاسم', notes: 'ملاحظات أولى', tags: [] });
    await api(a, '/contacts/' + secondContact, { name: 'نفس الاسم', notes: 'ملاحظات ثانية', tags: [] });
    const suggestions = await api(admin, '/admin/contacts/duplicates');
    assert.ok(suggestions.some((row: { id: number; other_id: number }) =>
      [row.id, row.other_id].includes(firstContact) && [row.id, row.other_id].includes(secondContact)));
    assert.ok(suggestions.some((row: { mobile: string; other_mobile: string }) =>
      row.mobile === '201000008888' && row.other_mobile === row.mobile));
    const task = await api(a, '/tickets/' + secondTicket + '/tasks', {
      title: 'متابعة', due: '2020-01-01T10:00',
    }, 201);
    taskId = task.id;
    const details = await api(a, '/tickets/' + secondTicket);
    const card = await api(a, '/tickets/' + secondTicket + '/shortages', {
      message_id: details.messages[0].id, text: 'دواء غير متوفر',
    }, 201);
    shortageId = card.id;
    const manual = await api(a, '/shortages', { customer_name: 'نفس الاسم', mobile: later, items: [{ text: 'كارت يدوي' }] }, 201);
    await api(a, '/admin/contacts/merge', { keep: firstContact, remove: secondContact }, 403);
    await api(admin, '/admin/contacts/merge', { keep: firstContact, remove: secondContact });
    await api(a, '/contacts/' + secondContact, undefined, 404);
    const kept = await api(a, '/contacts/' + firstContact);
    assert.ok(kept.tickets.some((entry: { id: number }) => entry.id === secondTicket));
    assert.ok(kept.tasks.some((entry: { id: number }) => entry.id === taskId));
    assert.deepEqual(new Set(kept.shortages.map((entry: { id: number }) => entry.id)), new Set([shortageId, manual.id]));
    assert.match(kept.notes, /ملاحظات أولى\n\nملاحظات ثانية/);
    assert.deepEqual(kept.other_mobiles, [later]);
    assert.equal(kept.history.find((entry: { kind: string }) => entry.kind === 'merge').actor_name, 'admin');
    const conversation = await api(a, '/tickets/' + firstTicket);
    assert.ok(conversation.messages.some((entry: { text: string }) => entry.text === secondMessage.text));
    assert.equal(channel.sendCount + otherChannel.sendCount, 0);
  });

  await t.test('blocks across merged addresses, stores inbound and skips tickets and push', async () => {
    const sub = { endpoint: 'https://fcm.googleapis.com/p7/chat', keys: { p256dh: 'B' + 'a'.repeat(86), auth: 'b'.repeat(22) } };
    await api(a, '/push/subscribe', sub);
    await api(admin, '/admin/contacts/' + firstContact + '/block', { blocked: true });
    const before = (await api(a, '/tickets/' + firstTicket)).incoming_count;
    const baseline = delivered.length;
    const blocked = message(later, 'رسالة من عميل محظور');
    await otherChannel.deliver(blocked);
    await delay(40);
    assert.equal(delivered.length, baseline);
    assert.ok((await store.latest(otherChannel.id, 20)).some(entry => entry.whatsapp_message_id === blocked.whatsappMessageId));
    const ticket = await api(a, '/tickets/' + firstTicket);
    assert.equal(ticket.incoming_count, before);
    assert.equal(ticket.messages.find((entry: { text: string }) => entry.text === blocked.text).ticket_id, null);
    const board = await api(a, '/board');
    const inbox = await api(a, '/inbox');
    assert.ok([...board.tickets, ...inbox.tickets].every((entry: { id: number }) => ![firstTicket, secondTicket].includes(entry.id)));
    await api(a, '/tickets/' + firstTicket + '/reply', { text: 'غير مسموح' }, 409);
    await api(admin, '/admin/contacts/' + firstContact + '/block', { blocked: false });
    assert.equal((await api(a, '/inbox?folder=mine')).tickets[0].id, firstTicket);
  });

  await t.test('closing requires a category and records it and the note in history', async () => {
    await api(a, '/tickets/' + secondTicket + '/move', { stage: 'done' }, 400);
    await api(a, '/tickets/' + secondTicket + '/move', { stage: 'done', category: 999 }, 400);
    const category = (await api(a, '/closing-categories')).find((row: { name: string }) => row.name === 'استفسار');
    await api(a, '/tickets/' + secondTicket + '/move', { stage: 'done', category: category.id, note: 'تم التوضيح' });
    const closed = await api(a, '/tickets/' + secondTicket);
    const entry = closed.actions.find((item: { closing_category_id: number }) => item.closing_category_id === category.id);
    assert.equal(entry.closing_category, 'استفسار');
    assert.equal(entry.closing_note, 'تم التوضيح');
    assert.equal(entry.actor_id, alice.id);
  });

  await t.test('automatic closure defaults off, uses the system actor and sends nothing', async () => {
    assert.equal((await api(admin, '/admin/desk-settings')).auto_close_days, null);
    assert.deepEqual(await store.product.autoClose(), []);
    const inbox = await api(a, '/inbox');
    const stale = inbox.tickets.find((row: { mobile: string }) => row.mobile === old);
    await api(admin, '/admin/desk-settings/auto-close', { days: 7 });
    assert.deepEqual(await store.product.autoClose(), [stale.id]);
    assert.deepEqual(await store.product.autoClose(), []);
    const ticket = await api(a, '/tickets/' + stale.id);
    const closure = ticket.actions.find((entry: { stage: string; closing_category: string }) => entry.closing_category === 'قفل تلقائي');
    assert.equal(ticket.stage, 'done');
    assert.equal(closure.system_actor, true);
    assert.equal(closure.actor_id, null);
    assert.equal(channel.sendCount + otherChannel.sendCount, 0);
    await api(admin, '/admin/desk-settings/auto-close', { days: null });
  });

  await t.test('dashboard totals, a 14-day Cairo series, team load, work, handover and chart filter', async () => {
    const entry = await api(b, '/handovers', { note: 'آخر تسليم' }, 201);
    const data = await api(a, '/dashboard');
    assert.equal(data.counts.preparing, 1);
    assert.equal(data.counts.done, 2);
    assert.equal(data.counts.owned, 1);
    assert.equal(data.counts.unowned, 2);
    assert.equal(data.team.find((row: { id: number }) => row.id === alice.id).open, 1);
    assert.equal(data.overdue, 1);
    assert.equal(data.shortages, 2);
    assert.equal(data.handover.id, entry.id);
    assert.equal(data.series.length, 14);
    assert.equal(data.series[13].opened, 2);
    assert.equal(data.series[13].closed, 2);
    const chart = await api(a, '/inbox?metric=closed&date=' + data.series[13].date);
    assert.equal(chart.tickets.length, 2);
    const palette = await api(a, '/search?q=' + encodeURIComponent('متابعة'));
    assert.ok(palette.some((row: { kind: string; id: number }) => row.kind === 'task' && row.id === taskId));
  });

  await t.test('manual presence and different push preferences filter recipient fan-out', async () => {
    assert.equal((await api(a, '/profile')).online, true);
    await api(a, '/activity', { away: true });
    assert.equal((await api(a, '/profile')).online, false);
    await api(a, '/activity', {});
    assert.equal((await api(a, '/profile')).online, false);
    await api(a, '/activity', { away: false });
    assert.equal((await api(a, '/profile')).online, true);
    const sub = { endpoint: 'https://fcm.googleapis.com/p7/bob', keys: { p256dh: 'B' + 'b'.repeat(86), auth: 'b'.repeat(22) } };
    await api(b, '/push/subscribe', sub);
    await api(a, '/profile', { notification_settings: { mine: false, unowned: false, mention: false, task: false, handover: false } });
    await api(b, '/profile', { notification_settings: { unowned: true } });
    const before = delivered.length;
    await channel.deliver(message(primary, 'تذكرة معيّنة'));
    await channel.deliver(message('201000000099', 'تذكرة من غير صاحب'));
    await api(b, '/tickets/' + firstTicket + '/notes', { text: '@alice @bob خاص' }, 201);
    await api(b, '/handovers', { note: 'بيانات داخلية' }, 201);
    for (let i = 0; i < 40 && delivered.length < before + 2; i++) await delay(20);
    const current = delivered.slice(before);
    assert.deepEqual(current.map(event => event.endpoint), [sub.endpoint, sub.endpoint]);
    assert.ok(current.every(event => !/خاص|2010000|بيانات داخلية/.test(event.payload)));
    const reminders = await store.tasks.claimReminders();
    assert.equal(reminders.find(item => item.user_id === alice.id) !== undefined, true);
    assert.deepEqual(await store.push.recipients('task', reminders[0].id), []);
  });

  await t.test('TOTP setup, required admin policy, recovery, replay and rate limiting', async () => {
    assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000, 8), '94287082');
    await api(admin, '/admin/desk-settings/require-totp', { required: true }, 409);
    await api(admin, '/totp/setup', { password: 'wrong' }, 403);
    const setup = await api(admin, '/totp/setup', { password }, 200);
    assert.match(setup.qr, /^data:image\/png;base64,/);
    const untilNextStep = 30_000 - Date.now() % 30_000;
    if (untilNextStep < 1500) await delay(untilNextStep + 20);
    const currentTime = Date.now();
    const priorCode = totpCode(setup.secret, currentTime - 30_000);
    const activated = await api(admin, '/totp/activate', { code: priorCode }, 200);
    assert.equal(activated.recovery_codes.length, 8);
    assert.equal(new Set(activated.recovery_codes).size, 8);
    await api(admin, '/admin/desk-settings/require-totp', { required: true });
    assert.equal((await api(admin, '/profile')).totp_required, true);
    assert.equal((await api(admin, '/profile')).id, adminProfile.id);
    await api(admin, '/totp/disable', { password, code: activated.recovery_codes[7] }, 409);
    const token = await challenge('admin');
    const invalid = await authenticate({ challenge: token, code: priorCode });
    assert.equal(invalid.status, 401);
    assert.equal(invalid.headers.get('set-cookie'), null);
    const valid = await authenticate({ challenge: token, code: totpCode(setup.secret), next: '/?ticket=7' });
    assert.equal(valid.status, 303);
    assert.equal(valid.headers.get('location'), '/?ticket=7');
    const recovery = activated.recovery_codes[0];
    const pair = await Promise.all([
      authenticate({ challenge: await challenge('admin'), code: recovery }),
      authenticate({ challenge: await challenge('admin'), code: recovery }),
    ]);
    assert.deepEqual(pair.map(response => response.status).sort(), [303, 401]);
    const limitedToken = await challenge('admin');
    for (let i = 0; i < 4; i++) assert.equal((await authenticate({ challenge: limitedToken, code: 'abcdef' })).status, 401);
    const limited = await authenticate({ challenge: limitedToken, code: activated.recovery_codes[1] });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('Retry-After')) > 0);
    assert.equal(limited.headers.get('set-cookie'), null);
    await login('alice');
  });
});

test('Phase 7 upgrades the main schema, preserves history and tags, and computes automatic Away', async t => {
  const dataDir = './.npm-cache/phase7-migration-' + randomUUID();
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const legacy = new PGlite(dataDir);
  try {
    for (const name of ['001_messages', '002_tickets', '003_team', '004_tasks', '005_shortages', '006_push']) {
      await legacy.exec(await readFile(new URL('../../migrations/' + name + '.sql', import.meta.url), 'utf8'));
    }
    await legacy.exec(`
      INSERT INTO staff_users(username, display_name, password_hash, role) VALUES ('legacy', 'موظف', 'unused', 'staff');
      INSERT INTO messages (channel_id, customer_wa_id, direction, type, text, whatsapp_message_id, timestamp)
      VALUES ('legacy-channel', '201000005678', 'incoming', 'text', 'طلب قديم', 'legacy-message', now());
      UPDATE customers SET display_name = 'اسم قديم', notes = 'ملاحظات قديمة', tags = ARRAY['مزمن', 'توصيل، خاص'];
      INSERT INTO tasks (title, created_by, ticket_id) VALUES ('مهمة قديمة', 1, 1);
      INSERT INTO shortage_cards (created_by, ticket_id) VALUES (1, 1);
      INSERT INTO shortage_items (card_id, text) VALUES (1, 'صنف قديم');
      INSERT INTO ticket_actions (kind, ticket_id, actor_id, detail) VALUES ('note', 1, 1, 'ملحوظة داخلية');
    `);
  } finally {
    await legacy.close();
  }
  let store = await openMessageStore(undefined, dataDir);
  try {
    const contacts = await store.product.contacts('', null, 'all');
    assert.equal(contacts.contacts[0].name, 'اسم قديم');
    assert.equal(contacts.contacts[0].notes, 'ملاحظات قديمة');
    assert.deepEqual(contacts.contacts[0].tags, ['مزمن', 'توصيل، خاص']);
    const [first, second] = (await store.product.tags()).map(tag => tag.name);
    assert.deepEqual(new Set([first, second]), new Set(['مزمن', 'توصيل، خاص']));
    assert.equal((await store.latest('legacy-channel', 10))[0].text, 'طلب قديم');
    const profile = await store.product.contact(contacts.contacts[0].id);
    assert.equal(profile.tickets[0].id, 1);
    assert.equal(profile.tasks[0].title, 'مهمة قديمة');
    assert.equal(profile.shortages[0].items[0].text, 'صنف قديم');
    assert.equal(profile.history[0].detail, 'ملحوظة داخلية');
    assert.equal((await store.product.profile(1)).online, false);
    await store.product.activity(1, false);
    assert.equal((await store.product.profile(1)).online, true);
  } finally {
    await store.close();
  }
  const migrated = new PGlite(dataDir);
  try {
    await migrated.exec("UPDATE staff_users SET last_activity_at = now() - interval '10 minutes' WHERE id = 1");
  } finally {
    await migrated.close();
  }
  store = await openMessageStore(undefined, dataDir);
  try {
    assert.equal((await store.product.profile(1)).online, false);
    assert.equal((await store.product.tags()).length, 2);
    await store.product.activity(1);
    assert.equal((await store.product.profile(1)).online, true);
  } finally {
    await store.close();
  }
});
