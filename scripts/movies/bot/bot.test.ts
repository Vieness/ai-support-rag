// Bot rules against the real database, with the agent and embeddings replaced by fakes (no Groq tokens).
// Test users have ids 990000000001+ and are deleted afterwards.  Run: npm run bot:test
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ADMIN = 990_000_000_001;
const ALICE = 990_000_000_002;
const BOB = 990_000_000_003;
process.env.ADMIN_TELEGRAM_ID = String(ADMIN);
process.env.BOT_DAILY_TOKENS = '150000';
process.env.BOT_USER_DAILY_TOKENS = '30000';
process.env.BOT_UPDATES_PER_MINUTE = '300'; // the menu test presses every button
process.env.BOT_LOG_DIR = mkdtempSync(join(tmpdir(), 'bot-log-'));

const { db, closeDb } = await import('../../lib/db.ts');
const { RateLimitError } = await import('../lib/llm.ts');
const { handleUpdate, answerJob, undelivered } = await import('./handler.ts');
const { classify } = await import('./problems.ts');
const { recentProblems } = await import('./log.ts');
const { checkBackup, createMonitor } = await import('./monitor.ts');
const { plainSpaces } = await import('../agent-core.ts');
const { deliverScreens, statusLine } = await import('./screens.ts');
const { createLimiter } = await import('./flood.ts');
const { dependsOnContext } = await import('./context.ts');
const { answerToHtml, availableAt, duration, texts } = await import('./texts.ts');
type Deps = import('./handler.ts').Deps;
type AgentResult = import('./handler.ts').AgentResult;

const VERSION = `test-${process.pid}`;
const owner = () => db('support_owner');

