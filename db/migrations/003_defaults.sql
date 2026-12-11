-- 003_defaults: SLA policy and runtime settings. Values are changed later from the UI
-- (settings screen) — this migration only sets the starting point.

INSERT INTO sla_policies (priority, first_response_minutes, resolution_minutes) VALUES
  ('urgent',   15,   240),
  ('high',     60,   480),
  ('normal',  240,  1440),
  ('low',    1440,  4320);

INSERT INTO settings (key, value, description) VALUES
  -- Models per pipeline step (provider + model). Groq model ids are checked against
  -- the live model list when the Groq credential is connected (stage 4).
  ('llm.triage',   '{"provider":"groq","model":"openai/gpt-oss-120b","reasoning_effort":"low","max_tokens":600}',
                   'Класифікація звернення (одним викликом разом з перевіркою на injection і PII)'),
  ('llm.answer',   '{"provider":"groq","model":"openai/gpt-oss-120b","reasoning_effort":"medium","max_tokens":1500}',
                   'Відповідь клієнту за знайденими фрагментами бази знань'),
  ('llm.verify',   '{"provider":"groq","model":"openai/gpt-oss-120b","reasoning_effort":"low","max_tokens":600}',
                   'Перевірка, що кожне твердження відповіді підтверджене джерелами'),
  ('llm.fallback', '{"provider":"ollama","model":null,"enabled":false}',
                   'Локальна модель, коли Groq недоступний або вичерпано ліміт (модель обирається на етапі 4)'),
  ('embedding',    '{"provider":"ollama","model":"bge-m3","dim":1024}',
                   'Модель ембедингів; зміна потребує переіндексації бази знань'),

  -- Retrieval
  ('retrieval',    '{"candidates":20,"top_k":5,"rrf_k":60,"min_score":0.45,"chunk_tokens":400,"chunk_overlap":60}',
                   'Гібридний пошук: кандидати з векторного і повнотекстового пошуку, злиття RRF, топ-K у промпт'),
  ('examples',     '{"enabled":true,"top_k":3,"min_similarity":0.55}',
                   'Динамічні приклади відповідей у промпті'),
  ('answer_cache', '{"enabled":true,"min_similarity":0.93,"max_age_days":30}',
                   'Повторне використання перевірених відповідей на майже однакові питання'),

  -- Routing: auto-send is opt-in per category, after evals show it is safe
  ('routing',      '{"auto_send_categories":[],"blocked_categories":["return_refund","complaint","payment"],"require_verifier":true,"block_negative_sentiment":true,"min_retrieval_score":0.55}',
                   'Правила автовідповіді: усі умови мають виконатися, інакше чернетка йде оператору'),

  -- Context and budget
  ('context',      '{"history_messages":6,"max_input_tokens":6000}',
                   'Скільки історії тікета і контексту передається моделі'),
  ('budget',       '{"max_tokens_per_ticket":20000}',
                   'Ліміт токенів на тікет; при перевищенні тікет іде оператору'),
  ('circuit_breaker', '{"error_threshold":5,"window_minutes":10,"open":false}',
                   'Аварійний режим: при серії помилок AI усі тікети йдуть оператору'),
  ('notifications', '{"operator_chat_id":null,"daily_report_hour":9}',
                   'Куди надсилати сповіщення операторам і щоденний звіт');
