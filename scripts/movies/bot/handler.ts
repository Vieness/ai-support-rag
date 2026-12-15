// Telegram update -> what the bot should do. n8n forwards every update here and executes the returned actions,
// so all rules (access, limits, budget, cache) live in one testable place.
//
// A question that passes every check is not answered right away: the reply carries a job id, n8n shows
// "typing…" and then calls /ask with that id. Everything else is answered immediately.
import { randomUUID } from 'node:crypto';
import { RateLimitError } from '../lib/llm.ts';
import { answerLanguage } from '../lib/language.ts';
import { botConfig } from './config.ts';
import { sendToAdmin, shouldTell, shouldTellTokens, telegramApi } from './alerts.ts';
import { log, recentProblems } from './log.ts';
import { classify } from './problems.ts';
import * as store from './store.ts';
import { answerToHtml, escapeHtml, texts } from './texts.ts';

// ---------- what n8n executes ----------

export type Action =
  | { kind: 'text'; chat_id: number; text: string }
  | { kind: 'approval'; chat_id: number; text: string; approve_data: string; deny_data: string }
  | { kind: 'answer_callback'; callback_query_id: string; text: string }
  | { kind: 'edit'; chat_id: number; message_id: number; text: string };

export interface UpdateResult { actions: Action[]; job?: { id: string; chat_id: number } }

// ---------- the parts of a Telegram update we read ----------

interface TgUser { id: number; is_bot?: boolean; username?: string; first_name?: string; last_name?: string }
interface TgMessage { message_id: number; chat: { id: number; type: string }; from?: TgUser; text?: string }
export interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
}

// ---------- dependencies (replaced in tests) ----------

export interface AgentResult {
  answer: string;
  usage: { input: number; output: number };
  toolCalls: unknown[];
  citedFilms: string[];
}

export interface Deps {
  runAgent: (question: string) => Promise<AgentResult>;
  embed: (text: string) => Promise<number[]>;
  agentVersion: string;
}

interface Job { tgId: number; chatId: number; question: string; norm: string; language: string; embedding: number[]; created: number }
const jobs = new Map<string, Job>();
const JOB_TTL_MS = 10 * 60_000;

const text = (chat_id: number, t: string): Action => ({ kind: 'text', chat_id, text: t });
const fullName = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);

/** Logs the failure and builds the replies: the user learns which service is down, the admin also why and what to do. */
function failed(stage: string, e: unknown, chatId: number, tgId: number): Action[] {
  const message = e instanceof Error ? e.message : String(e);
  const problem = classify(e);
  log('ERROR', stage, `[${problem}] user ${tgId}: ${message}`);
  const actions = [text(chatId, texts.problem(problem))];
  if (botConfig.adminId && shouldTell(problem)) {
    actions.push(text(botConfig.adminId, texts.servicesDown([{ id: problem, detail: message }])));
  }
  return actions;
}

/** Tokens ran out: the user learns until when; the admin hears about each such period once. */
function outOfTokens(chatId: number, tgId: number, until: Date, source: 'budget' | 'groq'): Action[] {
  const actions = [text(chatId, texts.globalTokens(until))];
  if (botConfig.adminId && shouldTellTokens(until)) {
    log('WARN', 'tokens', `${source === 'budget' ? 'daily budget used up' : 'Groq limit reached'}, available again ${until.toISOString()}`);
    if (tgId !== botConfig.adminId) actions.push(text(botConfig.adminId, texts.tokensReport(until, source)));
  }
  return actions;
}

/** Same as processUpdate, but a failure becomes a reply instead of silence. */
export async function handleUpdate(update: TgUpdate, deps: Deps): Promise<UpdateResult> {
  try {
    return await processUpdate(update, deps);
  } catch (e) {
    const from = update.message?.from ?? update.callback_query?.from;
    // Private chats have the same id as the user.
    if (!from || from.is_bot) throw e;
    return { actions: failed('update', e, from.id, from.id) };
  }
}

