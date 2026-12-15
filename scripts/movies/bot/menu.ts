// The bot's button menu. Every screen is one entry of SECTIONS; nothing else has to change to add one:
//   - `menu` puts a button with this label on the parent screen (the main one when there is no `parent`);
//   - `style` colours that button: primary (blue) for the main actions, success (green), danger (red);
//   - `description` makes it a command too (/id), listed by Telegram's "Menu" button;
//   - `adminOnly` hides it from everybody else and refuses to open it;
//   - the "back" and "main menu" buttons are added automatically.
// Screens read only the database, so browsing costs no tokens. A button that asks the agent is made with askButton().
import { requestQuota } from '../lib/llm.ts';
import { botConfig } from './config.ts';
import { recentProblems } from './log.ts';
import * as store from './store.ts';
import { answerToHtml, escapeHtml, texts } from './texts.ts';

export type Style = 'primary' | 'success' | 'danger';
export interface Button { text: string; callback_data: string; style?: Style }
export interface Screen { text: string; rows: Button[][] }
export interface Viewer { tgId: number; isAdmin: boolean }

interface Section {
  id: string;
  menu?: string;
  style?: Style;
  description?: string;
  adminOnly?: boolean;
  /** Where "back" leads; the main menu when absent. */
  parent?: string;
  render: (viewer: Viewer, args: string[]) => Promise<{ text: string; rows?: Button[][]; back?: Button }>;
}

// ---------- buttons ----------
// callback_data (64 bytes at most): "m:<section>:<args>" redraws the message, "n:<section>:<args>" sends a new one
// (under an answer, which must stay readable), "q:<question>:<film id>" asks the agent.

export const open = (text: string, section: string, ...args: (string | number)[]): Button =>
  ({ text, callback_data: ['m', section, ...args].join(':') });
const openBelow = (text: string, section: string, ...args: (string | number)[]): Button =>
  ({ text, callback_data: ['n', section, ...args].join(':') });

const HOME = 'menu';
/** Buttons of the sections that live under this one. */
const children = (parent: string, viewer: Viewer) => inPairs(SECTIONS
  .filter((s) => s.menu && (s.parent ?? HOME) === parent && (viewer.isAdmin || !s.adminOnly))
  .map((s) => ({ ...open(s.menu!, s.id), ...(s.style && { style: s.style }) })));
const short = (s: string, max = 40) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const filmName = (f: store.Film) => `${f.title}${f.release_year ? ` (${f.release_year})` : ''}`;
const inPairs = (buttons: Button[]) =>
  Array.from({ length: Math.ceil(buttons.length / 2) }, (_, i) => buttons.slice(i * 2, i * 2 + 2));

/** Questions about one film. They name it in full, so an old button never means the film discussed last. */
export const FILM_QUESTIONS: Record<string, { label: string; focus: string; question: (film: string) => string }> = {
  end: { label: '🏁 Чим закінчується', focus: 'ending', question: (f) => `Чим закінчується фільм «${f}»?` },
  hero: { label: '👥 Головні герої', focus: 'main characters', question: (f) => `Хто головні герої фільму «${f}»?` },
};
const askButton = (key: string, film: store.Film): Button =>
  ({ text: FILM_QUESTIONS[key]!.label, callback_data: `q:${key}:${film.id}` });
/** Buttons about a film; `similar` opens the list of similar ones, which comes from the database. */
const filmButtons = (film: store.Film, similar: Button) =>
  inPairs([...Object.keys(FILM_QUESTIONS).map((k) => askButton(k, film)), ...(film.has_similar ? [similar] : [])]);
const SIMILAR = '🍿 Схожі фільми';

// ---------- sections ----------

const GENRES: { id: string; label: string; genre: string }[] = [
  { id: 'drama', label: 'Драма', genre: 'Drama' },
  { id: 'comedy', label: 'Комедія', genre: 'Comedy' },
  { id: 'thriller', label: 'Трилер', genre: 'Thriller' },
  { id: 'action', label: 'Бойовик', genre: 'Action' },
  { id: 'romance', label: 'Романтика', genre: 'Romance Film' },
  { id: 'crime', label: 'Кримінал', genre: 'Crime Fiction' },
  { id: 'adventure', label: 'Пригоди', genre: 'Adventure' },
  { id: 'family', label: 'Сімейні', genre: 'Family Film' },
  { id: 'horror', label: 'Жахи', genre: 'Horror' },
  { id: 'fantasy', label: 'Фентезі', genre: 'Fantasy' },
  { id: 'mystery', label: 'Детектив', genre: 'Mystery' },
  { id: 'scifi', label: 'Фантастика', genre: 'Science Fiction' },
];
const PAGE = 8;

