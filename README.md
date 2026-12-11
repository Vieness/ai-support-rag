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
| Ollama (поза Docker, на Windows з GPU) | — | `host.docker.internal:11434` з контейнерів |

Модель: Groq (безкоштовний тариф) — відповіді, класифікація, перевірка.
Ембединги: `bge-m3` через Ollama (1024 виміри, багатомовна, працює на GPU).
Запасна модель: локальна через Ollama, якщо ліміт Groq вичерпано.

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

## База даних

```bash
node scripts/db.mjs migrate        # застосувати нові міграції з db/migrations
node scripts/db.mjs status         # що застосовано, що ні
node scripts/db.mjs seed           # синтетичний магазин: 60 клієнтів, 30 товарів, 200 замовлень
node scripts/test-db.mjs           # перевірка прав ролей, тригерів, ідемпотентності
```

`seed --reset` повністю перезаповнює демо-дані й **видаляє також тікети та переписку** (каскадно).
Застосовані міграції не редагуються: зміна схеми = новий файл міграції.

| Група | Таблиці |
|---|---|
| Клієнти | `customers`, `customer_identities` |
| Магазин (синтетичний) | `products`, `orders`, `order_items` |
| Звернення | `tickets`, `messages`, `drafts` |
| База знань | `kb_documents`, `kb_chunks` (pgvector + full-text), `answer_examples`, `answer_cache` |
| SLA | `sla_policies`, `sla_events` |
| AI | `ai_runs`, `prompts`, `settings` |
| Надійність | `processed_events`, `audit_log`, `error_log` |
| Для інтерфейсу | `v_ticket_queue`, `v_daily_metrics` |

Тригери: дедлайни SLA з пріоритету, `updated_at`, скидання кешу відповідей при зміні документа бази знань.

## Ролі бази даних

| Роль | Призначення |
|---|---|
| `support_owner` | Міграції схеми |
| `support_app` | Воркфлоу n8n (читання/запис) |
| `support_agent` | Інструменти AI-агента: лише товари й база знань; замовлення — тільки через `agent_get_order` / `agent_list_customer_orders`, які повертають замовлення лише цього клієнта |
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
scripts/                  секрети, бекапи, БД
scripts/movies/           навчальний RAG по фільмах (індексація, питання)
data/                     завантажені датасети (не в Git)
```

## AI-моделі

- **Groq**: ключ створюється на console.groq.com → API Keys і зберігається лише як credential у n8n.
  Безкоштовний тариф має денні ліміти запитів і токенів.
- **Ollama**: встановлюється на Windows (ollama.com), лишається прив'язаним до `127.0.0.1`;
  Docker Desktop прокидає `host.docker.internal` на loopback хоста, тож відкривати порт у мережу не треба.

```bash
ollama pull bge-m3
```

- Модель і провайдер кожного кроку зберігаються в таблиці `settings`, тож їх можна змінити без коду
  (наприклад, підключити Claude API пізніше).

## Навчальний RAG: фільми

Окрема пісочниця для вивчення RAG поза базою знань магазину. Знаходиться у схемі `movies`
(міграція `005_movies.sql`). Дані: CMU Movie Summary Corpus, тобто ~42 тис. сюжетів фільмів з Вікіпедії
(CC BY-SA, фільми до 2012 року).

```bash
# 1. дані (48 МБ) → data/movies/MovieSummaries (папка data/ не потрапляє в Git)
curl -o data/movies/MovieSummaries.tar.gz http://www.cs.cmu.edu/~ark/personas/data/MovieSummaries.tar.gz
tar -xzf data/movies/MovieSummaries.tar.gz -C data/movies

node scripts/db.mjs migrate
node scripts/movies/ingest.mjs load              # усі фільми і сюжети → movies.films
node scripts/movies/ingest.mjs embed --limit 2000 # chunking + bge-m3 → movies.chunks (найкасовіші першими)
node scripts/movies/ingest.mjs stats

node scripts/movies/ask.mjs "фільм про корабель, що врізається в айсберг" --retrieve-only
node scripts/movies/ask.mjs "heist movies with a twist ending" --year-from 1990 --show-prompt
node scripts/movies/ask.mjs "how does Titanic end" --dry-run   # пошук + прогноз токенів, без виклику LLM
```

Економія токенів (міграція `006`): у промпт іде лише релевантне. Діє відсічка за косинусною відстанню
(≤ 0.50 і не далі ніж на 0.08 від найкращого збігу), щонайбільше 3 шматки з одного фільму, бюджет контексту ~1500 токенів,
спільні речення сусідніх шматків прибираються. Якщо нічого релевантного не знайдено, LLM не викликається зовсім.
Типовий запит займає ~700–1600 вхідних токенів і до 350 вихідних.

Пайплайн: сюжет → речення → шматки по ~180 слів з перекриттям в одне речення → до кожного шматка
додається заголовок «Назва (рік) — жанри» → embedding `bge-m3`. Пошук `movies.search()` гібридний:
векторний (HNSW, cosine) + повнотекстовий (`english`), результати зливаються через Reciprocal Rank Fusion,
є фільтри за роком і жанром. `ask.mjs` шукає від імені ролі `support_agent` і відповідає через Groq з посиланнями на джерела.

Скриптам на хості потрібен `GROQ_API_KEY` у `.env` (n8n і далі бере ключ зі своїх credentials).

## Безпека

- Усі порти прив'язані до `127.0.0.1`.
- `.env` не потрапляє в Git; `N8N_ENCRYPTION_KEY` не можна змінювати після першого запуску.
- Ключі API зберігаються як credentials у n8n, не в коді воркфлоу.
