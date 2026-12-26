import { once } from 'node:events';
import { BaileysAdapter } from './adapters/baileys.js';
import { openMessageStore } from './db.js';
import { createApp } from './http.js';
import { configurePush } from './push.js';
import { openChannels } from './managed-channels.js';

async function main() {
  const token = process.env.API_TOKEN;
  if (!token || !/^[A-Za-z0-9._~+/=-]+$/.test(token)) {
    console.error('Set API_TOKEN to a nonempty bearer token in the environment or .env');
    process.exitCode = 1;
    return;
  }
  const host = process.env.HOST && process.env.HOST !== 'localhost' ? process.env.HOST : '127.0.0.1';
  const port = Number(process.env.PORT || '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('Set PORT to an integer from 1 to 65535');
    process.exitCode = 1;
    return;
  }

  let push;
  try {
    push = configurePush(process.env);
  } catch {
    console.error('Set valid VAPID_SUBJECT, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY to enable Web Push.');
    process.exitCode = 1;
    return;
  }
  const store = await openMessageStore(process.env.DATABASE_URL, process.env.DATA_DIR || undefined);
  try {
    await store.accounts.bootstrap(process.env);
  } catch {
    await store.close();
    console.error('Could not initialize the first admin. Set a valid ADMIN_USERNAME and ADMIN_PASSWORD when the database has no admin.');
    process.exitCode = 1;
    return;
  }
  const channels = await openChannels(store.channels, {
    id: process.env.CHANNEL_ID || 'wa-test',
    label: process.env.CHANNEL_LABEL || 'رقم واتساب التجريبي',
    authDir: process.env.AUTH_DIR || './auth_info',
  }, (id, authDir) => new BaileysAdapter(id, authDir)).catch(async error => {
    await store.close();
    throw error;
  });
  const closing = new AbortController();
  const app = createApp(channels, store, token, host, {
    trustProxy: process.env.APP_TRUST_PROXY, shutdown: closing.signal, push,
    avatars: { dataDir: process.env.DATA_DIR },
  });
  const server = app.listen(port, host);
  async function shutdown() {
    closing.abort();
    await new Promise<void>(done => server.close(() => done()));
    try {
      await channels.close();
    } finally {
      await store.close();
    }
  }

  try {
    await once(server, 'listening');
    await channels.start();
  } catch {
    await shutdown();
    throw new Error('Service startup failed');
  }
  console.info(`HTTP service listening on port ${port}`);

  const stop = () => {
    process.off('SIGINT', stop).off('SIGTERM', stop);
    void shutdown().catch(() => {
      console.error('Service shutdown failed');
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', stop).on('SIGTERM', stop);
}

await main().catch(() => {
  console.error('Service startup failed. Check the HTTP bind, database, and WhatsApp auth directory.');
  process.exitCode = 1;
});