async function processUpdate(update: TgUpdate, deps: Deps): Promise<UpdateResult> {
  if (update.callback_query) return { actions: await handleCallback(update.callback_query) };
  const msg = update.message;
  // Private chats with a real person only: groups, channels and other bots are ignored without a word.
  if (!msg?.from || msg.from.is_bot || msg.chat.type !== 'private') return { actions: [] };
  const from = msg.from;
  const chatId = msg.chat.id;

  if (!botConfig.adminId) return { actions: [text(chatId, texts.setup(from.id))] };

  const isAdmin = from.id === botConfig.adminId;
  const { user, created } = await store.upsertUser(from.id, from.username, from.first_name, isAdmin ? 'approved' : 'pending');
  if (isAdmin && user.status !== 'approved') await store.setStatus(from.id, 'approved', from.id);

  if (!isAdmin && user.status !== 'approved') {
    let applies = created;
    if (user.status === 'denied' && /^\/start\b/.test(msg.text ?? '')) {
      const allowedAt = await store.reapply(from.id);
      applies = !allowedAt;
      if (allowedAt && !user.reminded) {
        await store.markReminded(from.id); // say it once, then stay silent
        return { actions: [text(chatId, texts.deniedUntil(allowedAt))] };
      }
    }
    if (applies) {
      return {
        actions: [
          text(chatId, texts.requestSent),
          {
            kind: 'approval', chat_id: botConfig.adminId, text: texts.approvalRequest(fullName(from), from.username, from.id),
            approve_data: `approve:${from.id}`, deny_data: `deny:${from.id}`,
          },
        ],
      };
    }
    if (user.status === 'pending' && !user.reminded) {
      await store.markReminded(from.id);
      return { actions: [text(chatId, texts.stillPending)] };
    }
    return { actions: [] }; // pending (already reminded), denied, banned: no reply, no cost
  }

  const question = (msg.text ?? '').trim();
  if (!question) return { actions: [text(chatId, texts.textOnly)] };
  if (/^\/(start|help)\b/.test(question)) return { actions: [text(chatId, texts.help)] };
  if (question.startsWith('/')) {
    if (!isAdmin) return { actions: [text(chatId, texts.help)] };
    const { reply, approved } = await adminCommand(question, from.id);
    return { actions: [text(chatId, reply), ...(approved ? [text(approved, texts.approved)] : [])] };
  }
  if (question.length > botConfig.maxQuestionChars) return { actions: [text(chatId, texts.tooLong)] };

  const gate = await store.acquire(from.id, { exempt: isAdmin });
  if (!gate.ok) {
    if (!('until' in gate)) return { actions: gate.reason === 'busy' ? [text(chatId, texts.busy)] : [] };
    await store.logRequest({ tgId: from.id, question, outcome: gate.reason.endsWith('tokens') ? 'budget' : 'limited' });
    if (gate.reason === 'global_tokens') return { actions: outOfTokens(chatId, from.id, gate.until, gate.source) };
    const reply = { too_soon: texts.tooSoon, hour_limit: texts.hourLimit, user_tokens: texts.userTokens }[gate.reason];
    return { actions: [text(chatId, reply(gate.until))] };
  }

  // From here the user is marked busy: every path must release it (or hand it to /ask, which does).
  try {
    const language = answerLanguage(question);
    const norm = store.normalizeQuestion(question);
    let embedding: number[];
    try {
      embedding = await deps.embed(question);
    } catch (e) {
      await store.logRequest({ tgId: from.id, question, outcome: 'error', error: (e as Error).message });
      await store.release(from.id);
      return { actions: failed('embedding', e, chatId, from.id) };
    }
    const hit = await store.findCached(deps.agentVersion, language, norm, embedding);
    if (hit) {
      await store.touchCache(hit.id);
      await store.logRequest({ tgId: from.id, question, outcome: 'cached', answer: hit.answer, cacheId: hit.id, ms: 0 });
      await store.release(from.id);
      return { actions: [text(chatId, answerToHtml(hit.answer))] };
    }
    // Accepted questions not yet picked up by /ask count too, or many users could pass at once.
    if (queue.size() + jobs.size >= botConfig.maxQueue) {
      await store.release(from.id);
      return { actions: [text(chatId, texts.queueFull)] };
    }
    const id = randomUUID();
    jobs.set(id, { tgId: from.id, chatId, question, norm, language, embedding, created: Date.now() });
    return { actions: [], job: { id, chat_id: chatId } };
  } catch (e) {
    await store.release(from.id).catch(() => {});
    throw e;
  }
}