function filmCard(film: store.Film, list: string[] = []) {
  const plot = film.plot.replace(/\s+/g, ' ').trim();
  return {
    text: [
      `🎬 <b>${escapeHtml(filmName(film))}</b>`,
      film.genres.length ? `Жанри: ${escapeHtml(film.genres.slice(0, 5).join(', '))}` : '',
      film.runtime_min ? `Тривалість: ${Math.round(film.runtime_min)} хв` : '',
      `\n<blockquote expandable>${escapeHtml(short(plot, 1500))}</blockquote>`, // a few lines, the rest opens on a tap
      `\n<a href="${escapeHtml(film.source_url)}">Вікіпедія</a>`,
    ].filter(Boolean).join('\n'),
    rows: filmButtons(film, open(SIMILAR, 'similar', film.id, ...list)),
  };
}

export const SECTIONS: Section[] = [
  {
    id: HOME, description: 'Головне меню',
    render: async (viewer) => ({ text: texts.menu, rows: children(HOME, viewer) }),
  },
  {
    id: 'genres', menu: '🎭 За жанром', style: 'primary', description: 'Фільми за жанром',
    render: async () => ({ text: '<b>Який жанр?</b>', rows: inPairs(GENRES.map((g) => open(g.label, 'genre', g.id))) }),
  },
  {
    id: 'genre', parent: 'genres',
    render: async (_, [id, pageArg]) => {
      const genre = GENRES.find((g) => g.id === id) ?? GENRES[0]!;
      const { total } = await store.filmsByGenre(genre.genre, 0, 0);
      const pages = Math.max(1, Math.ceil(total / PAGE));
      const page = Math.min(pages - 1, Math.max(0, Math.trunc(Number(pageArg)) || 0));
      const { films } = await store.filmsByGenre(genre.genre, page * PAGE, PAGE);
      const turn = [
        ...(page > 0 ? [open('◀️', 'genre', genre.id, page - 1)] : []),
        ...(page < pages - 1 ? [open('▶️', 'genre', genre.id, page + 1)] : []),
      ];
      return {
        text: `<b>${genre.label}</b> · сторінка ${page + 1} з ${pages}\nСпочатку найкасовіші.`,
        rows: [...films.map((f) => [open(short(filmName(f)), 'film', f.id, genre.id, page)]), ...(turn.length ? [turn] : [])],
      };
    },
  },
  {
    id: 'film',
    render: async (_, [id, genre, page]) => {
      const film = await store.filmById(Number(id));
      return {
        ...(film ? filmCard(film, genre ? [genre, page ?? '0'] : []) : { text: 'Такого фільму в базі немає.' }),
        ...(genre && { back: open('⬅️ До списку', 'genre', genre, page ?? 0) }),
      };
    },
  },
  {
    id: 'similar',
    render: async (_, [id, ...list]) => {
      const film = await store.filmById(Number(id));
      if (!film) return { text: 'Такого фільму в базі немає.' };
      const films = await store.similarFilms(film.id);
      return {
        text: `🍿 <b>Схожі на ${escapeHtml(filmName(film))}</b>\nЗа сюжетом і жанрами. Натисніть, щоб відкрити картку.`,
        rows: films.map((f) => [open(short(filmName(f)), 'film', f.id)]),
        back: open('⬅️ До фільму', 'film', film.id, ...list),
      };
    },
  },
  {
    id: 'random', menu: '🎲 Випадковий', style: 'primary', description: 'Випадковий фільм',
    render: async () => {
      const film = await store.randomFilm();
      if (!film) return { text: 'У базі ще немає фільмів.' };
      const card = filmCard(film);
      return { ...card, rows: [...card.rows, [{ ...open('🎲 Ще один', 'random'), style: 'primary' }]] };
    },
  },
  {
    id: 'history', menu: '🕘 Мої питання', description: 'Останні питання й відповіді',
    render: async ({ tgId }) => {
      const asked = await store.history(tgId);
      return asked.length
        ? { text: '<b>Ваші останні питання</b>\nНатисніть, щоб знову побачити відповідь.', rows: asked.map((q) => [open(short(q.question), 'answer', q.id)]) }
        : { text: 'Ви ще нічого не питали. Просто напишіть мені, який фільм шукаєте.' };
    },
  },
  {
    id: 'answer', parent: 'history',
    render: async ({ tgId }, [id]) => {
      const q = await store.historyItem(tgId, Number(id));
      return { text: q ? `<b>${escapeHtml(q.question)}</b>\n\n${answerToHtml(q.answer)}` : 'Цього питання вже немає.' };
    },
  },
  { id: 'more', menu: '⋯ Ще', render: async (viewer) => ({ text: '<b>Ще</b>', rows: children('more', viewer) }) },
  {
    id: 'limits', parent: 'more', menu: '📊 Мої ліміти', description: 'Скільки питань лишилось',
    render: async ({ tgId, isAdmin }) => ({ text: texts.usage(await store.usage(tgId), isAdmin) }),
  },
  {
    id: 'new', parent: 'more', menu: '🧹 Нова розмова', description: 'Забути попередні питання',
    render: async ({ tgId }) => {
      await store.forgetConversation(tgId);
      return { text: texts.newConversation };
    },
  },
  { id: 'help', parent: 'more', menu: '❓ Як питати', description: 'Як користуватись', render: async () => ({ text: texts.help }) },

  { // Admin
    id: 'admin', parent: 'more', menu: '🛠 Адмін', adminOnly: true,
    render: async (viewer) => ({ text: `<b>Адмін</b>\n${texts.adminOnlyCommands}`, rows: children('admin', viewer) }),
  },
  {
    id: 'users', parent: 'admin', menu: '👤 Користувачі', adminOnly: true, description: 'Користувачі й доступ',
    render: async ({ tgId }) => ({ text: texts.userList(await store.listUsers(), tgId) }),
  },
  {
    id: 'stats', parent: 'admin', menu: '📈 Статистика', adminOnly: true, description: 'Статистика за сьогодні',
    render: async () => ({ text: texts.stats(await store.todayStats(), requestQuota()) }),
  },
  {
    id: 'errors', parent: 'admin', menu: '⚠️ Помилки', adminOnly: true, description: 'Останні проблеми',
    render: async () => ({ text: texts.errorList(recentProblems()) }),
  },
];

