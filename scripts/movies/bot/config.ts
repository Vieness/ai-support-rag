// Movie bot settings. Secrets and budgets come from .env; the rest are fixed product rules.
import { env } from '../../lib/env.ts';

const num = (v: string | undefined, fallback: number) => (v && Number.isFinite(Number(v)) ? Number(v) : fallback);

export const botConfig = {
  /** Telegram user id of the admin: approves users, sees /stats. Unset = setup mode (bot tells people their id). */
  adminId: num(env.ADMIN_TELEGRAM_ID, 0) || undefined,
  /** Shared secret between n8n and this service (X-Api-Key header). */
  apiKey: env.MOVIE_AGENT_API_KEY,
  port: num(env.MOVIE_AGENT_PORT, 8787),

  /** All users together per day (Groq free tier also has its own daily cap; keep this below it). */
  dailyTokens: num(env.BOT_DAILY_TOKENS, 150_000),
  userDailyTokens: num(env.BOT_USER_DAILY_TOKENS, 30_000),
  /** Calls to the model per user and day: Groq's free tier allows 100 for everyone, a question takes 1-4. */
  userDailyRequests: num(env.BOT_USER_DAILY_REQUESTS, 30),
  /** The admin is warned when this share of Groq's daily requests is left. */
  lowRequestsShare: 0.2,
  /** A question is refused unless this many tokens are left: one agent run costs 2–8k. */
  reserveTokens: 8_000,

  /** A denied user may apply again after this long (a banned one never). */
  reapplyHours: 24,

  /** Messages and button presses per user, menus included: they cost no tokens, but they do load the database. */
  updatesPerMinute: num(env.BOT_UPDATES_PER_MINUTE, 30),
  /** New requests for access shown to the admin; the rest wait in /users. */
  applicationsPerHour: num(env.BOT_APPLICATIONS_PER_HOUR, 10),

  minIntervalSec: 15,
  perHour: 10,
  maxQuestionChars: 300,
  /** Conversation memory: this many last questions with answers, not older than this. Each costs ~150 tokens per step. */
  memoryTurns: 3,
  memoryMinutes: 30,
  /** Questions waiting for the agent; beyond this the bot says it is busy. */
  maxQueue: 5,
  /** One agent run, waiting for Groq's per-minute limit included. It frees the queue; n8n itself waits 300 s. */
  answerTimeoutSec: 150,
  /** A request marked busy longer than this is considered lost (n8n never asked for the answer). */
  busyTimeoutSec: 300,

  /**
   * Cosine distance between question embeddings that still counts as the same question. Measured with bge-m3:
   * rephrasings 0.019-0.033, closest different question 0.088 ("villain" vs "hero" in the same film).
   */
  cacheMaxDistance: num(env.BOT_CACHE_MAX_DISTANCE, 0.04),
  timeZone: 'Europe/Kyiv',
} as const;
