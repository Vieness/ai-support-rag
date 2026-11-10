# Support AI — AI-служба підтримки на n8n

Пет-проєкт продакшн-рівня: клієнт пише в Telegram, система класифікує звернення,
шукає відповідь у базі знань (RAG) і або відповідає сама, або передає чернетку оператору.

## Стек

| Сервіс | Образ | Адреса |
|---|---|---|
| n8n (main) | `n8nio/n8n:2.46.7` | http://localhost:5678 |
| n8n worker | `n8nio/n8n:2.46.7` | — (черга в Redis) |
| Task runners (Code node, JS + Python) | `n8nio/runners:2.46.7` | — (окремий контейнер на main і на worker) |
| PostgreSQL 17 + pgvector | `pgvector/pgvector:0.8.7-pg17` | localhost:5432 |
| Redis | `redis:7.4.12-alpine` | — |
| Appsmith (інтерфейс оператора) | `appsmith/appsmith-ce:v2.6.0` | http://localhost:8080 |
| Бекапи (pg_dump щодоби) | `pgvector/pgvector:0.8.7-pg17` | `./backups` |
| Cloudflare tunnel (опційно) | `cloudflare/cloudflared:2026.10.7` | профіль `tunnel` |

Модель: Claude Haiku 5.5 (крок відповіді може перейти на Sonnet 5.5 за результатами тестів).
Ембединги: Voyage AI.

## Запуск

Потрібно: Docker Desktop (Hyper-V backend, ≥ 8 ГБ пам'яті в Settings → Resources), Node.js.

```bash
node scripts/gen-secrets.mjs      # створює .env з випадковими секретами (один раз)
docker compose up -d              # основний стек
docker compose ps                 # усі сервіси мають бути healthy
```

Тунель для вебхуків Telegram (етап 4):

```bash
docker compose --profile tunnel up -d
docker compose logs tunnel | grep trycloudflare.com
```

## Ролі бази даних

| Роль | Призначення |
|---|---|
| `support_owner` | Міграції схеми |
| `support_app` | Воркфлоу n8n (читання/запис) |
| `support_agent` | Інструменти AI-агента (лише читання, обмежені таблиці) |
| `support_ui` | Appsmith (лише читання; зміни йдуть через вебхуки n8n) |

## Бекапи

Сервіс `backup` щодоби робить `pg_dump` баз `support` і `n8n` у `./backups`, зберігає 14 днів.

```bash
docker compose exec -T postgres pg_restore -U postgres -d support --clean < backups/support_<ts>.dump
```

## Структура

```
docker-compose.yml        стек
infra/postgres/init/      створення БД і ролей (перший запуск)
db/migrations/            схема БД (етап 2)
n8n/workflows/            експорт воркфлоу (JSON, у Git)
kb/                       документи бази знань
evals/                    тестовий набір і прогони
appsmith/                 експорт застосунку оператора
scripts/                  секрети, бекапи
```

## Нотатки щодо Claude у n8n

Вузол `Anthropic Chat Model` (n8n 2.46.7) завантажує список моделей з API, підтримує
`thinkingMode: adaptive` + `effort` і кешування промптів. Використовувати лише режим `adaptive`
без `temperature`/`top_p`: нові моделі відхиляють параметри семплінгу та `budget_tokens`.
Кроки, де потрібен точний облік токенів (включно з кешем) і строга JSON-схема, викликають
Messages API через вузол HTTP Request.

## Безпека

- Усі порти прив'язані до `127.0.0.1`.
- `.env` не потрапляє в Git; `N8N_ENCRYPTION_KEY` не можна змінювати після першого запуску.
- Ключі API зберігаються як credentials у n8n, не в коді воркфлоу.