/** Draws a section. One that is unknown (a button of an older version) or not allowed becomes the main menu. */
export async function render(id: string, viewer: Viewer, args: string[] = []): Promise<Screen> {
  const section = SECTIONS.find((s) => s.id === id && (viewer.isAdmin || !s.adminOnly)) ?? SECTIONS[0]!;
  const { text, rows = [], back } = await section.render(viewer, args);
  if (section.id === HOME) return { text, rows };
  const backButton = back ?? (section.parent ? open('⬅️ Назад', section.parent) : undefined);
  return { text, rows: [...rows, [...(backButton ? [backButton] : []), open('🏠 Меню', HOME)]] };
}

/** "/genres" -> "genres", when there is such a command. */
export function commandSection(message: string, viewer: Viewer): string | undefined {
  const name = message.match(/^\/([a-z]+)$/)?.[1];
  return SECTIONS.find((s) => s.id === name && s.description && (viewer.isAdmin || !s.adminOnly))?.id;
}

/** What Telegram's "Menu" button lists. */
export const commandList = (isAdmin: boolean) =>
  SECTIONS.filter((s) => s.description && (isAdmin || !s.adminOnly)).map((s) => ({ command: s.id, description: s.description! }));

/** Buttons under an answer: questions about its film, or a choice when it names several. */
export async function answerButtons(answer: string, titles: string[]): Promise<Button[][]> {
  const films = (await store.filmsNamed(titles)).filter((f) => !f.release_year || answer.includes(String(f.release_year)));
  const about = films.length === 1
    ? filmButtons(films[0]!, openBelow(SIMILAR, 'similar', films[0]!.id))
    : films.slice(0, 5).map((f) => [openBelow(`🎬 ${short(filmName(f))}`, 'film', f.id)]);
  return [...about, [openBelow('🏠 Меню', HOME)]];
}

/** The question behind a "q:…" button. */
export async function buttonQuestion(key: string, filmId: number): Promise<{ question: string; film: { id: number; focus: string } } | undefined> {
  const q = Object.hasOwn(FILM_QUESTIONS, key) ? FILM_QUESTIONS[key] : undefined;
  const film = q && await store.filmById(filmId);
  return film && { question: q.question(filmName(film)).slice(0, botConfig.maxQuestionChars), film: { id: film.id, focus: q.focus } };
}
