// What the bot says. Replies are sent with parse_mode HTML, so dynamic text must go through escapeHtml.
import { botConfig } from './config.ts';
import { maskSecrets } from './log.ts';
import type { BotUser, DayStats, Usage } from './store.ts';
import type { Progress } from './handler.ts';
import { CAUSED_BY, PROBLEMS, type ProblemId } from './problems.ts';

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The agent writes light Markdown (**bold**); Telegram gets the HTML equivalent. */
export function answerToHtml(answer: string): string {
  return escapeHtml(answer.slice(0, 3500)) // before the tags are added: half a tag would be refused
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/__(.+?)__/g, '<i>$1</i>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*/g, '');
}

const clock = new Intl.DateTimeFormat('uk-UA', { timeZone: botConfig.timeZone, hour: '2-digit', minute: '2-digit' });
const dayClock = new Intl.DateTimeFormat('uk-UA', {
  timeZone: botConfig.timeZone, day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
});

/** "12 с", "4 хв", "3 год 12 хв". */
export function duration(sec: number): string {
  const s = Math.max(1, Math.ceil(sec));
  if (s < 60) return `${s} с`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} хв`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} год ${m % 60} хв` : `${h} год`;
}

/** "о 15:40 (через 12 хв)"; a date is added when it is not within the next 24 hours. */
export function availableAt(at: Date, now = new Date()): string {
  const sec = (at.getTime() - now.getTime()) / 1000;
  const when = sec < 20 * 3600 ? clock.format(at) : dayClock.format(at);
  return `о ${when} (через ${duration(sec)})`;
}

