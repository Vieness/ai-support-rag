// Database tool: runs SQL through `docker compose exec postgres psql`, so no local
// Postgres client or npm packages are needed.
//
//   node scripts/db.mjs migrate          apply pending migrations from db/migrations
//   node scripts/db.mjs status           list applied / pending migrations
//   node scripts/db.mjs seed [--reset]   load synthetic shop data (customers, products, orders)
//
// Migrations are immutable: an applied file whose checksum changed is an error.
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { buildSeedSql } from './seed.mjs';
import { psql, ROOT } from './lib/psql.mjs';

const MIGRATIONS_DIR = join(ROOT, 'db', 'migrations');

const sha = (s) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');

function ensureTable() {
  psql(`CREATE TABLE IF NOT EXISTS schema_migrations (
          version    text PRIMARY KEY,
          checksum   text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now());`);
}

function applied() {
  const out = psql('SELECT version, checksum FROM schema_migrations ORDER BY version;', { tuplesOnly: true });
  return new Map(out.split('\n').filter(Boolean).map((l) => l.split('|')));
}

function files() {
  return readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
}

function status() {
  ensureTable();
  const done = applied();
  for (const f of files()) {
    const sum = sha(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    const state = !done.has(f) ? 'pending' : done.get(f) === sum ? 'applied' : 'CHANGED AFTER APPLY';
    console.log(`${state.padEnd(20)} ${f}`);
  }
}

function migrate() {
  ensureTable();
  const done = applied();
  let count = 0;
  for (const f of files()) {
    const body = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
    const sum = sha(body);
    if (done.has(f)) {
      if (done.get(f) !== sum) throw new Error(`${f} was changed after it was applied. Add a new migration instead.`);
      continue;
    }
    // One transaction per migration: the file and its bookkeeping row commit together.
    psql(`BEGIN;\n${body}\n;\nINSERT INTO schema_migrations (version, checksum) VALUES ('${f}', '${sum}');\nCOMMIT;`);
    console.log(`applied  ${f}`);
    count++;
  }
  console.log(count ? `${count} migration(s) applied.` : 'Database is up to date.');
}

function seed(reset) {
  const existing = Number(psql('SELECT count(*) FROM orders;', { tuplesOnly: true }).trim());
  if (existing > 0 && !reset) {
    console.log(`Seed skipped: ${existing} orders already exist. Use --reset to replace the demo data.`);
    return;
  }
  psql(`BEGIN;\n${reset ? 'TRUNCATE order_items, orders, customer_identities, customers, products, operators RESTART IDENTITY CASCADE;\n' : ''}${buildSeedSql()}\nCOMMIT;`);
  const counts = psql(`SELECT 'customers=' || (SELECT count(*) FROM customers) || ' products=' || (SELECT count(*) FROM products)
    || ' orders=' || (SELECT count(*) FROM orders) || ' items=' || (SELECT count(*) FROM order_items)
    || ' operators=' || (SELECT count(*) FROM operators);`, { tuplesOnly: true });
  console.log(`Seed loaded: ${counts.trim()}`);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'migrate') migrate();
  else if (cmd === 'status') status();
  else if (cmd === 'seed') seed(rest.includes('--reset'));
  else {
    console.log('Usage: node scripts/db.mjs <migrate|status|seed [--reset]>');
    process.exit(1);
  }
} catch (e) {
  console.error(e.psql ? `psql error:\n${e.message}` : e.message);
  process.exit(1);
}
