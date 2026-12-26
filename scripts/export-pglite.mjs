import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgDump } from '@electric-sql/pglite-tools/pg_dump';

export async function exportPglite(dataDir, output) {
  // Guard against silently creating a new database if the source path is wrong.
  await readFile(join(dataDir, 'PG_VERSION'));
  const db = await PGlite.create(dataDir);
  try {
    const { rows: [schema] } = await db.query(`SELECT
      to_regclass('public.messages') IS NOT NULL AND
      to_regclass('public.staff_users') IS NOT NULL AND
      to_regclass('public.tasks') IS NOT NULL AND
      to_regclass('public.shortage_cards') IS NOT NULL AS ready`);
    if (!schema.ready) throw new Error('Expected a Phase 4 or later database');
    const dump = await pgDump({
      pg: db,
      args: ['--schema=public', '--no-owner', '--no-privileges', '--no-comments'],
    });
    // PGlite's pg_dump emits a newer timeout setting and recreates the default schema.
    // Keep the existing public schema in an empty server database, including PostgreSQL 15.
    const sql = (await dump.text())
      .replace('SET transaction_timeout = 0;\n', '')
      .replace('CREATE SCHEMA public;', 'CREATE SCHEMA IF NOT EXISTS public;');
    await writeFile(output, sql, { flag: 'wx', mode: 0o600 });
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [dataDir = process.env.DATA_DIR || './data/pglite', output = './pharmacy-move.sql', ...args] = process.argv.slice(2);
  try {
    if (args.length) throw new Error('Too many arguments');
    await exportPglite(dataDir, output);
    console.info('Export complete. Keep the SQL file private and copy it to the server for import.');
  } catch {
    console.error('Export failed. Stop the PC app, check the Phase 4 data directory, and use a new writable output file.');
    process.exitCode = 1;
  }
}
