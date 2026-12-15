// Bot data in Postgres (role support_app): users, request log with limits and budgets, answer cache, shared state.
// Limits are computed from the request log, so they survive restarts and need no extra store.
import { db, transaction } from '../../lib/db.ts';
import { toVectorLiteral } from '../lib/llm.ts';
import { botConfig } from './config.ts';
import { log } from './log.ts';

export type UserStatus = 'pending' | 'approved' | 'denied' | 'banned';
export type Outcome = 'answered' | 'cached' | 'limited' | 'budget' | 'error';

export interface BotUser {
  tg_id: number;
  username: string | null;
  first_name: string | null;
  status: UserStatus;
  reminded: boolean;
}

const pool = () => db('support_app');
const KYIV_MIDNIGHT = `(date_trunc('day', now() AT TIME ZONE '${botConfig.timeZone}') AT TIME ZONE '${botConfig.timeZone}')`;
const NEXT_KYIV_MIDNIGHT = `((date_trunc('day', now() AT TIME ZONE '${botConfig.timeZone}') + interval '1 day') AT TIME ZONE '${botConfig.timeZone}')`;
/** Requests that count toward the flood limits: refused ones don't, or spam would extend its own lockout. */
const COUNTED = `outcome IN ('answered', 'cached', 'error')`;

// ---------- users ----------

export async function getUser(tgId: number): Promise<BotUser | undefined> {
  const { rows } = await pool().query<BotUser>(
    'SELECT tg_id::float8 AS tg_id, username, first_name, status, reminded FROM movies.bot_users WHERE tg_id = $1', [tgId]);
  return rows[0];
}

/** Creates the user on first contact; returns the row and whether it was just created. */
export async function upsertUser(
  tgId: number, username: string | undefined, firstName: string | undefined, status: UserStatus = 'pending',
): Promise<{ user: BotUser; created: boolean }> {
  const { rows } = await pool().query<BotUser & { created: boolean }>(
    `INSERT INTO movies.bot_users (tg_id, username, first_name, status) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tg_id) DO UPDATE SET username = EXCLUDED.username, first_name = EXCLUDED.first_name
     RETURNING tg_id::float8 AS tg_id, username, first_name, status, reminded, (xmax = 0) AS created`,
    [tgId, username ?? null, firstName ?? null, status]);
  const { created, ...user } = rows[0]!;
  return { user, created };
}

export async function setStatus(tgId: number, status: UserStatus, decidedBy?: number): Promise<BotUser | undefined> {
  const { rows } = await pool().query<BotUser>(
    `UPDATE movies.bot_users SET status = $2, decided_at = now(), decided_by = $3, reminded = false
      WHERE tg_id = $1 RETURNING tg_id::float8 AS tg_id, username, first_name, status, reminded`,
    [tgId, status, decidedBy ?? null]);
  return rows[0];
}

export async function markReminded(tgId: number): Promise<void> {
  await pool().query('UPDATE movies.bot_users SET reminded = true WHERE tg_id = $1', [tgId]);
}

/** Latest users first, for the admin's /users. */
export async function listUsers(limit = 20): Promise<BotUser[]> {
  const { rows } = await pool().query<BotUser>(
    `SELECT tg_id::float8 AS tg_id, username, first_name, status, reminded FROM movies.bot_users
      ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $1`, [limit]);
  return rows;
}

/** A denied user applies again. Returns undefined, or the time from which it is allowed. */
export async function reapply(tgId: number): Promise<Date | undefined> {
  const { rows } = await pool().query<{ allowed_at: Date; due: boolean }>(
    `SELECT decided_at + make_interval(hours => $2) AS allowed_at, decided_at + make_interval(hours => $2) <= now() AS due
       FROM movies.bot_users WHERE tg_id = $1`, [tgId, botConfig.reapplyHours]);
  const r = rows[0];
  if (r && !r.due) return r.allowed_at;
  await pool().query(
    "UPDATE movies.bot_users SET status = 'pending', reminded = false, decided_at = NULL, decided_by = NULL WHERE tg_id = $1 AND status = 'denied'",
    [tgId]);
  return undefined;
}

// ---------- limits ----------