// Fake embeddings: a fixed vector per "meaning", so paraphrases can be made identical or different on purpose.
function vec(seed: number): number[] {
  let x = seed >>> 0; // a small random generator: different seeds give nearly orthogonal vectors
  const v = Array.from({ length: 1024 }, () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}
const meaning: Record<string, number> = {};
const textSeed = (t: string) => [...t].reduce((h, c) => Math.imul(h, 31) + c.codePointAt(0)!, 7);
let agentCalls = 0;
let filmCalls = 0;
let lastEarlier: string[] = [];
let agentImpl: (q: string) => Promise<AgentResult> = async (q) => ({
  answer: `**Titanic** (1997) — answer to: ${q}`, usage: { input: 1500, output: 200 }, toolCalls: [{}], citedFilms: ['Titanic'],
});
const deps: Deps = {
  runAgent: (q, earlier) => { agentCalls++; lastEarlier = earlier.map((t) => t.question); return agentImpl(q); },
  aboutFilm: (_, q) => { filmCalls++; return agentImpl(q); },
  embed: async (t) => vec(meaning[t] ?? textSeed(t)),
  agentVersion: VERSION,
};

let updateId = 1;
const msg = (from: number, text: string, chatType = 'private') => ({
  update_id: updateId++,
  message: { message_id: updateId, chat: { id: from, type: chatType }, from: { id: from, first_name: `User${from % 1000}` }, text },
});
const press = (from: number, data: string) => ({
  update_id: updateId++,
  callback_query: { id: `cb${updateId}`, from: { id: from }, data, message: { message_id: 77, chat: { id: from, type: 'private' }, text: 'Нова заявка' } },
});

async function cleanup(): Promise<void> {
  await owner().query('DELETE FROM movies.bot_users WHERE tg_id BETWEEN 990000000001 AND 990000000099');
  await owner().query("DELETE FROM movies.answer_cache WHERE agent_version LIKE 'test-%'");
  await owner().query("DELETE FROM movies.bot_state WHERE key LIKE 'groq_blocked%'");
}
/** Moves a user's history back in time, as if the questions were asked earlier. */
const age = (tgId: number, interval: string) =>
  owner().query(`UPDATE movies.bot_requests SET created_at = created_at - $2::interval WHERE tg_id = $1`, [tgId, interval]);

/** Asks as an approved user; returns the reply text (running the agent when the question was accepted). */
async function ask(tgId: number, q: string): Promise<{ text: string; viaAgent: boolean }> {
  const r = await handleUpdate(msg(tgId, q), deps);
  if (r.job) {
    const a = await answerJob(r.job.id, deps);
    return { text: a.actions.map((x) => ('text' in x ? x.text : '')).join('\n'), viaAgent: true };
  }
  return { text: r.actions.map((x) => ('text' in x ? x.text : '')).join('\n'), viaAgent: false };
}

before(cleanup);
after(async () => { await cleanup(); await closeDb(); rmSync(process.env.BOT_LOG_DIR!, { recursive: true }); });

describe('access', () => {
  test('ignores groups and bots, private chats only', async () => {
    assert.deepEqual((await handleUpdate(msg(ALICE, 'hi', 'group'), deps)).actions, []);
    const fromBot = msg(ALICE, 'hi');
    (fromBot.message.from as { is_bot?: boolean }).is_bot = true;
    assert.deepEqual((await handleUpdate(fromBot, deps)).actions, []);
  });

  test('new user -> request to admin; reminded once; then silence; never reaches the agent', async () => {
    const first = await handleUpdate(msg(ALICE, '/start'), deps);
    assert.equal(first.actions.length, 2);
    assert.match((first.actions[0] as { text: string }).text, /заявку надіслано/);
    const approval = first.actions[1]!;
    assert.equal(approval.kind, 'approval');
    assert.equal((approval as { chat_id: number }).chat_id, ADMIN);
    assert.equal((approval as { approve_data: string }).approve_data, `approve:${ALICE}`);

    const second = await handleUpdate(msg(ALICE, 'фільм про корабель'), deps);
    assert.match((second.actions[0] as { text: string }).text, /на розгляді/);
    const third = await handleUpdate(msg(ALICE, 'фільм про корабель'), deps);
    assert.deepEqual(third.actions, []);
    assert.equal(agentCalls, 0);
  });

  test('only the admin can approve', async () => {
    const r = await handleUpdate(press(BOB, `approve:${ALICE}`), deps);
    assert.equal(r.actions[0]!.kind, 'answer_callback');
    assert.match((r.actions[0] as { text: string }).text, /лише адміну/);
  });

  test('admin approves: callback answered, request edited, user notified', async () => {
    const r = await handleUpdate(press(ADMIN, `approve:${ALICE}`), deps);
    assert.deepEqual(r.actions.map((a) => a.kind), ['answer_callback', 'edit', 'screen']);
    assert.equal((r.actions[2] as { chat_id: number }).chat_id, ALICE);
    assert.match((r.actions[2] as { text: string }).text, /Доступ відкрито/);
  });
});

describe('denied users', () => {
  const textOf = (a: unknown) => (a as { text: string }).text;
  const CAROL = 990_000_000_004;

  test('told once when to apply again; after 24 h /start sends a new request; the admin can change their mind', async () => {
    await handleUpdate(msg(CAROL, '/start'), deps);
    const denied = await handleUpdate(press(ADMIN, `deny:${CAROL}`), deps);
    assert.match(textOf(denied.actions[1]), new RegExp(`/approve_${CAROL}`));

    assert.match(textOf((await handleUpdate(msg(CAROL, '/start'), deps)).actions[0]), /Подати нову можна/);
    assert.deepEqual((await handleUpdate(msg(CAROL, '/start'), deps)).actions, []);

    await owner().query("UPDATE movies.bot_users SET decided_at = decided_at - interval '25 hours' WHERE tg_id = $1", [CAROL]);
    assert.deepEqual((await handleUpdate(msg(CAROL, 'фільм'), deps)).actions, [], 'only /start applies');
    assert.deepEqual((await handleUpdate(msg(CAROL, '/start'), deps)).actions.map((a) => a.kind), ['text', 'approval']);

    await handleUpdate(press(ADMIN, `deny:${CAROL}`), deps);
    const list = textOf((await handleUpdate(msg(ADMIN, '/users'), deps)).actions[0]);
    assert.match(list, new RegExp(`відмовлено\\nСхвалити: /approve_${CAROL}`));
    const undo = await handleUpdate(msg(ADMIN, `/approve_${CAROL}`), deps);
    assert.deepEqual(undo.actions.map((a) => (a as { chat_id: number }).chat_id), [ADMIN, CAROL]);
  });

  test('a banned user cannot apply again', async () => {
    await handleUpdate(msg(ADMIN, `/ban ${CAROL}`), deps);
    await owner().query("UPDATE movies.bot_users SET decided_at = decided_at - interval '25 hours' WHERE tg_id = $1", [CAROL]);
    assert.deepEqual((await handleUpdate(msg(CAROL, '/start'), deps)).actions, []);
  });
});

describe('questions, limits, cache', () => {
  beforeEach(async () => {
    await owner().query('DELETE FROM movies.bot_requests WHERE tg_id = $1', [ALICE]);
    await owner().query('UPDATE movies.bot_users SET busy_since = NULL WHERE tg_id = $1', [ALICE]);
    await owner().query("DELETE FROM movies.answer_cache WHERE agent_version LIKE 'test-%'");
    await owner().query("DELETE FROM movies.bot_state WHERE key LIKE 'groq_blocked%'");
    agentCalls = 0;
  });

  test('a question goes through the agent, is logged with tokens and cached', async () => {
    const r = await ask(ALICE, 'кохання на кораблі, що тоне');
    assert.ok(r.viaAgent);
    assert.match(r.text, /<b>Titanic<\/b> \(1997\)/);
    const { rows: [log] } = await owner().query('SELECT outcome, tokens_in, tokens_out FROM movies.bot_requests WHERE tg_id = $1', [ALICE]);
    assert.deepEqual(log, { outcome: 'answered', tokens_in: 1500, tokens_out: 200 });
    const { rows: [n] } = await owner().query('SELECT count(*)::int n FROM movies.answer_cache WHERE agent_version = $1', [VERSION]);
    assert.equal(n.n, 1);
  });

  test('too soon after the previous question: says when; then stays silent while flooding', async () => {
    await ask(ALICE, 'перше питання');
    const soon = await ask(ALICE, 'друге питання');
    assert.ok(!soon.viaAgent);
    assert.match(soon.text, /Наступне питання можна поставити о \d{2}:\d{2} \(через \d+ с\)/);
    const flood = await handleUpdate(msg(ALICE, 'третє питання'), deps);
    assert.deepEqual(flood.actions, []);
    assert.equal(agentCalls, 1);
  });

  test('repeated question (other case and punctuation) is answered from the cache: no agent, no tokens', async () => {
    await ask(ALICE, 'Чим закінчується Titanic?');
    await age(ALICE, '1 minute');
    const again = await ask(ALICE, 'чим   закінчується titanic');
    assert.ok(!again.viaAgent);
    assert.match(again.text, /Titanic/);
    assert.equal(agentCalls, 1);
    const { rows } = await owner().query('SELECT outcome, tokens_in FROM movies.bot_requests WHERE tg_id = $1 ORDER BY id', [ALICE]);
    assert.deepEqual(rows.map((r) => r.outcome), ['answered', 'cached']);
    assert.equal(rows[1].tokens_in, 0);
  });

  test('paraphrase with a near-identical embedding hits the cache; a different meaning does not', async () => {
    meaning['хто лиходій у Spider-Man 2'] = 42;
    meaning['лиходій у фільмі Spider-Man 2 — хто він'] = 42; // same vector: distance 0
    meaning['хто режисер Spider-Man 2'] = 43;
    await ask(ALICE, 'хто лиходій у Spider-Man 2');
    await age(ALICE, '31 minutes'); // a new conversation: inside one, "він" would count as a follow-up
    assert.ok(!(await ask(ALICE, 'лиходій у фільмі Spider-Man 2 — хто він')).viaAgent);
    await age(ALICE, '1 minute');
    assert.ok((await ask(ALICE, 'хто режисер Spider-Man 2')).viaAgent);
  });

  test('cache is per language: the English question does not get the Ukrainian answer', async () => {
    meaning['чим закінчується Titanic'] = 50;
    meaning['how does Titanic end'] = 50; // the embedding says "same", the language says "no"
    await ask(ALICE, 'чим закінчується Titanic');
    await age(ALICE, '1 minute');
    assert.ok((await ask(ALICE, 'how does Titanic end')).viaAgent);
  });

  test('hour limit: the 11th question says when the next one is possible', async () => {
    await owner().query(
      `INSERT INTO movies.bot_requests (tg_id, question, outcome, created_at)
       SELECT $1, 'q' || g, 'answered', now() - make_interval(mins => 50 - g) FROM generate_series(1, 10) g`, [ALICE]);
    const r = await ask(ALICE, 'ще одне питання');
    assert.ok(!r.viaAgent);
    assert.match(r.text, /Ліміт 10 питань на годину вичерпано\. Наступне питання о \d{2}:\d{2} \(через \d+ хв\)/);
  });

  test('personal daily tokens: refused until midnight Kyiv time', async () => {
    await owner().query(`INSERT INTO movies.bot_requests (tg_id, question, outcome, tokens_in, created_at)
                         VALUES ($1, 'big', 'answered', 25000, now() - interval '1 minute')`, [ALICE]);
    const r = await ask(ALICE, 'питання');
    assert.match(r.text, /Ваші токени на сьогодні закінчились\. Агент знову буде доступний о 00:00 \(через/);
  });

  test('global daily budget: everyone is refused with the time it resets', async () => {
    await handleUpdate(msg(ADMIN, '/help'), deps); // the admin's tokens count toward the shared budget
    await owner().query(`INSERT INTO movies.bot_requests (tg_id, question, outcome, tokens_in, created_at)
                         VALUES ($1, 'all', 'answered', 145000, now() - interval '1 hour')`, [ADMIN]);
    try {
      const r = await ask(ALICE, 'питання');
      assert.match(r.text, /^Токени на сьогодні закінчились\. Агент знову буде доступний о 00:00/);
    } finally {
      await owner().query(`DELETE FROM movies.bot_requests WHERE tg_id = $1`, [ADMIN]);
    }
  });

  test("Groq's own daily limit: says when Groq will accept requests again, and blocks the next questions too", async () => {
    agentImpl = async () => { throw new RateLimitError(2 * 3600 + 5 * 60, 'tokens per day (TPD)'); };
    try {
      const r = await ask(ALICE, 'питання');
      assert.match(r.text, /Токени на сьогодні закінчились\. Агент знову буде доступний о \d{2}:\d{2} \(через 2 год 5 хв\)/);
      await age(ALICE, '1 minute');
      const next = await ask(ALICE, 'інше питання');
      assert.ok(!next.viaAgent);
      assert.match(next.text, /через 2 год 5 хв|через 2 год 4 хв/);
    } finally {
      agentImpl = async (q) => ({ answer: `**Titanic** (1997) — ${q}`, usage: { input: 1500, output: 200 }, toolCalls: [{}], citedFilms: ['Titanic'] });
    }
  });

  test("Groq's daily limit of requests: the user and the admin are told, the log says the limit was reached", async () => {
    const usual = agentImpl;
    agentImpl = async () => { throw new RateLimitError(864, 'Rate limit reached on requests per day (RPD): Limit 100, Used 100'); };
    try {
      const asked = await handleUpdate(msg(ALICE, 'питання'), deps);
      const r = await answerJob(asked.job!.id, deps);
      const to = (id: number) => r.actions.filter((a) => 'chat_id' in a && a.chat_id === id).map((a) => ('text' in a ? a.text : '')).join();
      assert.match(to(ALICE), /ліміт запитів до моделі вичерпано.*через 4[34] хв/); // three requests, 864 s each
      assert.match(to(ADMIN), /Ліміт запитів Groq на добу вичерпано/);
      assert.ok(recentProblems(5).some((l) => /LIMIT REACHED: Groq requests per day/.test(l)));
      await age(ALICE, '1 minute');
      const next = await handleUpdate(msg(ALICE, 'інше питання'), deps);
      assert.ok(!next.job);
      assert.equal(next.actions.length, 1, 'the admin is told once');
      assert.match((next.actions[0] as { text: string }).text, /ліміт запитів/);
    } finally { agentImpl = usual; }
  });

  test('few requests left: the admin is warned once', async () => {
    const low: Deps = { ...deps, quota: () => ({ left: 18, limit: 100 }) };
    const run = async (q: string, d: Deps) => {
      const asked = await handleUpdate(msg(ALICE, q), d);
      const r = await answerJob(asked.job!.id, d);
      await age(ALICE, '1 minute');
      return r.actions.filter((a) => 'chat_id' in a && a.chat_id === ADMIN).map((a) => ('text' in a ? a.text : ''));
    };
    assert.deepEqual(await run('раз', { ...deps, quota: () => ({ left: 60, limit: 100 }) }), []);
    assert.match((await run('два', low)).join(), /лишилось 18 з 100/);
    assert.deepEqual(await run('три', low), []);
  });

  test('calls to the model are counted, and a user has a daily share of them', async () => {
    const usual = agentImpl;
    agentImpl = async (q) => ({ ...(await usual(q)), steps: 29 });
    try {
      await ask(ALICE, 'перше');
      await age(ALICE, '1 minute');
      assert.ok((await ask(ALICE, 'друге')).viaAgent, '29 of 30 used');
      await age(ALICE, '1 minute');
      assert.match((await ask(ALICE, 'третє')).text, /Ваші запити до моделі на сьогодні закінчились/);
    } finally { agentImpl = usual; }
  });

  test('one question at a time per user', async () => {
    const first = await handleUpdate(msg(ALICE, 'перше'), deps);
    assert.ok(first.job);
    const second = await handleUpdate(msg(ALICE, 'друге'), deps);
    assert.match((second.actions[0] as { text: string }).text, /ще відповідаю/);
    await answerJob(first.job!.id, deps);
  });

  test('a banned user gets nothing', async () => {
    await handleUpdate(msg(ADMIN, `/ban ${ALICE}`), deps);
    assert.deepEqual((await handleUpdate(msg(ALICE, 'питання'), deps)).actions, []);
    await handleUpdate(msg(ADMIN, `/unban ${ALICE}`), deps);
  });

  test('admin /stats reports today', async () => {
    const r = await handleUpdate(msg(ADMIN, '/stats'), deps);
    assert.match((r.actions[0] as { text: string }).text, /Токени: .* з 150/);
  });
});

describe('flood', () => {
  test('a limiter tells once per burst and opens again after the window', () => {
    const l = createLimiter(2, 1000);
    assert.deepEqual([0, 1, 2, 3].map((t) => l.hit('a', t)), ['ok', 'ok', 'first_over', 'over']);
    assert.equal(l.hit('b', 3), 'ok', 'others are not affected');
    assert.equal(l.hit('a', 1500), 'ok');
  });

  test('too many actions a minute: one message, then silence; presses are still answered; the admin is exempt', async () => {
    const DAVE = 990_000_000_008;
    for (let i = 0; i < 300; i++) await handleUpdate(msg(DAVE, 'x', 'group'), deps);
    assert.match((await handleUpdate(msg(DAVE, '/menu'), deps)).actions.map((a) => ('text' in a ? a.text : '')).join(), /Забагато дій/);
    assert.deepEqual((await handleUpdate(msg(DAVE, '/menu'), deps)).actions, []);
    assert.deepEqual((await handleUpdate(press(DAVE, 'm:similar:1'), deps)).actions.map((a) => a.kind), ['answer_callback']);
    for (let i = 0; i < 301; i++) await handleUpdate(msg(ADMIN, 'x', 'group'), deps);
    assert.ok((await handleUpdate(msg(ADMIN, '/menu'), deps)).actions.length);
  });

  test('many requests for access: the admin sees ten an hour and one warning, every user is registered', async () => {
    const toAdmin: string[] = [];
    for (let i = 0; i < 14; i++) {
      const r = await handleUpdate(msg(990_000_000_050 + i, '/start'), deps);
      assert.match((r.actions[0] as { text: string }).text, /заявку надіслано/);
      toAdmin.push(...r.actions.slice(1).map((a) => a.kind));
    }
    assert.ok(toAdmin.filter((k) => k === 'approval').length <= 10);
    assert.equal(toAdmin.filter((k) => k === 'text').length, 1);
    const { rows: [n] } = await owner().query("SELECT count(*)::int n FROM movies.bot_users WHERE tg_id BETWEEN 990000000050 AND 990000000063 AND status = 'pending'");
    assert.equal(n.n, 14);
  });
});

describe('texts', () => {
  test('answers are HTML-escaped, Markdown bold becomes <b>', () => {
    assert.equal(answerToHtml('**Tom & Jerry** <script>'), '<b>Tom &amp; Jerry</b> &lt;script&gt;');
  });
  test('durations and times', () => {
    assert.equal(duration(12), '12 с');
    assert.equal(duration(4 * 60), '4 хв');
    assert.equal(duration(3 * 3600 + 12 * 60), '3 год 12 хв');
    const now = new Date('2026-12-14T13:28:00Z'); // 15:28 Kyiv
    assert.equal(availableAt(new Date('2026-12-14T13:40:00Z'), now), 'о 15:40 (через 12 хв)');
    assert.equal(availableAt(new Date('2026-12-14T22:00:00Z'), now), 'о 00:00 (через 8 год 32 хв)');
  });
});

describe('conversation', () => {
  const DAN = 990_000_000_005;
  /** All of the user's past moves back, the /new mark included. */
  const later = async (interval: string) => {
    await age(DAN, interval);
    await owner().query('UPDATE movies.bot_users SET context_since = context_since - $2::interval WHERE tg_id = $1', [DAN, interval]);
  };
  const askLater = async (q: string) => { await later('1 minute'); return ask(DAN, q); };

  test('earlier questions reach the agent: the last three, within 30 minutes, until /new', async () => {
    await handleUpdate(msg(DAN, '/start'), deps);
    await handleUpdate(press(ADMIN, `approve:${DAN}`), deps);
    const q = ['фільм про великий корабель і айсберг', 'а чим він закінчується?', 'а хто там головний герой?', 'а що з ним далі?', 'а ще схожі?'];
    for (const x of q.slice(0, 4)) await askLater(x);
    await askLater(q[4]!);
    assert.deepEqual(lastEarlier, q.slice(1, 4));

    await later('31 minutes');
    await askLater('чим закінчується?');
    assert.deepEqual(lastEarlier, [], 'too old');
    await askLater('а потім?');
    assert.deepEqual(lastEarlier, ['чим закінчується?']);
    const reset = await handleUpdate(msg(DAN, '/new'), deps);
    assert.match((reset.actions[0] as { text: string }).text, /попередні питання я забув/);
    await askLater('а що далі?');
    assert.deepEqual(lastEarlier, [], 'forgotten after /new');
  });

  test('a follow-up never comes from the cache nor goes into it', async () => {
    const count = async () => (await owner().query('SELECT count(*)::int AS n FROM movies.answer_cache WHERE agent_version = $1', [VERSION])).rows[0].n as number;
    await later('2 hours');
    await askLater('фільм про вулкан під Лос-Анджелесом');
    const before = await count();
    assert.ok((await askLater('а чим він закінчується?')).viaAgent);
    assert.ok((await askLater('а чим він закінчується?')).viaAgent, 'same words, maybe another film');
    assert.equal(await count(), before);
    // Inside a conversation a complete question may be answered from the cache, but is not saved to it.
    await askLater('фільм про дресированого пінгвіна у великому місті');
    assert.equal(await count(), before);
  });

  test('which questions need the conversation', () => {
    for (const q of ['чим закінчується?', 'А хто головний лиходій?', 'а він виживе?', 'є ще схожі фільми?', 'how does it end?', 'who is the villain?', 'why?', 'чому вона пішла від нього?']) {
      assert.equal(dependsOnContext(q), true, q);
    }
    for (const q of ['чим закінчується Titanic?', 'Чим закінчується Титанік?', 'how does Titanic end?', 'фільм про корабель', 'хто лиходій у Spider-Man 2?',
      'movie about a man stranded on Mars', 'фільм, де злодії крадуть ідеї через сни', 'фільм де хлопець прокидається в той самий день знову і знову']) {
      assert.equal(dependsOnContext(q), false, q);
    }
  });
});

describe('menu', () => {
  const EVE = 990_000_000_006;
  const MALLORY = 990_000_000_007;
  type ScreenAction = Extract<import('./handler.ts').Action, { kind: 'screen' }>;
  const screenOf = (r: import('./handler.ts').UpdateResult) => r.actions.find((a): a is ScreenAction => a.kind === 'screen')!;
  const data = (s: ScreenAction) => s.rows.flat().map((b) => b.callback_data);

  test('/start and the approval open the main menu; admin sections are for the admin only', async () => {
    await handleUpdate(msg(EVE, '/start'), deps);
    const approved = await handleUpdate(press(ADMIN, `approve:${EVE}`), deps);
    assert.equal(screenOf(approved).chat_id, EVE);
    assert.ok(data(screenOf(approved)).includes('m:genres'));
    const home = screenOf(await handleUpdate(msg(EVE, '/start'), deps));
    assert.deepEqual(data(home), ['m:genres', 'm:random', 'm:history', 'm:more']);
    assert.equal(home.rows[0]![0]!.style, 'primary');
    assert.ok(!data(screenOf(await handleUpdate(press(EVE, 'm:more'), deps))).includes('m:admin'));
    assert.ok(data(screenOf(await handleUpdate(press(ADMIN, 'm:more'), deps))).includes('m:admin'));
    for (const id of ['admin', 'users', 'stats', 'errors']) {
      assert.equal(screenOf(await handleUpdate(press(EVE, `m:${id}`), deps)).text, texts.menu, id);
    }
    assert.doesNotMatch(screenOf(await handleUpdate(msg(EVE, '/users'), deps)).text, /Користувачі/);
  });

  test('buttons do nothing for a user without access', async () => {
    const r = await handleUpdate(press(MALLORY, 'm:menu'), deps);
    assert.deepEqual(r.actions.map((a) => a.kind), ['answer_callback']);
    await handleUpdate(msg(ADMIN, `/ban ${EVE}`), deps);
    assert.equal(screenOf(await handleUpdate(press(EVE, 'm:history'), deps)), undefined);
    const ask = await handleUpdate(press(EVE, 'q:end:1'), deps);
    assert.ok(!ask.job);
    await handleUpdate(msg(ADMIN, `/unban ${EVE}`), deps);
  });

  test('every button on every screen leads somewhere and fits into 64 bytes', async () => {
    for (const viewer of [EVE, ADMIN]) {
      const seen = new Set<string>();
      const todo = ['m:menu'];
      while (todo.length && seen.size < 120) {
        const d = todo.pop()!;
        if (seen.has(d)) continue;
        seen.add(d);
        assert.ok(Buffer.byteLength(d) <= 64, d);
        if (d.startsWith('q:')) continue;
        const s = screenOf(await handleUpdate(press(viewer, d), deps));
        assert.ok(s.text && s.text.length < 4096, d);
        if (d !== 'm:menu') assert.notEqual(s.text, d.endsWith(':menu') ? '' : texts.menu, `${d} fell back to the main menu`);
        assert.ok(d === 'm:menu' || data(s).some((x) => x === 'm:menu'), `no way home from ${d}`);
        todo.unshift(...data(s).slice(0, 14));
      }
      assert.ok(seen.size > 30);
    }
    assert.equal(screenOf(await handleUpdate(press(EVE, 'm:removed_section'), deps)).text, texts.menu);
    assert.ok(screenOf(await handleUpdate(press(EVE, 'm:film:x'), deps)).text);
    assert.ok(screenOf(await handleUpdate(press(EVE, 'm:genre:drama:99999'), deps)).rows.length > 1);
  });

  test('an answer gets buttons about its film, and they ask about that film by name', async () => {
    await owner().query('DELETE FROM movies.bot_requests WHERE tg_id = $1', [EVE]);
    const r = await handleUpdate(msg(EVE, 'фільм про корабель, який не міг потонути'), deps);
    const answer = screenOf(await answerJob(r.job!.id, deps));
    const end = data(answer).find((d) => d.startsWith('q:end:'))!;
    assert.ok(end);
    assert.ok(data(answer).includes('n:menu'));
    assert.equal(screenOf(await handleUpdate(press(EVE, 'n:menu'), deps)).message_id, undefined, 'the answer is not overwritten');

    const tooSoon = await handleUpdate(press(EVE, end), deps);
    assert.ok(!tooSoon.job, 'buttons obey the limits');
    await age(EVE, '1 minute');
    const asked = await handleUpdate(press(EVE, end), deps);
    let got: unknown[] = [];
    agentCalls = 0;
    await answerJob(asked.job!.id, { ...deps, aboutFilm: async (id, q, focus) => { got = [`q:end:${id}`, q, focus]; return agentImpl(q); } });
    assert.deepEqual(got, [end, 'Чим закінчується фільм «Titanic (1997)»?', 'ending']);
    assert.equal(agentCalls, 0, 'the film is known: no search');

    // The question names the film, so the answer is reusable although it was asked inside a conversation.
    await age(EVE, '1 minute');
    filmCalls = 0;
    const again = await handleUpdate(press(EVE, end), deps);
    assert.ok(!again.job && screenOf(again).text.includes('Titanic'));
    assert.equal(filmCalls, 0);
  });

  test('a film named in the question is found without the model, only when it is clear which', async () => {
    const { namedFilm, titleIn } = await import('../lib/named-film.ts');
    const is = async (q: string, title: string, year?: number) => {
      const f = await namedFilm(q);
      assert.equal(f?.title, title, q);
      assert.equal(f?.year, year, q);
    };
    await is('Чим закінчується Titanic?', 'Titanic');
    await is('чим закінчується titanic 1953', 'titanic', 1953);
    await is('хто лиходій в Alien?', 'Alien');
    await is('Хто головні герої «The Godfather» (1972)?', 'The Godfather', 1972);
    await is('How does The Last Samurai end?', 'The Last Samurai');
    assert.doesNotMatch((await namedFilm('who is the villain in The Last Samurai?'))!.focus, /last/i);
    for (const q of [
      'знайди фільм схожий на mad max 2015 року хочу екшон', 'чим закінчується Mad Max 2015', 'чим закінчується Титанік',
      'a man goes up the hill', 'що краще: «Alien» чи «Aliens»?', 'чим він закінчується?', 'дякую',
      'фільм, де astronaut сам вирощує картоплю на Марсі і чекає на допомогу з Earth',
    ]) assert.equal(await namedFilm(q), undefined, q);
    assert.equal(titleIn('films like Alien'), undefined);
  });

  test('a film without vectors can be opened and asked about, but has no similar films', async () => {
    const { rows: [f] } = await owner().query("SELECT id FROM movies.films WHERE title = 'Stalker' AND release_year = 1979 AND indexed_at IS NULL");
    const card = screenOf(await handleUpdate(press(EVE, `n:film:${f.id}`), deps));
    assert.match(card.text, /Stalker \(1979\)/);
    assert.ok(data(card).includes(`q:end:${f.id}`));
    assert.ok(!data(card).some((d) => d.includes('similar')));
  });

  test('similar films come from the database: no agent, no limits, old buttons included', async () => {
    const { rows: [f] } = await owner().query("SELECT id FROM movies.films WHERE title = 'Toy Story' AND indexed_at IS NOT NULL");
    agentCalls = 0;
    for (const button of [`m:similar:${f.id}:family:2`, `n:similar:${f.id}`, `q:like:${f.id}`]) {
      const r = await handleUpdate(press(EVE, button), deps);
      assert.ok(!r.job);
      const s = screenOf(r);
      const titles = s.rows.flat().map((b) => b.text);
      assert.ok(titles.includes('Toy Story 2 (1999)') && titles.includes('Toy Story 3 (2010)'), titles.join());
      assert.ok(!titles.includes('Toy Story (1995)'), 'not the film itself');
      assert.equal(s.message_id === undefined, !button.startsWith('m:'));
    }
    assert.ok(data(screenOf(await handleUpdate(press(EVE, `m:similar:${f.id}:family:2`), deps))).includes(`m:film:${f.id}:family:2`), 'back to the same list');
    assert.equal(agentCalls, 0);
  });

  test('history shows only your own answers', async () => {
    const { rows: [q] } = await owner().query('SELECT id FROM movies.bot_requests WHERE tg_id = $1 AND answer IS NOT NULL ORDER BY id LIMIT 1', [EVE]);
    assert.match(screenOf(await handleUpdate(press(EVE, `m:answer:${q.id}`), deps)).text, /корабель/);
    assert.doesNotMatch(screenOf(await handleUpdate(press(ADMIN, `m:answer:${q.id}`), deps)).text, /корабель/);
  });

  test('screens go straight to Telegram; when that fails, n8n gets the text', async () => {
    const calls: string[] = [];
    const fake = (fail: Record<string, string>) => (async (method: string) => {
      calls.push(method);
      if (fail[method]) throw new Error(fail[method]);
    }) as unknown as Parameters<typeof deliverScreens>[1];
    const s = { kind: 'screen' as const, chat_id: EVE, text: 'x', rows: [], message_id: 5 };
    const other = { kind: 'answer_callback' as const, callback_query_id: '1', text: '' };
    assert.deepEqual((await deliverScreens({ actions: [other, s] }, fake({}), true)).actions, [other]);
    assert.deepEqual((await deliverScreens({ actions: [s] }, fake({ editMessageText: 'message is not modified' }), true)).actions, []);
    assert.deepEqual((await deliverScreens({ actions: [s] }, fake({ editMessageText: 'message to edit not found' }), true)).actions, []);
    assert.deepEqual(calls, ['editMessageText', 'editMessageText', 'editMessageText', 'sendMessage']);
    const failed = await deliverScreens({ actions: [s] }, fake({ editMessageText: 'x', sendMessage: 'x' }), true);
    assert.deepEqual(failed.actions, [{ kind: 'text', chat_id: EVE, text: 'x' }]);
    assert.equal((await deliverScreens({ actions: [s] }, fake({}), false)).actions[0]!.kind, 'text');
    const request = { kind: 'approval' as const, chat_id: ADMIN, text: 'x', approve_data: 'approve:1', deny_data: 'deny:1' };
    assert.deepEqual((await deliverScreens({ actions: [request] }, fake({}), true)).actions, []);
    assert.deepEqual((await deliverScreens({ actions: [request] }, fake({ sendMessage: 'x' }), true)).actions, [request], 'n8n shows its own buttons');
  });

  test('the status follows the agent and is gone before the answer', async () => {
    await age(EVE, '1 minute');
    const log: string[] = [];
    const r = await handleUpdate(msg(EVE, 'фільм про статус агента'), deps);
    await answerJob(r.job!.id, {
      ...deps,
      statusLine: () => ({ show: (t) => { log.push(t); }, stop: async () => { log.push('stop'); } }),
      runAgent: async (q, _, onStep) => { onStep({ kind: 'film', title: 'Inception' }); onStep({ kind: 'wait', sec: 12 }); return agentImpl(q); },
    });
    assert.deepEqual(log, ['📖 Читаю сюжет «Inception»…', '⏳ Модель перевантажена, чекаю ще 12 с…', 'stop']);
  });

  test('status line: one call at a time, the latest text wins, silent after stop, survives errors', async () => {
    const sent: string[] = [];
    const slow = (async (_: string, b: { text: string }) => {
      sent.push(b.text);
      await new Promise((done) => setTimeout(done, 10));
      throw new Error('Too Many Requests');
    }) as unknown as Parameters<typeof statusLine>[1];
    const s = statusLine(EVE, slow, true, 60);
    s.show('a'); s.show('b'); s.show('c');
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(sent, ['a', 'c', 'c'], 'repeated before Telegram drops it');
    await s.stop();
    s.show('late');
    await new Promise((done) => setTimeout(done, 80));
    assert.equal(sent.length, 3);
  });

  test('typographic spaces and hyphens in an answer do not hide the film', () => {
    assert.equal(plainSpaces('Jurassic\u00a0Park\u202f(1993), Spider\u2011Man, клону\u00adють'), 'Jurassic Park (1993), Spider-Man, клонують');
  });

  test('a long question is refused before any tokens are spent', async () => {
    await age(EVE, '1 minute');
    agentCalls = 0;
    const r = await handleUpdate(msg(EVE, 'а'.repeat(301)), deps);
    assert.ok(!r.job);
    assert.match((r.actions[0] as { text: string }).text, /301 символів, а можна до 300/);
    assert.ok(!(await handleUpdate(msg(ADMIN, 'а'.repeat(4000)), deps)).job, 'the admin too');
    assert.equal(agentCalls, 0);
  });
});

describe('failures are never silent', () => {
  const textOf = (a: unknown) => (a as { text: string }).text;

  test('Ollama down: user is told which service, admin gets the cause once, user is not left busy, token masked', async () => {
    await handleUpdate(msg(BOB, '/start'), deps);
    await handleUpdate(press(ADMIN, `approve:${BOB}`), deps);
    await age(BOB, '2 hours');
    const secret = `123456789:${'A'.repeat(35)}`;
    const broken: Deps = { ...deps, embed: async () => { throw new Error(`Ollama is not reachable ${secret}`); } };
    const first = await handleUpdate(msg(BOB, 'запит під час збою'), broken);
    assert.deepEqual(first.actions.map((a) => (a as { chat_id: number }).chat_id), [BOB, ADMIN]);
    assert.match(textOf(first.actions[0]), /Не працює: Ollama.*зверніться до адміна/s);
    assert.match(textOf(first.actions[1]), /Ollama is not reachable \*\*\*.*Запустіть Ollama/s);

    await age(BOB, '1 minute');
    assert.equal((await handleUpdate(msg(BOB, 'запит під час збою'), broken)).actions.length, 1, 'admin is not flooded');
    await age(BOB, '1 minute');
    assert.ok((await ask(BOB, 'запит після збою')).viaAgent);

    const logged = recentProblems(10).filter((l) => l.includes('[ollama]'));
    assert.equal(logged.length, 2);
    assert.ok(logged.every((l) => !l.includes(secret)));
  });

  test('tokens ran out: user told until when, admin told once per period', async () => {
    // Later than any period an earlier test announced.
    const { shouldTellTokens } = await import('./alerts.ts');
    shouldTellTokens(new Date(0), Number.MAX_SAFE_INTEGER);
    await owner().query(`INSERT INTO movies.bot_state (key, value) VALUES ('groq_blocked_until', (now() + interval '90 minutes')::text)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    await age(BOB, '1 minute');
    const first = await handleUpdate(msg(BOB, 'ще питання'), deps);
    assert.match(textOf(first.actions[0]), /Токени на сьогодні закінчились/);
    assert.equal((first.actions[1] as { chat_id: number }).chat_id, ADMIN);
    assert.match(textOf(first.actions[1]), /ліміт Groq/);
    await age(BOB, '1 minute');
    assert.equal((await handleUpdate(msg(BOB, 'ще питання'), deps)).actions.length, 1);
    await owner().query("DELETE FROM movies.bot_state WHERE key = 'groq_blocked_until'");
  });

  test('unexpected failure before any check still answers', async () => {
    const bad = msg(ADMIN, 'x');
    (bad.message as { text: unknown }).text = 42; // not a string: trim() throws
    assert.match(textOf((await handleUpdate(bad, deps)).actions[0]), /Внутрішня помилка/);
    assert.match(textOf((await handleUpdate(msg(ADMIN, '/errors'), deps)).actions[0]), /Останні проблеми/);
  });

  test('errors are recognised', () => {
    const pg = (code: string) => Object.assign(new Error('x'), { code });
    assert.equal(classify(pg('ECONNREFUSED')), 'postgres');
    assert.equal(classify(pg('57P01')), 'postgres');
    assert.equal(classify(new Error('Groq 401: invalid key')), 'groq_key');
    assert.equal(classify(new Error('Groq 503: overloaded')), 'groq');
    assert.equal(classify(new Error('Groq is not reachable (ENOTFOUND)')), 'groq');
    assert.equal(classify(pg('23505')), 'internal');
    assert.equal(classify(new Error('Groq did not answer in 60 s')), 'groq');
    assert.equal(classify(new Error('Ollama did not answer in 30 s')), 'ollama');
    assert.equal(classify(new Error('Groq 404 (model "x" may be retired)')), 'groq_model');
    assert.equal(classify(new Error('Groq 400: {"code":"model_decommissioned"}')), 'groq_model');
  });

  test('a reply Telegram refuses is sent again as plain text; a blocked bot is not an alarm', async () => {
    const sent: { text?: string }[] = [];
    const alerts: string[] = [];
    const ok = (async (_: string, body: object) => { sent.push(body); }) as unknown as Parameters<typeof undelivered>[1];
    const broken = (async () => { throw new Error('chat not found'); }) as unknown as Parameters<typeof undelivered>[1];
    const tell = async (m: string) => { alerts.push(m); return true; };
    assert.equal(await undelivered({ chat_id: BOB, text: '<b>A &amp; B</b> <i', error: "can't parse entities" }, ok, tell), 'resent');
    assert.equal(sent[0]!.text, 'A & B ');
    assert.equal(await undelivered({ chat_id: BOB, text: 'x', error: 'Forbidden: bot was blocked by the user' }, ok, tell), 'blocked');
    assert.equal(sent.length, 1);
    assert.equal(await undelivered({ chat_id: BOB, text: 'x', error: 'chat not found' }, broken, tell), 'failed');
    assert.equal(alerts.length, 1);
  });

  test('an outage names its cause first; services it took down are one line', () => {
    const m = texts.servicesDown([{ id: 'n8n', detail: 'ECONNRESET' }, { id: 'redis', detail: 'ENOTFOUND' }, { id: 'n8n_worker', detail: 'x' }]);
    assert.match(m, /Redis.*docker compose up -d redis.*Через це не працює: n8n, n8n-worker/s);
    assert.doesNotMatch(m, /up -d n8n/);
    assert.match(texts.servicesDown([{ id: 'n8n', detail: 'ECONNREFUSED' }]), /docker compose up -d n8n/);
  });

  test('backup status: fresh is fine; failed, old and missing are problems', () => {
    const file = join(process.env.BOT_LOG_DIR!, 'backup.status');
    assert.throws(() => checkBackup(file, 3600), /no backup/);
    writeFileSync(file, 'ok 20261215_135334\n');
    checkBackup(file, 3600);
    assert.throws(() => checkBackup(file, 3600, Date.now() + 3 * 3600_000), /3 h old/);
    writeFileSync(file, 'FAILED: n8n (20261215_135334)\n');
    assert.throws(() => checkBackup(file, 3600), /FAILED: n8n/);
  });

  test('monitor: alerts after two failures, once; retries an undelivered alert; reports recovery', async () => {
    let up = true;
    let delivered = false;
    let time = 0;
    const sent: string[] = [];
    const tick = createMonitor(
      [{ id: 'ollama', run: async () => { if (!up) throw new Error('ECONNREFUSED'); } }],
      async (m) => { sent.push(m); return delivered; }, () => time);
    await tick();
    up = false;
    await tick();
    assert.equal(sent.length, 0, 'one failure may be a restart');
    await tick();
    assert.equal(sent.length, 1);
    delivered = true;
    await tick();
    assert.equal(sent.length, 2, 'not delivered: sent again');
    await tick();
    assert.equal(sent.length, 2, 'delivered: not repeated');
    up = true;
    time = 300_000;
    await tick();
    assert.match(sent[2]!, /Знову працює: Ollama.*5 хв/);
  });
});
