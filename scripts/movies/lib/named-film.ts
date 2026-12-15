// Finds the film a question names ("чим закінчується Titanic?"), so that its plot can be given to the model at once
// instead of spending a call on "which tool do I need?". Only clear cases: anything doubtful returns undefined and
// the model decides as usual.
import { findFilms } from './search.ts';

const MAX_WORDS = 10; // longer questions describe a story, and a Latin word in them is rarely a title
const WANTS_OTHERS = /схож|подібн|на кшталт|\b(similar|like)\b/i; // about other films, this one's plot is no answer
const QUOTED = /["«“„]([^"»”“]{1,80})["»”“]/g;
// A Latin phrase inside a Cyrillic question.
const LATIN = /[A-Za-z0-9][A-Za-z0-9'’&:.,!\- ]*/g;
// Capitalised words past the first one in an English question, with the small words titles contain.
const CAPITALISED = /(?<=\s)[A-Z][\w'’:\-]*(?:\s(?:(?:of|the|and|a|in|on|to|for)\s)*[A-Z0-9][\w'’:\-]*)*/g;

/** The only title-like phrase of the question, with the year if it is given; undefined when there are none or several. */
export function titleIn(question: string): { title: string; year?: number } | undefined {
  if (WANTS_OTHERS.test(question) || question.trim().split(/\s+/).length > MAX_WORDS) return undefined;
  const quoted = [...question.matchAll(QUOTED)].map((m) => m[1]!);
  const found = quoted.length ? quoted
    : /\p{Script=Cyrillic}/u.test(question) ? (question.match(LATIN) ?? []).filter((p) => /[A-Za-z]/.test(p))
      : question.match(CAPITALISED) ?? [];
  if (found.length !== 1) return undefined;
  const phrase = found[0]!;
  // "Titanic (1997)", "Titanic 1997", "Titanic" (1997)
  const inside = phrase.match(/^(.+?)[\s(]+((?:19|20)\d\d)\)?$/);
  const after = question.slice(question.indexOf(phrase) + phrase.length).match(/^["»”“]?\s*\(?((?:19|20)\d\d)\b/);
  const year = inside?.[2] ?? after?.[1];
  const title = (inside?.[1] ?? phrase).trim().replace(/[\s,.!:\-]+$/, '');
  return title ? { title, ...(year && { year: Number(year) }) } : undefined;
}

/** The same, confirmed by the database: some film has exactly this title. `focus` is the rest of the question. */
export async function namedFilm(question: string): Promise<{ title: string; year?: number; focus: string } | undefined> {
  const named = titleIn(question);
  if (!named) return undefined;
  const films = await findFilms(named.title, named.year);
  if (!films.some((f) => f.title.toLowerCase() === named.title.toLowerCase())) return undefined;
  // Without the title: "The Last Samurai" must not read as a question about the last scene.
  return { ...named, focus: question.replace(named.title, ' ').replace(/\s+/g, ' ').trim() };
}