export type Gate =
  | { ok: true }
  | { ok: false; reason: 'busy' | 'silent' }
  | { ok: false; reason: 'too_soon' | 'hour_limit' | 'user_tokens' | 'user_requests'; until: Date }
  | { ok: false; reason: 'global_tokens'; until: Date; source: LimitSource };

/** What ran out for everybody: the bot's own token budget, Groq's tokens or Groq's requests. */
export type LimitSource = 'budget' | 'groq' | 'requests';

/**
 * Checks every limit for one question and, when it passes, marks the user busy (one question at a time).
 * Runs under a row lock on the user, so two messages sent at once cannot both pass.
 */
export async function acquire(tgId: number, { exempt = false } = {}): Promise<Gate> {
  return transaction('support_app', async (c) => {
    const { rows: [u] } = await c.query<{ busy: boolean }>(
      `SELECT busy_since IS NOT NULL AND busy_since > now() - make_interval(secs => $2) AS busy
         FROM movies.bot_users WHERE tg_id = $1 FOR UPDATE`, [tgId, botConfig.busyTimeoutSec]);
    if (u?.busy) return { ok: false, reason: 'busy' } as const;

    const { rows: [s] } = await c.query<{
      last: Date | null; hour_count: number; hour_oldest: Date | null; user_tokens: number; user_requests: number; global_tokens: number; groq_by: string | null;
      next_midnight: Date; last_refused: Date | null; groq_until: Date | null;
    }>(
      `SELECT (SELECT max(created_at) FROM movies.bot_requests WHERE tg_id = $1 AND ${COUNTED}) AS last,
              (SELECT count(*)::int FROM movies.bot_requests WHERE tg_id = $1 AND ${COUNTED}
                  AND created_at > now() - interval '1 hour') AS hour_count,
              (SELECT min(created_at) FROM movies.bot_requests WHERE tg_id = $1 AND ${COUNTED}
                  AND created_at > now() - interval '1 hour') AS hour_oldest,
              (SELECT coalesce(sum(tokens_in + tokens_out), 0)::int FROM movies.bot_requests
                WHERE tg_id = $1 AND created_at >= ${KYIV_MIDNIGHT}) AS user_tokens,
              (SELECT coalesce(sum(model_calls), 0)::int FROM movies.bot_requests
                WHERE tg_id = $1 AND created_at >= ${KYIV_MIDNIGHT}) AS user_requests,
              (SELECT coalesce(sum(tokens_in + tokens_out), 0)::int FROM movies.bot_requests
                WHERE created_at >= ${KYIV_MIDNIGHT}) AS global_tokens,
              ${NEXT_KYIV_MIDNIGHT} AS next_midnight,
              (SELECT max(created_at) FROM movies.bot_requests WHERE tg_id = $1 AND outcome IN ('limited', 'budget')) AS last_refused,
              (SELECT value::timestamptz FROM movies.bot_state WHERE key = 'groq_blocked_until') AS groq_until,
              (SELECT value FROM movies.bot_state WHERE key = 'groq_blocked_by') AS groq_by`,
      [tgId]);
    if (!s) throw new Error('limits query returned no row');
    const now = Date.now();
    const plus = (d: Date, sec: number) => new Date(d.getTime() + sec * 1000);

    let gate: Gate | undefined;
    if (s.groq_until && s.groq_until.getTime() > now) gate = { ok: false, reason: 'global_tokens', until: s.groq_until, source: s.groq_by === 'requests' ? 'requests' : 'groq' };
    else if (s.global_tokens + botConfig.reserveTokens > botConfig.dailyTokens) {
      gate = { ok: false, reason: 'global_tokens', until: s.next_midnight, source: 'budget' };
    } else if (!exempt) {
      if (s.last && plus(s.last, botConfig.minIntervalSec).getTime() > now) {
        gate = { ok: false, reason: 'too_soon', until: plus(s.last, botConfig.minIntervalSec) };
      } else if (s.hour_count >= botConfig.perHour && s.hour_oldest) {
        gate = { ok: false, reason: 'hour_limit', until: plus(s.hour_oldest, 3600) };
      } else if (s.user_tokens + botConfig.reserveTokens > botConfig.userDailyTokens) {
        gate = { ok: false, reason: 'user_tokens', until: s.next_midnight };
      } else if (s.user_requests >= botConfig.userDailyRequests) {
        gate = { ok: false, reason: 'user_requests', until: s.next_midnight };
      }
    }
    if (gate) {
      // Tell a flooding user once per interval, not on every message.
      if (s.last_refused && plus(s.last_refused, botConfig.minIntervalSec).getTime() > now) return { ok: false, reason: 'silent' } as const;
      return gate;
    }
    await c.query('UPDATE movies.bot_users SET busy_since = now() WHERE tg_id = $1', [tgId]);
    return { ok: true } as const;
  });
}