export const texts = {
  setup: (id: number) =>
    `Бот ще не налаштований.\nВаш Telegram ID: <code>${id}</code>\n` +
    'Щоб стати адміном, додайте його в <code>.env</code> як <code>ADMIN_TELEGRAM_ID</code> і перезапустіть сервіс movie-agent.',
  requestSent: 'Привіт! Це бот-агент по фільмах. Доступ видає адмін: заявку надіслано, я напишу, щойно її схвалять.',
  stillPending: 'Заявка ще на розгляді. Я напишу, щойно адмін її схвалить.',
  approvalRequest: (name: string, username: string | undefined, id: number) =>
    `Нова заявка на доступ до бота:\n<b>${escapeHtml(name)}</b>${username ? ` @${escapeHtml(username)}` : ''}\nID: <code>${id}</code>`,
  approved: 'Доступ відкрито! Напишіть назву фільму або опишіть сюжет, і я знайду, що це за фільм і що в ньому відбувається.',
  denied: `На жаль, заявку на доступ відхилено. Подати нову можна через ${botConfig.reapplyHours} год: надішліть /start.`,
  deniedUntil: (at: Date) => `Заявку відхилено. Подати нову можна ${availableAt(at)}: надішліть /start.`,
  decided: (text: string, verdict: string) => `${text}\n\n${verdict}`,
  /** What the agent is doing right now. Sent as plain text. */
  progress: (p: Progress) => {
    switch (p.kind) {
      case 'queue': return '⏳ Чекаю своєї черги…';
      case 'start': return '🤔 Думаю, де шукати…';
      case 'search': return '🔎 Шукаю в базі фільмів…';
      case 'film': return `📖 Читаю сюжет «${p.title.slice(0, 80)}»…`;
      case 'check': return '🧐 Перевіряю знайдене…';
      case 'wait': return `⏳ Модель перевантажена, чекаю ще ${duration(p.sec)}…`;
    }
  },
  menu:
    '🎬 <b>Бот-агент по фільмах</b>\n\n' +
    'Опишіть сюжет або назвіть фільм звичайним повідомленням, наприклад: <i>фільм, де злодії крадуть ідеї через сни</i>.\n\n' +
    'Або оберіть розділ:',
  noAccess: 'Доступ до бота не відкрито.',
  oldButton: 'Ця кнопка вже не діє.',
  thinking: 'Шукаю відповідь…',
  help:
    'Напишіть питання про фільм, наприклад:\n' +
    '• <i>фільм, де злодії крадуть ідеї через сни</i>\n' +
    '• <i>чим закінчується Titanic?</i>\n' +
    '• <i>хто головний лиходій у Spider-Man 2?</i>\n\n' +
    'Можна уточнювати: після відповіді спитайте <i>«а чим закінчується?»</i>. Нова розмова: /new, усі розділи: /menu\n\n' +
    `У базі сюжети фільмів до 2012 року. Ліміти: одне питання на ${botConfig.minIntervalSec} с, ${botConfig.perHour} на годину.`,
  newConversation: 'Почнімо спочатку: попередні питання я забув. Який фільм шукаємо?',
  tooLong: (length: number) =>
    `Питання задовге: ${length} символів, а можна до ${botConfig.maxQuestionChars}. Залиште найважливіше: сюжет, героїв, місце.`,
  textOnly: 'Я розумію лише текстові повідомлення.',
  busy: 'Я ще відповідаю на ваше попереднє питання, зачекайте трохи.',
  queueFull: 'Агент зараз зайнятий іншими питаннями. Спробуйте через хвилину.',
  tooSoon: (at: Date) => `Не так швидко 🙂 Наступне питання можна поставити ${availableAt(at)}.`,
  hourLimit: (at: Date) => `Ліміт ${botConfig.perHour} питань на годину вичерпано. Наступне питання ${availableAt(at)}.`,
  userTokens: (at: Date) => `Ваші токени на сьогодні закінчились. Агент знову буде доступний ${availableAt(at)}.`,
  userRequests: (at: Date) => `Ваші запити до моделі на сьогодні закінчились. Агент знову буде доступний ${availableAt(at)}. Меню й «Схожі фільми» працюють.`,
  globalRequests: (at: Date) => `Денний ліміт запитів до моделі вичерпано. Агент знову буде доступний ${availableAt(at)}. Меню й «Схожі фільми» працюють.`,
  tooMany: 'Забагато дій за хвилину. Зачекайте трохи.',
  manyApplications: `🟡 <b>Багато заявок на доступ</b>: понад ${botConfig.applicationsPerHour} за годину, можливо, це спам. Нові наступну годину не показую, вони чекають у /users.`,
  requestsLow: (left: number, limit: number) => `🟡 <b>Запити до Groq закінчуються</b>: лишилось ${left} з ${limit} на добу.\nКоли закінчаться, бот відповідатиме лише з меню й кешу.`,
  requestsOut: (until: Date) => `🔴 <b>Ліміт запитів Groq на добу вичерпано</b>\nНові питання бот прийматиме ${availableAt(until)}. Меню, «Схожі фільми» й кеш працюють.`,
  globalTokens: (at: Date) => `Токени на сьогодні закінчились. Агент знову буде доступний ${availableAt(at)}.`,
  /** For the user: which service is down, without technical details. */
  problem: (id: ProblemId) =>
    `⚠️ Не вдалося відповісти. Не працює: ${escapeHtml(PROBLEMS[id].name)}.\nСпробуйте пізніше, а якщо не допоможе, зверніться до адміна.`,
  servicesDown: (down: { id: ProblemId; detail: string }[]) => {
    const isConsequence = ({ id }: { id: ProblemId }) => down.some((d) => CAUSED_BY[id]?.includes(d.id));
    const causes = down.filter((d) => !isConsequence(d)).map(({ id, detail }) =>
      `<b>${escapeHtml(PROBLEMS[id].name)}</b>\n<code>${escapeHtml(maskSecrets(detail).slice(0, 300))}</code>\n→ ${escapeHtml(PROBLEMS[id].fix)}`);
    const consequences = down.filter(isConsequence).map(({ id }) => escapeHtml(PROBLEMS[id].name));
    if (consequences.length) causes.push(`Через це не працює: ${consequences.join(', ')}. Має піднятись саме.`);
    return `🔴 <b>Бот фільмів: збій</b>\n\n${causes.join('\n\n')}`;
  },
  servicesUp: (up: { id: ProblemId; sec: number }[]) =>
    `🟢 Знову працює: ${up.map(({ id, sec }) => `${escapeHtml(PROBLEMS[id].name)} (простій ${duration(sec)})`).join(', ')}`,
  tokensReport: (until: Date, source: 'budget' | 'groq') =>
    `🟡 <b>Токени закінчились</b>: ${source === 'budget' ? 'використано денний бюджет бота' : 'вичерпано ліміт Groq'}.\nАгент знову буде доступний ${availableAt(until)}.`,
  usage: (u: Usage, isAdmin: boolean) => {
    const left = (used: number, max: number) => `${Math.max(0, max - used).toLocaleString('uk-UA')} з ${max.toLocaleString('uk-UA')}`;
    return [
      '<b>Ліміти</b>',
      isAdmin ? 'Ви адмін: особисті ліміти не діють.' : `Питань лишилось на цю годину: ${left(u.hourCount, botConfig.perHour)}`,
      isAdmin ? '' : `Ваших токенів на сьогодні: ${left(u.userTokens, botConfig.userDailyTokens)}`,
      isAdmin ? '' : `Ваших запитів до моделі на сьогодні: ${left(u.userRequests, botConfig.userDailyRequests)}`,
      `Токенів на всіх сьогодні: ${left(u.allTokens, botConfig.dailyTokens)}`,
      `\nТокени оновляться ${availableAt(u.resetsAt)}. Меню й повторні питання їх не витрачають.`,
    ].filter(Boolean).join('\n');
  },
  stats: (s: DayStats, quota?: { left: number; limit: number }) => {
    const asked = s.answered + s.cached;
    const left = Math.max(0, botConfig.dailyTokens - s.tokens);
    return [
      '<b>Сьогодні</b>',
      `Користувачів із доступом: ${s.users}, заявок у черзі: ${s.pending}`,
      `Питань: ${s.requests} (відповідей агента ${s.answered}, з кешу ${s.cached}, відмов ${s.refused}, помилок ${s.errors})`,
      `Кеш: ${asked ? Math.round((100 * s.cached) / asked) : 0}% відповідей`,
      `Токени: ${s.tokens.toLocaleString('uk-UA')} з ${botConfig.dailyTokens.toLocaleString('uk-UA')} (лишилось ${left.toLocaleString('uk-UA')})`,
      `Запити бота до моделі: ${s.modelCalls}${quota ? `; у Groq лишилось ${quota.left} з ${quota.limit} на добу` : ''}`,
    ].join('\n');
  },
  /** Every user with the commands that change their access, as tappable links. */
  userList: (users: BotUser[], adminId: number) => {
    const status = { approved: '✅ має доступ', pending: '⏳ чекає на рішення', denied: '❌ відмовлено', banned: '⛔ заблоковано' };
    return `<b>Користувачі</b>\n\n${users.map((u) => {
      const name = `<b>${escapeHtml(u.first_name ?? 'Без імені')}</b>${u.username ? ` @${escapeHtml(u.username)}` : ''}`;
      if (u.tg_id === adminId) return `${name} · ви, адмін`;
      const actions = [u.status !== 'approved' && `Схвалити: /approve_${u.tg_id}`, u.status !== 'banned' && `Заблокувати: /ban_${u.tg_id}`];
      return `${name} · ${status[u.status]}\n${actions.filter(Boolean).join('\n')}`;
    }).join('\n\n')}`.slice(0, 3900);
  },
  errorList: (lines: string[]) =>
    lines.length ? `<b>Останні проблеми</b>\n${lines.map((l) => `<code>${escapeHtml(l.slice(0, 350))}</code>`).join('\n\n')}` : 'Проблем у логах немає.',
  notAllowed: 'Ця дія доступна лише адміну.',
  adminOnlyCommands: 'Команди адміна: /users, /stats, /errors, /ban &lt;id&gt;, /unban &lt;id&gt;, /approve &lt;id&gt;',
};
