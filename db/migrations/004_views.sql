-- 004_views: read models for the operator UI (Appsmith reads these as support_ui).

CREATE VIEW v_ticket_queue AS
SELECT t.id,
       t.status,
       t.category,
       t.priority,
       t.sentiment,
       t.channel,
       t.subject,
       t.order_id,
       t.created_at,
       t.updated_at,
       t.first_response_due_at,
       t.resolution_due_at,
       t.first_responded_at,
       c.id            AS customer_id,
       c.display_name  AS customer_name,
       op.id           AS assigned_operator_id,
       op.name         AS assigned_operator_name,
       lm.body         AS last_message,
       lm.created_at   AS last_message_at,
       EXISTS (SELECT 1 FROM drafts d WHERE d.ticket_id = t.id AND d.status = 'pending') AS has_pending_draft,
       CASE
         WHEN t.status = 'closed' THEN 'closed'
         WHEN t.first_responded_at IS NULL AND now() > t.first_response_due_at THEN 'breached'
         WHEN t.first_responded_at IS NULL
              AND now() > t.first_response_due_at - (t.first_response_due_at - t.created_at) * 0.25 THEN 'at_risk'
         ELSE 'ok'
       END AS sla_state,
       CASE WHEN t.first_responded_at IS NULL
            THEN round(extract(epoch FROM t.first_response_due_at - now()) / 60)
       END AS minutes_to_first_response_due
  FROM tickets t
  JOIN customers c ON c.id = t.customer_id
  LEFT JOIN operators op ON op.id = t.assigned_operator_id
  LEFT JOIN LATERAL (
        SELECT m.body, m.created_at FROM messages m
         WHERE m.ticket_id = t.id AND m.direction <> 'internal'
         ORDER BY m.created_at DESC LIMIT 1) lm ON true;

CREATE VIEW v_daily_metrics AS
WITH t AS (
  SELECT created_at::date AS day,
         count(*) AS tickets,
         count(*) FILTER (WHERE status = 'closed') AS closed,
         round(avg(extract(epoch FROM first_responded_at - created_at) / 60)
               FILTER (WHERE first_responded_at IS NOT NULL), 1) AS avg_first_response_min,
         count(*) FILTER (WHERE first_responded_at > first_response_due_at
                          OR (first_responded_at IS NULL AND now() > first_response_due_at)) AS sla_breaches
    FROM tickets GROUP BY 1
), d AS (
  SELECT created_at::date AS day,
         count(DISTINCT ticket_id) FILTER (WHERE status = 'auto_sent') AS auto_answered,
         count(*) FILTER (WHERE status = 'approved') AS drafts_approved,
         count(*) FILTER (WHERE status = 'edited')   AS drafts_edited,
         count(*) FILTER (WHERE status = 'rejected') AS drafts_rejected
    FROM drafts GROUP BY 1
), r AS (
  SELECT created_at::date AS day,
         count(*) AS ai_calls,
         count(*) FILTER (WHERE status NOT IN ('ok','fallback')) AS ai_errors,
         sum(input_tokens)  AS input_tokens,
         sum(output_tokens) AS output_tokens,
         sum(cached_tokens) AS cached_tokens,
         round(avg(latency_ms)) AS avg_latency_ms,
         sum(cost_usd) AS cost_usd
    FROM ai_runs GROUP BY 1
)
SELECT day,
       coalesce(t.tickets, 0)       AS tickets,
       coalesce(t.closed, 0)        AS closed,
       coalesce(d.auto_answered, 0) AS auto_answered,
       CASE WHEN coalesce(t.tickets, 0) > 0
            THEN round(100.0 * coalesce(d.auto_answered, 0) / t.tickets, 1) END AS auto_answer_pct,
       t.avg_first_response_min,
       coalesce(t.sla_breaches, 0)  AS sla_breaches,
       coalesce(d.drafts_approved, 0) AS drafts_approved,
       coalesce(d.drafts_edited, 0)   AS drafts_edited,
       coalesce(d.drafts_rejected, 0) AS drafts_rejected,
       coalesce(r.ai_calls, 0)      AS ai_calls,
       coalesce(r.ai_errors, 0)     AS ai_errors,
       coalesce(r.input_tokens, 0)  AS input_tokens,
       coalesce(r.output_tokens, 0) AS output_tokens,
       coalesce(r.cached_tokens, 0) AS cached_tokens,
       r.avg_latency_ms,
       coalesce(r.cost_usd, 0)      AS cost_usd
  FROM t FULL JOIN d USING (day) FULL JOIN r USING (day);
