-- 002_roles: least-privilege grants.
--   support_app   — n8n workflows: read/write everything, audit_log append-only
--   support_ui    — Appsmith: read-only (writes go through n8n webhooks)
--   support_agent — AI agent tools: KB + products only; orders only through functions
--                   that return a customer's own orders

GRANT USAGE ON SCHEMA public TO support_app, support_ui, support_agent;

-- support_app
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO support_app;
REVOKE UPDATE, DELETE ON audit_log FROM support_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO support_app;

-- support_ui
GRANT SELECT ON ALL TABLES IN SCHEMA public TO support_ui;

-- support_agent: no direct access to customers, orders, tickets, messages
GRANT SELECT ON products, kb_documents, kb_chunks, answer_examples TO support_agent;

-- Same rules for objects created by later migrations
ALTER DEFAULT PRIVILEGES FOR ROLE support_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO support_app;
ALTER DEFAULT PRIVILEGES FOR ROLE support_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO support_app;
ALTER DEFAULT PRIVILEGES FOR ROLE support_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO support_ui;
ALTER DEFAULT PRIVILEGES FOR ROLE support_owner IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------- agent tools ----------
-- The workflow passes customer_id from the ticket; the model can only choose the order number.
-- An order that belongs to another customer returns no rows.
CREATE FUNCTION agent_get_order(p_order_id bigint, p_customer_id uuid)
RETURNS TABLE (
  order_id bigint, status text, total numeric, currency text, payment_method text,
  delivery_method text, delivery_city text, tracking_number text,
  created_at timestamptz, shipped_at timestamptz, delivered_at timestamptz, items jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id, o.status, o.total, o.currency, o.payment_method,
         o.delivery_method, o.delivery_city, o.tracking_number,
         o.created_at, o.shipped_at, o.delivered_at,
         (SELECT coalesce(jsonb_agg(jsonb_build_object(
                   'sku', i.sku, 'name', p.name, 'qty', i.qty, 'unit_price', i.unit_price,
                   'warranty_months', p.warranty_months) ORDER BY p.name), '[]'::jsonb)
            FROM order_items i JOIN products p USING (sku)
           WHERE i.order_id = o.id)
    FROM orders o
   WHERE o.id = p_order_id AND o.customer_id = p_customer_id;
$$;

CREATE FUNCTION agent_list_customer_orders(p_customer_id uuid, p_limit int DEFAULT 5)
RETURNS TABLE (order_id bigint, status text, total numeric, currency text, created_at timestamptz, item_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT o.id, o.status, o.total, o.currency, o.created_at,
         (SELECT count(*) FROM order_items i WHERE i.order_id = o.id)
    FROM orders o
   WHERE o.customer_id = p_customer_id
   ORDER BY o.created_at DESC
   LIMIT least(greatest(p_limit, 1), 10);
$$;

REVOKE EXECUTE ON FUNCTION agent_get_order(bigint, uuid), agent_list_customer_orders(uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION agent_get_order(bigint, uuid), agent_list_customer_orders(uuid, int)
  TO support_agent, support_app;
