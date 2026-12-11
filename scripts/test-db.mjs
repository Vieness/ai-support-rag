// Database checks: role permissions, triggers, idempotency, views.
// Every write happens inside a transaction that is rolled back, so the data stays untouched.
//   node scripts/test-db.mjs
import { psql } from './lib/psql.mjs';

let failed = 0;
const C1 = '00000000-0000-4000-8000-000000000001';

function ok(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!cond) failed++;
}
const val = (sql, user) => psql(sql, { user, tuplesOnly: true }).trim();
function denied(name, sql, user) {
  try {
    psql(`BEGIN; ${sql}; ROLLBACK;`, { user });
    ok(name, false, 'statement was allowed');
  } catch (e) {
    ok(name, /permission denied/.test(e.message), e.message.split('\n')[0]);
  }
}

// --- support_agent: only KB/products, orders via functions scoped to the customer ---
denied('agent cannot read orders directly', 'SELECT * FROM orders LIMIT 1', 'support_agent');
denied('agent cannot read customers', 'SELECT * FROM customers LIMIT 1', 'support_agent');
denied('agent cannot read tickets', 'SELECT * FROM tickets LIMIT 1', 'support_agent');
ok('agent can read products', Number(val('SELECT count(*) FROM products', 'support_agent')) === 30);

const own = val(`SELECT id FROM orders WHERE customer_id = '${C1}' ORDER BY id LIMIT 1`);
const foreign = val(`SELECT id FROM orders WHERE customer_id <> '${C1}' ORDER BY id LIMIT 1`);
if (own) {
  ok('agent_get_order returns own order', val(`SELECT count(*) FROM agent_get_order(${own}, '${C1}')`, 'support_agent') === '1');
  const items = val(`SELECT jsonb_array_length(items) FROM agent_get_order(${own}, '${C1}')`, 'support_agent');
  ok('agent_get_order includes items', Number(items) >= 1, `${items} item(s)`);
} else {
  console.log('SKIP  customer 1 has no orders in the seed');
}
ok('agent_get_order hides other customers\' orders',
  val(`SELECT count(*) FROM agent_get_order(${foreign}, '${C1}')`, 'support_agent') === '0');
const busiest = val('SELECT customer_id FROM orders GROUP BY 1 ORDER BY count(*) DESC LIMIT 1');
const listed = Number(val(`SELECT count(*) FROM agent_list_customer_orders('${busiest}', 2)`, 'support_agent'));
ok('agent_list_customer_orders respects the limit', listed === 2, `${listed} row(s)`);
const capped = Number(val(`SELECT count(*) FROM agent_list_customer_orders('${busiest}', 100)`, 'support_agent'));
ok('agent_list_customer_orders never returns more than 10', capped >= 1 && capped <= 10, `${capped} row(s)`);

// --- support_ui: read-only ---
denied('ui cannot insert tickets', `INSERT INTO tickets (customer_id, channel) VALUES ('${C1}', 'telegram')`, 'support_ui');
denied('ui cannot change settings', `UPDATE settings SET value = '{}' WHERE key = 'routing'`, 'support_ui');
ok('ui can read the queue view', val('SELECT count(*) FROM v_ticket_queue', 'support_ui') !== '');
ok('ui can read daily metrics', val('SELECT count(*) FROM v_daily_metrics', 'support_ui') !== '');

// --- support_app: writes, SLA trigger, append-only audit ---
const sla = val(`BEGIN;
  INSERT INTO tickets (customer_id, channel, priority, created_at)
       VALUES ('${C1}', 'telegram', 'normal', '2026-01-01 10:00+00') RETURNING id \\gset
  SELECT extract(epoch FROM first_response_due_at - created_at)/60 FROM tickets WHERE id = :id;
  UPDATE tickets SET priority = 'urgent' WHERE id = :id;
  SELECT extract(epoch FROM first_response_due_at - created_at)/60 FROM tickets WHERE id = :id;
  ROLLBACK;`, 'support_app').split('\n').filter(Boolean);
ok('SLA due date set from priority on insert', Number(sla[0]) === 240, `${sla[0]} min`);
ok('SLA due date recalculated on priority change', Number(sla[1]) === 15, `${sla[1]} min`);

denied('app cannot update audit_log', `INSERT INTO audit_log (actor_type, action, entity_type) VALUES ('system','t','t');
  UPDATE audit_log SET action = 'x'`, 'support_app');

const dup = val(`BEGIN;
  INSERT INTO processed_events (channel, external_event_id) VALUES ('telegram', 'upd-1');
  INSERT INTO processed_events (channel, external_event_id) VALUES ('telegram', 'upd-1') ON CONFLICT DO NOTHING RETURNING 1;
  ROLLBACK;`, 'support_app');
ok('duplicate inbound event is ignored', dup === '');

// --- answer cache invalidation when a KB document changes ---
const cache = val(`BEGIN;
  INSERT INTO kb_documents (slug, title, content, content_hash) VALUES ('t-doc', 'T', 'old', 'h1') RETURNING id \\gset
  INSERT INTO answer_cache (question, question_embedding, answer, kb_document_ids)
       VALUES ('q', array_fill(0.1, ARRAY[1024])::vector, 'a', ARRAY[:'id'::uuid]);
  UPDATE kb_documents SET content = 'new', content_hash = 'h2' WHERE slug = 't-doc';
  SELECT count(*) FROM answer_cache WHERE invalidated_at IS NOT NULL;
  ROLLBACK;`, 'support_app');
ok('changed KB document invalidates cached answers', cache === '1');

// --- seed sanity ---
const statuses = val(`SELECT string_agg(status || '=' || n, ' ' ORDER BY status) FROM (SELECT status, count(*) n FROM orders GROUP BY 1) s`);
ok('orders cover several statuses', statuses.split(' ').length >= 6, statuses);
ok('order totals match their items', val(`SELECT count(*) FROM orders o
   WHERE o.total <> (SELECT sum(qty * unit_price) FROM order_items i WHERE i.order_id = o.id)`) === '0');
ok('shipped orders have tracking (except pickup)', val(`SELECT count(*) FROM orders
   WHERE status IN ('shipped','delivered') AND delivery_method <> 'pickup' AND tracking_number IS NULL`) === '0');
ok('Ukrainian text stored correctly', val(`SELECT name FROM products WHERE sku = 'PH-VLX-A15'`) === 'Смартфон Voltix A15 128 ГБ');

console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
