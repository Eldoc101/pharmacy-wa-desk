import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import type { ChannelMessage } from '../src/channel.js';
import { openMessageStore } from '../src/db.js';
import { createApp } from '../src/http.js';
import { FakeAdapter } from './fake-adapter.js';

const token = 'fake-test-token';
const headers = { Authorization: `Bearer ${token}` };
const incoming: ChannelMessage = {
  conversation: 'direct', direction: 'incoming', type: 'text', text: 'Hello',
  customerWaId: '15550100123', customerDisplayName: 'Test contact',
  whatsappMessageId: 'incoming-1', timestamp: new Date('2025-01-01T00:00:00Z'),
};

test('Phase 0 API with fake adapter and embedded Postgres', async t => {
  const store = await openMessageStore(undefined, 'memory://');
  const adapter = new FakeAdapter();
  await adapter.connect();
  const server = createApp(adapter, store, token, '127.0.0.1').listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await adapter.close();
    await store.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const messages = async () => {
    const response = await fetch(`${base}/messages?limit=50`, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const send = (auth: Record<string, string> = {}) => fetch(`${base}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify({ to: '+15550100123', text: 'Reply' }),
  });

  await t.test('stores duplicate incoming deliveries once with contact metadata', async () => {
    await Promise.all([adapter.deliver(incoming), adapter.deliver(incoming)]);
    const rows = await messages();
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], {
      id: rows[0].id, channel_id: adapter.id, direction: 'incoming', type: 'text', text: 'Hello',
      customer_wa_id: incoming.customerWaId, customer_display_name: incoming.customerDisplayName,
      whatsapp_message_id: incoming.whatsappMessageId, timestamp: incoming.timestamp.toISOString(),
    });
  });

  await t.test('stores media type and caption in one row', async () => {
    await adapter.deliver({ ...incoming, type: 'image', text: 'Caption', whatsappMessageId: 'image-1' });
    const rows = await messages();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].type, 'image');
    assert.equal(rows[0].text, 'Caption');
  });

  await t.test('ignores groups, broadcasts and newsletters', async () => {
    for (const conversation of ['group', 'broadcast', 'newsletter'] as const) {
      await adapter.deliver({ ...incoming, conversation, whatsappMessageId: conversation });
    }
    assert.equal((await messages()).length, 2);
  });

  await t.test('rejects a send without a token and never calls the adapter', async () => {
    assert.equal((await send()).status, 401);
    assert.equal(adapter.sendCount, 0);
    assert.equal((await messages()).length, 2);
  });

  await t.test('sends with a token and returns the stored outgoing row', async () => {
    const response = await send(headers);
    assert.equal(response.status, 201);
    const row = await response.json();
    assert.equal(row.direction, 'outgoing');
    assert.equal(row.customer_wa_id, '15550100123');
    assert.equal(row.text, 'Reply');
    assert.equal(adapter.sendCount, 1);
    assert.deepEqual((await messages())[0], row);
  });

  await t.test('returns newest messages first and applies limit', async () => {
    await adapter.deliver({
      ...incoming, whatsappMessageId: 'older', timestamp: new Date('2024-01-01T00:00:00Z'),
    });
    const response = await fetch(`${base}/messages?limit=2`, { headers });
    const rows = await response.json();
    assert.deepEqual(rows.map((row: { text: string }) => row.text), ['Reply', 'Caption']);
    assert.equal((await messages()).at(-1).whatsapp_message_id, 'older');
  });

  await t.test('protects health and returns the QR as an uncached local PNG', async () => {
    adapter.current = { state: 'awaiting_scan', qr: 'fake-qr-data' };
    assert.equal((await fetch(`${base}/health`)).status, 401);
    assert.deepEqual(await (await fetch(`${base}/health`, { headers })).json(), {
      channel_id: adapter.id, state: 'awaiting_scan',
    });
    const qr = await fetch(`${base}/qr`);
    assert.equal(qr.status, 200);
    assert.equal(qr.headers.get('content-type'), 'image/png');
    assert.equal(qr.headers.get('cache-control'), 'no-store');
    assert.equal(Buffer.from(await qr.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
    const untrustedHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      get(`${base}/qr`, { headers: { Host: 'example.test' } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(untrustedHostStatus, 401);
  });

  await t.test('requires a token for QR when listening beyond loopback', async () => {
    const remote = createApp(adapter, store, token, '0.0.0.0').listen(0, '0.0.0.0');
    try {
      await once(remote, 'listening');
      const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/qr`;
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers })).status, 200);
    } finally {
      await new Promise<void>(done => remote.close(() => done()));
    }
  });
});

test('disk-backed embedded Postgres retains messages across reopen', async t => {
  await mkdir('data', { recursive: true });
  const dir = await mkdtemp(join('data', 'pglite-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'pglite');
  const store = await openMessageStore(undefined, path);
  try {
    await store.save('persistent-test', incoming);
  } finally {
    await store.close();
  }
  const reopened = await openMessageStore(undefined, path);
  try {
    assert.equal((await reopened.latest('persistent-test', 1))[0].whatsapp_message_id, incoming.whatsappMessageId);
  } finally {
    await reopened.close();
  }
});
