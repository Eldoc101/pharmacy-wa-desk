import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { openMessageStore } from '../dist/src/db.js';
import { exportPglite } from '../scripts/export-pglite.mjs';

const execFile = promisify(execFileCallback);
const testUrl = process.env.PHASE6_TEST_DATABASE_URL;
const tables = [
  'customers', 'tickets', 'messages', 'staff_users', 'staff_sessions', 'ticket_actions',
  'staff_notifications', 'reply_snippets', 'tasks', 'task_reminders', 'handovers',
  'handover_acks', 'work_actions', 'shortage_cards', 'shortage_items',
];

async function counts(db) {
  const result = {};
  for (const table of tables) {
    const { rows: [row] } = await db.query('SELECT count(*)::integer AS n FROM ' + table);
    result[table] = row.n;
  }
  return result;
}

async function legacyFixture(t) {
  await mkdir('data', { recursive: true });
  const folder = await mkdtemp(resolve('data', 'phase6-move-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const source = join(folder, 'pglite');
  const db = await PGlite.create(source);
  try {
    for (const name of ['001_messages', '002_tickets', '003_team', '004_tasks', '005_shortages']) {
      await db.exec(await readFile(new URL('../migrations/' + name + '.sql', import.meta.url), 'utf8'));
    }
    await db.exec(`
      INSERT INTO staff_users (username, display_name, password_hash, role)
        VALUES ('admin', 'المدير', 'fixture-only', 'admin'), ('staff', 'الموظف', 'fixture-only', 'staff');
      INSERT INTO staff_sessions VALUES ('fixture-only', 2, '2099-04-01Z', 0);
      INSERT INTO messages (channel_id, customer_wa_id, customer_display_name, direction, type, text, whatsapp_message_id, timestamp)
        VALUES ('legacy', '201000003456', 'اسم العميل', 'incoming', 'text', 'سطر أول' || chr(10) || 'سطر ثاني', 'phase4-in', '2026-01-01Z');
      UPDATE tickets SET owner_id = 2, read_count = 1;
      UPDATE customers SET tags = ARRAY['تجربة', 'توصيل'];
      INSERT INTO ticket_actions (ticket_id, actor_id, kind, detail) VALUES (1, 1, 'note', '@staff');
      INSERT INTO staff_notifications (action_id, user_id) VALUES (1, 2);
      INSERT INTO reply_snippets (title, text) VALUES ('عنوان', 'رد محفوظ');
      INSERT INTO tasks (title, owner_id, ticket_id, created_by, reminder_sent)
        VALUES ('مهمة محفوظة', 2, 1, 1, true);
      INSERT INTO task_reminders (task_id, user_id) VALUES (1, 2);
      INSERT INTO handovers (note, snapshot, created_by) VALUES ('تسليم محفوظ', '{"tickets":[1]}', 1);
      INSERT INTO handover_acks (handover_id, user_id) VALUES (1, 2);
      INSERT INTO shortage_cards (customer_name, mobile, ticket_id, created_by)
        VALUES ('اسم العميل', '201000003456', 1, 2);
      INSERT INTO shortage_items (card_id, text, message_id, source_ticket_id) VALUES (1, 'صنف محفوظ', 1, 1);
      INSERT INTO work_actions (entity, entity_id, actor_id, kind) VALUES ('shortage_card', 1, 2, 'create');
    `);
    return { destination: join(folder, 'pharmacy-move.sql'), source, expected: await counts(db) };
  } finally {
    await db.close();
  }
}

test('the Phase 6 migration preserves all Phase 4 tables in a PGlite database', async t => {
  const fixture = await legacyFixture(t);
  const store = await openMessageStore(undefined, fixture.source);
  await store.close();
  const db = await PGlite.create(fixture.source);
  try {
    assert.deepEqual(await counts(db), fixture.expected);
    assert.equal((await db.query('SELECT count(*)::integer AS n FROM push_subscriptions')).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test('PGlite export and PostgreSQL import preserve row counts, data, identities and migrations', {
  skip: !testUrl && 'Set PHASE6_TEST_DATABASE_URL on a disposable PostgreSQL server to run the real import',
}, async t => {
  const fixture = await legacyFixture(t);
  await exportPglite(fixture.source, fixture.destination);
  const dbName = 'phase6_move_' + randomBytes(8).toString('hex');
  const server = new pg.Client({ connectionString: testUrl });
  await server.connect();
  try {
    await server.query('CREATE DATABASE ' + dbName);
    const url = new URL(testUrl);
    url.pathname = '/' + dbName;
    const db = new pg.Client({ connectionString: url.href });
    try {
      const psql = process.env.PHASE6_PSQL || 'psql';
      await execFile(psql, ['-X', '-w', '-1', '-v', 'ON_ERROR_STOP=1', '-f', fixture.destination], {
        timeout: 20_000,
        env: {
          ...process.env,
          PGHOST: url.hostname, PGPORT: url.port || '5432',
          PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
          PGDATABASE: dbName, PGSSLMODE: url.searchParams.get('sslmode') || 'prefer',
        },
      });
      await db.connect();
      assert.deepEqual(await counts(db), fixture.expected);
      const store = await openMessageStore(url.href);
      try {
        assert.deepEqual(await counts(db), fixture.expected);
        assert.deepEqual((await store.accounts.users(true)).map(user => user.username).sort(), ['admin', 'staff']);
        const ticket = await store.ticket(1);
        assert.deepEqual(ticket.tags, ['تجربة', 'توصيل']);
        assert.equal(ticket.messages[0].text, 'سطر أول\nسطر ثاني');
        assert.equal(ticket.incoming_count, 1);
        assert.equal(ticket.read_count, 1);
        assert.equal(ticket.owner_id, 2);
        assert.equal((await store.tasks.get(1)).title, 'مهمة محفوظة');
        assert.equal((await db.query('SELECT text FROM shortage_items WHERE id = 1')).rows[0].text, 'صنف محفوظ');
        const added = await store.receive('legacy', {
          direction: 'incoming', conversation: 'direct', customerWaId: '201000003456', type: 'text',
          text: 'رسالة جديدة', whatsappMessageId: 'after-move', timestamp: new Date(),
        });
        assert.equal(added.id, 2);
        assert.equal((await store.ticket(1)).incoming_count, 2);
      } finally {
        await store.close();
      }
    } finally {
      await db.end();
      await server.query('DROP DATABASE ' + dbName);
    }
  } finally {
    await server.end();
  }
});