export async function release(tgId: number): Promise<void> {
  await pool().query('UPDATE movies.bot_users SET busy_since = NULL WHERE tg_id = $1', [tgId]);
}

export async function logRequest(r: {
  tgId: number; question: string; outcome: Outcome; answer?: string; tokensIn?: number; tokensOut?: number; modelCalls?: number;
  ms?: number; cacheId?: number; error?: string;
}): Promise<void> {
  await pool().query(
    `INSERT INTO movies.bot_requests (tg_id, question, answer, outcome, tokens_in, tokens_out, ms, cache_id, error, model_calls)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [r.tgId, r.question, r.answer ?? null, r.outcome, r.tokensIn ?? 0, r.tokensOut ?? 0, r.ms ?? null, r.cacheId ?? null,
      r.error?.slice(0, 1000) ?? null, r.modelCalls ?? 0]);
  log('INFO', 'request', `user ${r.tgId} ${r.outcome}, ${(r.tokensIn ?? 0) + (r.tokensOut ?? 0)} tokens, ${r.modelCalls ?? 0} model calls, ${r.ms ?? 0} ms`);
}

export async function setGroqBlockedUntil(until: Date, by: 'groq' | 'requests'): Promise<void> {
  await pool().query(
    `INSERT INTO movies.bot_state (key, value) VALUES ('groq_blocked_until', $1), ('groq_blocked_by', $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [until.toISOString(), by]);
}

// ---------- conversation ----------

export interface Turn { question: string; answer: string }

/** The user's recent questions with answers, oldest first. */
export async function recentTurns(tgId: number): Promise<Turn[]> {
  const { rows } = await pool().query<Turn>(
    `SELECT r.question, left(r.answer, 600) AS answer
       FROM movies.bot_requests r JOIN movies.bot_users u USING (tg_id)
      WHERE r.tg_id = $1 AND r.outcome IN ('answered', 'cached') AND r.answer <> ''
        AND r.created_at > now() - make_interval(mins => $2)
        AND (u.context_since IS NULL OR r.created_at > u.context_since)
      ORDER BY r.id DESC LIMIT $3`, [tgId, botConfig.memoryMinutes, botConfig.memoryTurns]);
  return rows.reverse();
}

export async function forgetConversation(tgId: number): Promise<void> {
  await pool().query('UPDATE movies.bot_users SET context_since = now() WHERE tg_id = $1', [tgId]);
}

/** The user's last different questions that got an answer, newest first. */
export async function history(tgId: number, limit = 8): Promise<{ id: number; question: string }[]> {
  const { rows } = await pool().query<{ id: number; question: string }>(
    `SELECT id, question FROM (
       SELECT DISTINCT ON (lower(question)) id::float8 AS id, question FROM movies.bot_requests
        WHERE tg_id = $1 AND outcome IN ('answered', 'cached') AND answer <> '' ORDER BY lower(question), id DESC) q
      ORDER BY id DESC LIMIT $2`, [tgId, limit]);
  return rows;
}

/** One of the user's own questions: another user's id gives nothing. */
export async function historyItem(tgId: number, id: number): Promise<Turn | undefined> {
  if (!Number.isSafeInteger(id)) return undefined;
  const { rows } = await pool().query<Turn>(
    "SELECT question, answer FROM movies.bot_requests WHERE id = $2 AND tg_id = $1 AND answer <> ''", [tgId, id]);
  return rows[0];
}

export interface Usage { hourCount: number; userTokens: number; userRequests: number; allTokens: number; resetsAt: Date }

export async function usage(tgId: number): Promise<Usage> {
  const { rows } = await pool().query<Usage>(
    `SELECT count(*) FILTER (WHERE tg_id = $1 AND ${COUNTED} AND created_at > now() - interval '1 hour')::int AS "hourCount",
            coalesce(sum(tokens_in + tokens_out) FILTER (WHERE tg_id = $1 AND created_at >= ${KYIV_MIDNIGHT}), 0)::int AS "userTokens",
            coalesce(sum(model_calls) FILTER (WHERE tg_id = $1 AND created_at >= ${KYIV_MIDNIGHT}), 0)::int AS "userRequests",
            coalesce(sum(tokens_in + tokens_out) FILTER (WHERE created_at >= ${KYIV_MIDNIGHT}), 0)::int AS "allTokens",
            ${NEXT_KYIV_MIDNIGHT} AS "resetsAt"
       FROM movies.bot_requests WHERE created_at > now() - interval '26 hours'`, [tgId]);
  return rows[0]!;
}

// ---------- films for the menu ----------
// Only indexed ones: the agent can answer questions about them.

export interface Film {
  id: number; title: string; release_year: number | null; genres: string[]; runtime_min: number | null; source_url: string;
  /** The beginning only. */
  plot: string;
  /** Similar films are found by the plot's vector, which only some films have. */
  has_similar: boolean;
}
const FILM = 'id, title, release_year, genres, runtime_min::float8 AS runtime_min, source_url, left(plot, 1600) AS plot, plot_embedding IS NOT NULL AS has_similar';

export async function filmById(id: number): Promise<Film | undefined> {
  if (!Number.isInteger(id) || id <= 0 || id > 2 ** 31 - 1) return undefined;
  const { rows } = await pool().query<Film>(`SELECT ${FILM} FROM movies.films WHERE id = $1`, [id]);
  return rows[0];
}

export async function filmsNamed(titles: string[]): Promise<Film[]> {
  if (!titles.length) return [];
  const { rows } = await pool().query<Film>(
    `SELECT ${FILM} FROM movies.films WHERE title = ANY($1) ORDER BY array_position($1, title), release_year`, [titles]);
  return rows;
}

export async function filmsByGenre(genre: string, offset: number, limit: number): Promise<{ films: Film[]; total: number }> {
  const where = 'genres @> ARRAY[$1]::text[] AND indexed_at IS NOT NULL';
  const { rows: [n] } = await pool().query<{ total: number }>(`SELECT count(*)::int AS total FROM movies.films WHERE ${where}`, [genre]);
  const { rows } = await pool().query<Film>(
    `SELECT ${FILM} FROM movies.films WHERE ${where} ORDER BY revenue DESC NULLS LAST, id OFFSET $2 LIMIT $3`, [genre, offset, limit]);
  return { films: rows, total: n!.total };
}

/**
 * Films with a similar plot and genres, from the vectors computed at indexing: no model, no tokens. Plots alone put
 * "A Goofy Movie" next to "Mad Max" (both are road trips). A shared genre counts more the rarer it is; the weight
 * 0.3 was chosen by comparing 0-0.3 on ten well-known films.
 */
export function similarFilms(id: number, limit = 6): Promise<Film[]> {
  // Compares with every indexed film (~0.5 s of work) and the answer never changes while the service runs: kept, so
  // that pressing the button many times costs one query.
  const key = `${id}:${limit}`;
  let found = similar.get(key);
  if (!found) {
    if (similar.size >= 500) similar.delete(similar.keys().next().value!);
    found = findSimilar(id, limit);
    similar.set(key, found);
    found.catch(() => similar.delete(key));
  }
  return found;
}
const similar = new Map<string, Promise<Film[]>>();

async function findSimilar(id: number, limit: number): Promise<Film[]> {
  const { rows } = await pool().query<Film>(
    `WITH weight AS (
       SELECT genre, ln((SELECT count(*) FROM movies.films WHERE indexed_at IS NOT NULL)::float8 / count(*)) AS w
         FROM movies.films, unnest(genres) AS genre WHERE indexed_at IS NOT NULL GROUP BY genre
     ), base AS (
       SELECT b.id, b.genres, b.plot_embedding,
              (SELECT coalesce(sum(w), 0) FROM weight WHERE genre = ANY(b.genres)) AS total
         FROM movies.films b WHERE b.id = $1
     ), best AS (
       SELECT f.id AS film_id, (f.plot_embedding <=> b.plot_embedding) - 0.3 * coalesce(s.shared / nullif(s.own + b.total - s.shared, 0), 0) AS score
         FROM movies.films f CROSS JOIN base b
         CROSS JOIN LATERAL (SELECT coalesce(sum(w) FILTER (WHERE genre = ANY(b.genres)), 0) AS shared, coalesce(sum(w), 0) AS own
                               FROM weight WHERE genre = ANY(f.genres)) s
        WHERE f.indexed_at IS NOT NULL AND f.plot_embedding IS NOT NULL AND f.id <> b.id
        ORDER BY score LIMIT $2
     )
     SELECT ${FILM} FROM best JOIN movies.films ON id = film_id ORDER BY score`, [id, limit]);
  return rows;
}

export async function randomFilm(): Promise<Film | undefined> {
  const { rows } = await pool().query<Film>(
    `SELECT ${FILM} FROM movies.films WHERE id = (SELECT id FROM movies.films WHERE indexed_at IS NOT NULL ORDER BY random() LIMIT 1)`);
  return rows[0];
}

// ---------- cache ----------

/** Same question regardless of case, spacing and punctuation. */
export const normalizeQuestion = (q: string) =>
  q.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export interface CacheHit { id: number; answer: string; films: string[]; distance: number }

export async function findCached(
  version: string, language: string, norm: string, embedding: number[] | undefined,
): Promise<CacheHit | undefined> {
  const exact = await pool().query<CacheHit>(
    `SELECT id::float8 AS id, answer, films, 0::float8 AS distance FROM movies.answer_cache
      WHERE agent_version = $1 AND language = $2 AND question_norm = $3`, [version, language, norm]);
  if (exact.rows[0]) return exact.rows[0];
  if (!embedding) return undefined;
  const near = await pool().query<CacheHit>(
    `SELECT id::float8 AS id, answer, films, (embedding <=> $3::vector)::float8 AS distance FROM movies.answer_cache
      WHERE agent_version = $1 AND language = $2 ORDER BY embedding <=> $3::vector LIMIT 1`,
    [version, language, toVectorLiteral(embedding)]);
  const hit = near.rows[0];
  return hit && hit.distance <= botConfig.cacheMaxDistance ? hit : undefined;
}

export async function touchCache(id: number): Promise<void> {
  await pool().query('UPDATE movies.answer_cache SET hits = hits + 1, last_hit_at = now() WHERE id = $1', [id]);
}

export async function saveCache(c: {
  version: string; language: string; norm: string; embedding: number[]; answer: string; films: string[];
}): Promise<number> {
  const { rows } = await pool().query<{ id: number }>(
    `INSERT INTO movies.answer_cache (agent_version, language, question_norm, embedding, answer, films)
     VALUES ($1, $2, $3, $4::vector, $5, $6)
     ON CONFLICT (agent_version, language, question_norm) DO UPDATE SET answer = EXCLUDED.answer, films = EXCLUDED.films
     RETURNING id::float8 AS id`,
    [c.version, c.language, c.norm, toVectorLiteral(c.embedding), c.answer, c.films]);
  return rows[0]!.id;
}

// ---------- stats ----------

export interface DayStats {
  users: number; pending: number; requests: number; answered: number; cached: number; refused: number; errors: number; tokens: number; modelCalls: number;
}

export async function todayStats(): Promise<DayStats> {
  const { rows } = await pool().query<DayStats>(
    `SELECT (SELECT count(*)::int FROM movies.bot_users WHERE status = 'approved') AS users,
            (SELECT count(*)::int FROM movies.bot_users WHERE status = 'pending') AS pending,
            count(*)::int AS requests,
            count(*) FILTER (WHERE outcome = 'answered')::int AS answered,
            count(*) FILTER (WHERE outcome = 'cached')::int AS cached,
            count(*) FILTER (WHERE outcome IN ('limited', 'budget'))::int AS refused,
            count(*) FILTER (WHERE outcome = 'error')::int AS errors,
            coalesce(sum(tokens_in + tokens_out), 0)::int AS tokens,
            coalesce(sum(model_calls), 0)::int AS "modelCalls"
       FROM movies.bot_requests WHERE created_at >= ${KYIV_MIDNIGHT}`);
  return rows[0]!;
}

