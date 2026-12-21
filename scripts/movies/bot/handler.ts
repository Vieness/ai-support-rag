// Telegram update -> what the bot should do. n8n forwards every update here and executes the returned actions,
// so all rules (access, limits, budget, cache) live in one testable place.
//
// A question that passes every check is not answered right away: the reply carries a job id, n8n shows
// "typing…" and then calls /ask with that id. Everything else is answered immediately.
import { randomUUID } from 'node:crypto';
import type { AgentStep } from '../agent-core.ts';
import { RateLimitError, requestQuota, type RequestQuota } from '../lib/llm.ts';
import { answerLanguage } from '../lib/language.ts';
import { botConfig } from './config.ts';
import { dependsOnContext } from './context.ts';
import { sendToAdmin, shouldTell, shouldTellLimit, shouldTellTokens, telegramApi } from './alerts.ts';
import { createLimiter } from './flood.ts';
import { log } from './log.ts';
import { answerButtons, buttonQuestion, commandSection, render, type Button, type Screen, type Viewer } from './menu.ts';
import { classify } from './problems.ts';
import * as store from './store.ts';
import { answerToHtml, escapeHtml, texts } from './texts.ts';

// ---------- what n8n executes ----------

export type Action =
  | { kind: 'text'; chat_id: number; text: string }
  /** With buttons; executed by screens.ts, not n8n. `message_id`: redraw that message. */
  | { kind: 'screen'; chat_id: number; text: string; rows: Button[][]; message_id?: number }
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
  /** Calls to the model. */
  steps?: number;
}

export type Progress = AgentStep | { kind: 'queue' };
/** A temporary message that shows what is happening until the answer comes. */
export interface StatusLine { show: (text: string) => void; stop: () => Promise<void> }

export interface Deps {
  runAgent: (question: string, earlier: store.Turn[], onStep: (step: AgentStep) => void) => Promise<AgentResult>;
  /** A question from a button under a film: the film is known, so no search is needed. */
  aboutFilm: (filmId: number, question: string, focus: string, onStep: (step: AgentStep) => void) => Promise<AgentResult>;
  statusLine?: (chatId: number) => StatusLine;
  quota?: () => RequestQuota | undefined;
  embed: (text: string) => Promise<number[]>;
  agentVersion: string;
}

interface Job { tgId: number; chatId: number; question: string; norm: string; language: string; embedding: number[]; earlier: store.Turn[]; cacheable: boolean; film?: AboutFilm; created: number }
interface AboutFilm { id: number; focus: string }
const jobs = new Map<string, Job>();
const JOB_TTL_MS = 10 * 60_000;

const text = (chat_id: number, t: string): Action => ({ kind: 'text', chat_id, text: t });
const screen = (chat_id: number, s: Screen, message_id?: number): Action =>
  ({ kind: 'screen', chat_id, ...s, ...(message_id !== undefined && { message_id }) });
/** The first message of a user who has just been given access. */
const welcome = async (tgId: number): Promise<Action> =>
  screen(tgId, { ...(await render('menu', { tgId, isAdmin: false })), text: texts.approved });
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

const updates = createLimiter(botConfig.updatesPerMinute, 60_000);
const applications = createLimiter(botConfig.applicationsPerHour, 3600_000);

/** A new request for access. The admin sees a limited number an hour: many fake accounts could bury the chat. */
function application(from: TgUser): Action[] {
  const adminId = botConfig.adminId!;
  const verdict = applications.hit('all');
  if (verdict === 'ok') {
    return [{
      kind: 'approval', chat_id: adminId, text: texts.approvalRequest(fullName(from), from.username, from.id),
      approve_data: `approve:${from.id}`, deny_data: `deny:${from.id}`,
    }];
  }
  if (verdict === 'over') return [];
  log('WARN', 'access', `more than ${botConfig.applicationsPerHour} requests for access in an hour, the rest are only in /users`);
  return [text(adminId, texts.manyApplications)];
}

/** Warns before Groq's daily requests run out. */
function lowRequests(quota: RequestQuota | undefined): Action[] {
  if (!quota || quota.left > quota.limit * botConfig.lowRequestsShare || !shouldTellLimit('requests_low')) return [];
  log('WARN', 'limits', `Groq requests are running out: ${quota.left} of ${quota.limit} a day left`);
  return botConfig.adminId ? [text(botConfig.adminId, texts.requestsLow(quota.left, quota.limit))] : [];
}