/** Runs a queued question through the agent (one at a time) and returns the reply. */
export async function answerJob(jobId: string, deps: Deps): Promise<UpdateResult> {
  for (const [id, j] of jobs) if (Date.now() - j.created > JOB_TTL_MS) jobs.delete(id);
  const job = jobs.get(jobId);
  if (!job) return { actions: [] };
  jobs.delete(jobId);

  const t0 = Date.now();
  try {
    const r = await queue.run(() => withDeadline(deps.runAgent(job.question), botConfig.answerTimeoutSec));
    const ms = Date.now() - t0;
    let cacheId: number | undefined;
    // Cache only answers that came from the database (a tool was used).
    if (r.answer && r.toolCalls.length) {
      cacheId = await store.saveCache({
        version: deps.agentVersion, language: job.language, norm: job.norm, embedding: job.embedding, answer: r.answer, films: r.citedFilms,
      });
    }
    if (!r.answer) throw new Error('the agent returned an empty answer');
    await store.logRequest({
      tgId: job.tgId, question: job.question, outcome: 'answered', answer: r.answer,
      tokensIn: r.usage.input, tokensOut: r.usage.output, ms, cacheId,
    });
    return { actions: [text(job.chatId, answerToHtml(r.answer))] };
  } catch (e) {
    const ms = Date.now() - t0;
    if (e instanceof RateLimitError) {
      const until = new Date(Date.now() + e.retryAfterSec * 1000);
      await store.setGroqBlockedUntil(until);
      await store.logRequest({ tgId: job.tgId, question: job.question, outcome: 'budget', ms, error: e.message });
      return { actions: outOfTokens(job.chatId, job.tgId, until, 'groq') };
    }
    // The database may be what failed: that must not hide the original error.
    await store.logRequest({ tgId: job.tgId, question: job.question, outcome: 'error', ms, error: (e as Error).message }).catch(() => {});
    return { actions: failed('agent', e, job.chatId, job.tgId) };
  } finally {
    await store.release(job.tgId).catch(() => {}); // if it fails, the mark expires after busyTimeoutSec
  }
}

