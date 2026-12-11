// Database tool.
//
//   node scripts/db.ts migrate          apply pending migrations from db/migrations
//   node scripts/db.ts status           list applied / pending migrations
//   node scripts/db.ts seed [--reset]   load synthetic shop data (customers, products, orders)
//
// Migrations are immutable: an applied file whose checksum changed is an error.
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { buildSeedSql } from './seed.ts';
import { closeDb, db, describeDbError, transaction } from './lib/db.ts';
import { ROOT } from './lib/env.ts';

const MIGRATIONS_DIR = join(ROOT, 'db', 'migrations');

// Line endings are normalised so a checkout with CRLF keeps the same checksum.
const sha = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');

async function ensureTable(): Promise<void> {
  await db().query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`);
}

async function applied(): Promise<Map<string, string>> {
  const { rows } = await db().query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations ORDER BY version');
  return new Map(rows.map((r) => [r.version, r.checksum]));
}

const files = () => readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();

async function status(): Promise<void> {
  await ensureTable();
  const done = await applied();
  for (const f of files()) {
    const sum = sha(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    const state = !done.has(f) ? 'pending' : done.get(f) === sum ? 'applied' : 'CHANGED AFTER APPLY';
    console.log(`${state.padEnd(20)} ${f}`);
  }
}

async function migrate(): Promise<void> {
  await ensureTable();
  const done = await applied();
  let count = 0;
  for (const f of files()) {
    const body = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
    const sum = sha(body);
    if (done.has(f)) {
      if (done.get(f) !== sum) throw new Error(`${f} was changed after it was applied. Add a new migration instead.`);
      continue;
    }
    // One transaction per migration: the file and its bookkeeping row commit together.
    await transaction('support_owner', async (c) => {
      await c.query(body);
      await c.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [f, sum]);
    });
    console.log(`applied  ${f}`);
    count++;
  }
  console.log(count ? `${count} migration(s) applied.` : 'Database is up to date.');
}

async function seed(reset: boolean): Promise<void> {
  const { rows } = await db().query<{ n: string }>('SELECT count(*) AS n FROM orders');
  const existing = Number(rows[0]?.n ?? 0);
  if (existing > 0 && !reset) {
    console.log(`Seed skipped: ${existing} orders already exist. Use --reset to replace the demo data.`);
    return;
  }
  await transaction('support_owner', async (c) => {
    if (reset) await c.query('TRUNCATE order_items, orders, customer_identities, customers, products, operators RESTART IDENTITY CASCADE');
    await c.query(buildSeedSql());
  });
  const { rows: counts } = await db().query(`SELECT
      (SELECT count(*) FROM customers) AS customers, (SELECT count(*) FROM products) AS products,
      (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM order_items) AS items,
      (SELECT count(*) FROM operators) AS operators`);
  console.log('Seed loaded:', Object.entries(counts[0] ?? {}).map(([k, v]) => `${k}=${v}`).join(' '));
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'migrate') await migrate();
  else if (cmd === 'status') await status();
  else if (cmd === 'seed') await seed(rest.includes('--reset'));
  else {
    console.log('Usage: node scripts/db.ts <migrate|status|seed [--reset]>');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
