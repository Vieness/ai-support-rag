// Database checks: role permissions, triggers, idempotency, views.
// Every write happens inside a transaction that is rolled back, so the data stays untouched.
//   node scripts/test-db.ts
import type pg from 'pg';
import { closeDb, db, describeDbError, transaction, type Role } from './lib/db.ts';

let failed = 0;
const C1 = '00000000-0000-4000-8000-000000000001';

function ok(name: string, cond: boolean, detail: unknown = ''): void {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail !== '' ? `  (${detail})` : ''}`);
  if (!cond) failed++;
}

/** First column of the first row, as text ('' when there are no rows). */
async function val(sql: string, role: Role = 'support_owner', params: unknown[] = []): Promise<string> {
  const { rows } = await db(role).query({ text: sql, values: params, rowMode: 'array' });
  const v = (rows[0] as unknown[] | undefined)?.[0];
  return v === undefined || v === null ? '' : String(v);
}

/** Runs fn in a transaction that is always rolled back. */
const scratch = <T,>(role: Role, fn: (c: pg.PoolClient) => Promise<T>) => transaction(role, fn, { rollback: true });

async function denied(name: string, statements: string[], role: Role): Promise<void> {
  try {
    await scratch(role, async (c) => { for (const s of statements) await c.query(s); });
    ok(name, false, 'statement was allowed');
  } catch (e) {
    const msg = (e as Error).message;
    ok(name, /permission denied/.test(msg), msg.split('\n')[0]);
  }
}

async function run(): Promise<void> {
  // --- support_agent: only KB/products, orders via functions scoped to the customer ---
  await denied('agent cannot read orders directly', ['SELECT * FROM orders LIMIT 1'], 'support_agent');
  await denied('agent cannot read customers', ['SELECT * FROM customers LIMIT 1'], 'support_agent');
  await denied('agent cannot read tickets', ['SELECT * FROM tickets LIMIT 1'], 'support_agent');
  ok('agent can read products', Number(await val('SELECT count(*) FROM products', 'support_agent')) === 30);

  const own = await val('SELECT id FROM orders WHERE customer_id = $1 ORDER BY id LIMIT 1', 'support_owner', [C1]);
  const foreign = await val('SELECT id FROM orders WHERE customer_id <> $1 ORDER BY id LIMIT 1', 'support_owner', [C1]);
  if (own) {
    ok('agent_get_order returns own order',
      await val('SELECT count(*) FROM agent_get_order($1, $2)', 'support_agent', [own, C1]) === '1');
    const items = await val('SELECT jsonb_array_length(items) FROM agent_get_order($1, $2)', 'support_agent', [own, C1]);
    ok('agent_get_order includes items', Number(items) >= 1, `${items} item(s)`);
  } else {
    console.log('SKIP  customer 1 has no orders in the seed');
  }
  ok('agent_get_order hides other customers\' orders',
    await val('SELECT count(*) FROM agent_get_order($1, $2)', 'support_agent', [foreign, C1]) === '0');
  const busiest = await val('SELECT customer_id FROM orders GROUP BY 1 ORDER BY count(*) DESC LIMIT 1');
  const listed = Number(await val('SELECT count(*) FROM agent_list_customer_orders($1, 2)', 'support_agent', [busiest]));
  ok('agent_list_customer_orders respects the limit', listed === 2, `${listed} row(s)`);
  const capped = Number(await val('SELECT count(*) FROM agent_list_customer_orders($1, 100)', 'support_agent', [busiest]));
  ok('agent_list_customer_orders never returns more than 10', capped >= 1 && capped <= 10, `${capped} row(s)`);

  // --- support_ui: read-only ---
  await denied('ui cannot insert tickets', [`INSERT INTO tickets (customer_id, channel) VALUES ('${C1}', 'telegram')`], 'support_ui');
  await denied('ui cannot change settings', [`UPDATE settings SET value = '{}' WHERE key = 'routing'`], 'support_ui');
  ok('ui can read the queue view', await val('SELECT count(*) FROM v_ticket_queue', 'support_ui') !== '');
  ok('ui can read daily metrics', await val('SELECT count(*) FROM v_daily_metrics', 'support_ui') !== '');

  // --- support_app: writes, SLA trigger, append-only audit ---
  const sla = await scratch('support_app', async (c) => {
    const due = `SELECT extract(epoch FROM first_response_due_at - created_at) / 60 AS min FROM tickets WHERE id = $1`;
    const { rows } = await c.query<{ id: string }>(`INSERT INTO tickets (customer_id, channel, priority, created_at)
         VALUES ($1, 'telegram', 'normal', '2026-01-01 10:00+00') RETURNING id`, [C1]);
    const id = rows[0]?.id;
    const before = (await c.query<{ min: string }>(due, [id])).rows[0]?.min;
    await c.query(`UPDATE tickets SET priority = 'urgent' WHERE id = $1`, [id]);
    const after = (await c.query<{ min: string }>(due, [id])).rows[0]?.min;
    return [Number(before), Number(after)];
  });
  ok('SLA due date set from priority on insert', sla[0] === 240, `${sla[0]} min`);
  ok('SLA due date recalculated on priority change', sla[1] === 15, `${sla[1]} min`);

  await denied('app cannot update audit_log', [
    `INSERT INTO audit_log (actor_type, action, entity_type) VALUES ('system','t','t')`,
    `UPDATE audit_log SET action = 'x'`,
  ], 'support_app');

  const dup = await scratch('support_app', async (c) => {
    await c.query(`INSERT INTO processed_events (channel, external_event_id) VALUES ('telegram', 'upd-1')`);
    const r = await c.query(`INSERT INTO processed_events (channel, external_event_id) VALUES ('telegram', 'upd-1')
                             ON CONFLICT DO NOTHING RETURNING 1`);
    return r.rowCount;
  });
  ok('duplicate inbound event is ignored', dup === 0);

  // --- answer cache invalidation when a KB document changes ---
  const invalidated = await scratch('support_app', async (c) => {
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO kb_documents (slug, title, content, content_hash) VALUES ('t-doc', 'T', 'old', 'h1') RETURNING id`);
    await c.query(`INSERT INTO answer_cache (question, question_embedding, answer, kb_document_ids)
                   VALUES ('q', array_fill(0.1, ARRAY[1024])::vector, 'a', ARRAY[$1::uuid])`, [rows[0]?.id]);
    await c.query(`UPDATE kb_documents SET content = 'new', content_hash = 'h2' WHERE slug = 't-doc'`);
    const r = await c.query<{ n: string }>('SELECT count(*) AS n FROM answer_cache WHERE invalidated_at IS NOT NULL');
    return r.rows[0]?.n;
  });
  ok('changed KB document invalidates cached answers', invalidated === '1');

  // --- seed sanity ---
  const statuses = await val(`SELECT string_agg(status || '=' || n, ' ' ORDER BY status)
                                FROM (SELECT status, count(*) n FROM orders GROUP BY 1) s`);
  ok('orders cover several statuses', statuses.split(' ').length >= 6, statuses);
  ok('order totals match their items', await val(`SELECT count(*) FROM orders o
     WHERE o.total <> (SELECT sum(qty * unit_price) FROM order_items i WHERE i.order_id = o.id)`) === '0');
  ok('shipped orders have tracking (except pickup)', await val(`SELECT count(*) FROM orders
     WHERE status IN ('shipped','delivered') AND delivery_method <> 'pickup' AND tracking_number IS NULL`) === '0');
  ok('Ukrainian text stored correctly', await val(`SELECT name FROM products WHERE sku = 'PH-VLX-A15'`) === 'Смартфон Voltix A15 128 ГБ');

  // --- movies playground: the agent role can search but not write ---
  ok('agent can read movie films', Number(await val('SELECT count(*) FROM movies.films', 'support_agent')) > 0);
  await denied('agent cannot change movie films', ['UPDATE movies.films SET title = title WHERE id = 1'], 'support_agent');
}

try {
  await run();
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
  process.exitCode = failed ? 1 : 0;
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