/** Tokens or requests ran out: the user learns until when; the admin hears about each such period once. */
function outOfTokens(chatId: number, tgId: number, until: Date, source: store.LimitSource): Action[] {
  if (source === 'requests') {
    const actions = [text(chatId, texts.globalRequests(until))];
    if (botConfig.adminId && tgId !== botConfig.adminId && shouldTellLimit('requests_out')) actions.push(text(botConfig.adminId, texts.requestsOut(until)));
    return actions;
  }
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
  const sender = (update.message ?? update.callback_query)?.from;
  if (sender && sender.id !== botConfig.adminId) {
    const verdict = updates.hit(sender.id); // before anything touches the database
    if (verdict === 'first_over') log('WARN', 'flood', `user ${sender.id}: more than ${botConfig.updatesPerMinute} actions a minute`);
    if (verdict !== 'ok') {
      // A press must be answered, or its button keeps spinning.
      if (update.callback_query) return { actions: [{ kind: 'answer_callback', callback_query_id: update.callback_query.id, text: texts.tooMany }] };
      return { actions: verdict === 'first_over' && update.message?.chat.type === 'private' ? [text(update.message.chat.id, texts.tooMany)] : [] };
    }
  }
  if (update.callback_query) return handleCallback(update.callback_query, deps);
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
          text(chatId, texts.requestSent), ...application(from),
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
  const viewer: Viewer = { tgId: from.id, isAdmin };
  if (/^\/start\b/.test(question)) {
    await store.forgetConversation(from.id);
    return { actions: [screen(chatId, await render('menu', viewer))] };
  }
  const section = commandSection(question, viewer);
  if (section) return { actions: [screen(chatId, await render(section, viewer))] };
  if (question.startsWith('/')) {
    if (!isAdmin) return { actions: [screen(chatId, await render('help', viewer))] };
    const { reply, approved } = await adminCommand(question, from.id);
    return { actions: [text(chatId, reply), ...(approved ? [await welcome(approved)] : [])] };
  }
  return askAgent(question, chatId, viewer, deps);
}

/** Limits, cache, then the queue. `question` was typed, or comes from a button about `film`. */
async function askAgent(question: string, chatId: number, { tgId, isAdmin }: Viewer, deps: Deps, film?: AboutFilm): Promise<UpdateResult> {
  if (question.length > botConfig.maxQuestionChars) return { actions: [text(chatId, texts.tooLong(question.length))] };

  const gate = await store.acquire(tgId, { exempt: isAdmin });
  if (!gate.ok) {
    if (!('until' in gate)) return { actions: gate.reason === 'busy' ? [text(chatId, texts.busy)] : [] };
    await store.logRequest({ tgId, question, outcome: /tokens|requests/.test(gate.reason) ? 'budget' : 'limited' });
    if (gate.reason === 'global_tokens') return { actions: outOfTokens(chatId, tgId, gate.until, gate.source) };
    const reply = { too_soon: texts.tooSoon, hour_limit: texts.hourLimit, user_tokens: texts.userTokens, user_requests: texts.userRequests }[gate.reason];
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
      await store.logRequest({ tgId, question, outcome: 'error', error: (e as Error).message });
      await store.release(tgId);
      return { actions: failed('embedding', e, chatId, tgId) };
    }
    // With no earlier questions there is nothing to depend on: the agent sees exactly the cached words.
    const earlier = await store.recentTurns(tgId);
    const independent = film || !earlier.length || !dependsOnContext(question);
    const hit = independent ? await store.findCached(deps.agentVersion, language, norm, embedding) : undefined;
    if (hit) {
      await store.touchCache(hit.id);
      await store.logRequest({ tgId, question, outcome: 'cached', answer: hit.answer, cacheId: hit.id, ms: 0 });
      await store.release(tgId);
      return { actions: [await answerScreen(chatId, hit.answer, hit.films)] };
    }
    // Accepted questions not yet picked up by /ask count too, or many users could pass at once.
    if (queue.size() + jobs.size >= botConfig.maxQueue) {
      await store.release(tgId);
      return { actions: [text(chatId, texts.queueFull)] };
    }
    const id = randomUUID();
    jobs.set(id, { tgId, chatId, question, norm, language, embedding, earlier, cacheable: !!film || !earlier.length, film, created: Date.now() });
    return { actions: [], job: { id, chat_id: chatId } };
  } catch (e) {
    await store.release(tgId).catch(() => {});
    throw e;
  }
}

/** The buttons are an extra: without them the answer must still arrive. */
async function answerScreen(chatId: number, answer: string, films: string[]): Promise<Action> {
  const rows = await answerButtons(answer, films).catch((e: Error) => {
    log('WARN', 'menu', `answer sent without buttons: ${e.message}`);
    return [];
  });
  return screen(chatId, { text: answerToHtml(answer), rows });
}