/** The run itself cannot be cancelled, but the queue must move on. */
async function withDeadline<T>(run: Promise<T>, sec: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Groq did not answer in ${sec} s`)), sec * 1000);
  });
  return Promise.race([run, deadline]).finally(() => clearTimeout(timer));
}

const plainText = (html: string) =>
  html.replace(/<[^>]*>?/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** n8n reports a reply Telegram refused. Usually it is the formatting, so it is sent once more as plain text. */
export async function undelivered(
  r: { chat_id?: unknown; text?: unknown; error?: unknown }, send: typeof telegramApi = telegramApi, tellAdmin = sendToAdmin,
): Promise<'resent' | 'blocked' | 'failed'> {
  const error = String(r.error ?? 'unknown error');
  if (/blocked by the user|user is deactivated/i.test(error)) {
    log('INFO', 'delivery', `user ${r.chat_id} has blocked the bot`);
    return 'blocked';
  }
  try {
    await send('sendMessage', { chat_id: r.chat_id, text: plainText(String(r.text ?? '')) });
    log('WARN', 'delivery', `reply to ${r.chat_id} refused (${error}); sent as plain text`);
    return 'resent';
  } catch (e) {
    const detail = `reply to ${r.chat_id} not delivered: ${error}; plain text: ${(e as Error).message}`;
    log('ERROR', 'delivery', detail);
    if (shouldTell('delivery')) await tellAdmin(texts.servicesDown([{ id: 'delivery', detail }]));
    return 'failed';
  }
}

async function handleCallback(cb: NonNullable<TgUpdate['callback_query']>): Promise<Action[]> {
  if (cb.from.id !== botConfig.adminId) return [{ kind: 'answer_callback', callback_query_id: cb.id, text: texts.notAllowed }];
  const m = cb.data?.match(/^(approve|deny):(\d+)$/);
  if (!m) return [{ kind: 'answer_callback', callback_query_id: cb.id, text: '' }];
  const approve = m[1] === 'approve';
  const target = Number(m[2]);
  const user = await store.setStatus(target, approve ? 'approved' : 'denied', cb.from.id);
  const verdict = !user ? 'Користувача не знайдено.' : approve ? '✅ Схвалено' : '❌ Відхилено';
  const undo = user && !approve ? `\nПередумали? /approve_${target}` : '';
  const actions: Action[] = [{ kind: 'answer_callback', callback_query_id: cb.id, text: verdict }];
  if (cb.message?.text) {
    actions.push({ kind: 'edit', chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: texts.decided(escapeHtml(cb.message.text), verdict + undo) });
  }
  if (user) actions.push(text(target, approve ? texts.approved : texts.denied));
  return actions;
}

/** `approved`: the user to tell that access is open. */
async function adminCommand(cmd: string, adminId: number): Promise<{ reply: string; approved?: number }> {
  // "/approve_123" is the tappable form of "/approve 123": Telegram makes a link of a command without spaces.
  const [name, arg] = cmd.split(/[\s_]+/);
  if (name === '/users') return { reply: texts.userList(await store.listUsers(), adminId) };
  if (name === '/stats') {
    const s = await store.todayStats();
    const left = Math.max(0, botConfig.dailyTokens - s.tokens);
    const asked = s.answered + s.cached;
    return { reply: [
      '<b>Сьогодні</b>',
      `Користувачів зі доступом: ${s.users}, заявок у черзі: ${s.pending}`,
      `Питань: ${s.requests} (відповідей агента ${s.answered}, з кешу ${s.cached}, відмов ${s.refused}, помилок ${s.errors})`,
      `Кеш: ${asked ? Math.round((100 * s.cached) / asked) : 0}% відповідей`,
      `Токени: ${s.tokens.toLocaleString('uk-UA')} з ${botConfig.dailyTokens.toLocaleString('uk-UA')} (лишилось ${left.toLocaleString('uk-UA')})`,
    ].join('\n') };
  }
  if (name === '/errors') return { reply: texts.errorList(recentProblems()) };
  const status = ({ '/ban': 'banned', '/unban': 'approved', '/approve': 'approved' } as const)[name as '/ban' | '/unban' | '/approve'];
  const target = Number(arg);
  if (!status || !Number.isInteger(target) || target <= 0) return { reply: texts.adminOnlyCommands };
  if (target === adminId) return { reply: 'Себе змінити не можна.' };
  const user = await store.setStatus(target, status, adminId);
  if (!user) return { reply: `Користувача ${target} немає в базі.` };
  return { reply: `Готово: ${target} → ${status}`, ...(status === 'approved' && { approved: target }) };
}

// ---------- one agent run at a time ----------

const queue = (() => {
  let tail: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  return {
    size: () => waiting,
    run<T>(fn: () => Promise<T>): Promise<T> {
      waiting++;
      const p = tail.then(fn, fn).finally(() => { waiting--; });
      tail = p.catch(() => {});
      return p;
    },
  };
})();