/** Runs a queued question through the agent (one at a time) and returns the reply. */
export async function answerJob(jobId: string, deps: Deps): Promise<UpdateResult> {
  for (const [id, j] of jobs) if (Date.now() - j.created > JOB_TTL_MS) jobs.delete(id);
  const job = jobs.get(jobId);
  if (!job) return { actions: [] };
  jobs.delete(jobId);

  const t0 = Date.now();
  const status = deps.statusLine?.(job.chatId);
  const progress = (p: Progress) => status?.show(texts.progress(p));
  try {
    if (queue.size()) progress({ kind: 'queue' });
    const { film } = job;
    const run = () => (film ? deps.aboutFilm(film.id, job.question, film.focus, progress) : deps.runAgent(job.question, job.earlier, progress));
    const r = await queue.run(() => withDeadline(run(), botConfig.answerTimeoutSec));
    const ms = Date.now() - t0;
    let cacheId: number | undefined;
    // Cache only answers that came from the database (a tool was used) and owe nothing to a conversation.
    if (r.answer && r.toolCalls.length && job.cacheable) {
      cacheId = await store.saveCache({
        version: deps.agentVersion, language: job.language, norm: job.norm, embedding: job.embedding, answer: r.answer, films: r.citedFilms,
      });
    }
    if (!r.answer) throw new Error('the agent returned an empty answer');
    await store.logRequest({
      tgId: job.tgId, question: job.question, outcome: 'answered', answer: r.answer,
      tokensIn: r.usage.input, tokensOut: r.usage.output, modelCalls: r.steps, ms, cacheId,
    });
    return { actions: [await answerScreen(job.chatId, r.answer, r.citedFilms), ...lowRequests((deps.quota ?? requestQuota)())] };
  } catch (e) {
    const ms = Date.now() - t0;
    if (e instanceof RateLimitError) {
      // Groq names the moment when ONE request is free; a question can need several, so wait for three.
      const source = e.limit === 'requests' ? 'requests' : 'groq';
      const until = new Date(Date.now() + e.retryAfterSec * (source === 'requests' ? 3 : 1) * 1000);
      if (source === 'requests') log('WARN', 'limits', `LIMIT REACHED: Groq requests per day are used up, questions are refused until ${until.toISOString()}`);
      await store.setGroqBlockedUntil(until, source);
      await store.logRequest({ tgId: job.tgId, question: job.question, outcome: 'budget', ms, error: e.message });
      return { actions: outOfTokens(job.chatId, job.tgId, until, source) };
    }
    // The database may be what failed: that must not hide the original error.
    await store.logRequest({ tgId: job.tgId, question: job.question, outcome: 'error', ms, error: (e as Error).message }).catch(() => {});
    return { actions: failed('agent', e, job.chatId, job.tgId) };
  } finally {
    await status?.stop(); // before the answer is sent, or the status could appear after it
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

async function handleCallback(cb: NonNullable<TgUpdate['callback_query']>, deps: Deps): Promise<UpdateResult> {
  const toast = (t: string): Action => ({ kind: 'answer_callback', callback_query_id: cb.id, text: t });
  const isAdmin = cb.from.id === botConfig.adminId;
  const [kind, name = '', ...args] = (cb.data ?? '').split(':');
  if (kind === 'm' || kind === 'n' || kind === 'q') {
    // Access is checked on every press: buttons stay in the chat after a ban.
    if (!isAdmin && (await store.getUser(cb.from.id))?.status !== 'approved') return { actions: [toast(texts.noAccess)] };
    if (cb.message?.chat.type !== 'private') return { actions: [toast('')] };
    const chatId = cb.message.chat.id;
    const viewer: Viewer = { tgId: cb.from.id, isAdmin };
    if (kind === 'q' && name === 'like') { // a button from before v0.6: this question went to the agent then
      return { actions: [toast(''), screen(chatId, await render('similar', viewer, args))] };
    }
    if (kind === 'q') {
      const asked = await buttonQuestion(name, Number(args[0]));
      if (!asked) return { actions: [toast(texts.oldButton)] };
      const result = await askAgent(asked.question, chatId, viewer, deps, asked.film);
      return { ...result, actions: [toast(result.job ? texts.thinking : ''), ...result.actions] };
    }
    return { actions: [toast(''), screen(chatId, await render(name, viewer, args), kind === 'm' ? cb.message.message_id : undefined)] };
  }
  if (!isAdmin) return { actions: [toast(texts.notAllowed)] };
  return { actions: await decide(cb) };
}

/** The admin pressed "approve" or "deny" under a request for access. */
async function decide(cb: NonNullable<TgUpdate['callback_query']>): Promise<Action[]> {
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
  if (user) actions.push(approve ? await welcome(target) : text(target, texts.denied));
  return actions;
}

/** `approved`: the user to tell that access is open. */
async function adminCommand(cmd: string, adminId: number): Promise<{ reply: string; approved?: number }> {
  // "/approve_123" is the tappable form of "/approve 123": Telegram makes a link of a command without spaces.
  const [name, arg] = cmd.split(/[\s_]+/);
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
