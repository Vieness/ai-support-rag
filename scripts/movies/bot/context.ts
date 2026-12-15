// Does a question make sense on its own, or only after the previous one ("how does it end?")?
// Asked only when there are earlier questions, and only the answer cache depends on it: the same words mean another film in another conversation, so a dependent
// question is neither looked up nor saved. The agent gets the conversation either way. A wrong "dependent" costs
// tokens, a wrong "independent" could show a wrong answer, so doubtful questions count as dependent.

// Words that point back at something said before.
const POINTING = new Set((
  'він вона воно вони його її їх йому їй їм ним нею ними нього неї них цей ця це ці цього цієї цих цьому цій цим той та ті того тієї '
  + 'там тут тоді ще інший інша інше інші іншого іншу схожий схоже схожі такий таке такі далі потім '
  + 'it its he she they him her them his their this that these those there another other others similar else same more then next'
).split(' '));

const DESCRIBES_FILM = /(^| )(фільм|кіно|стрічка|мультфільм|movie|film|cartoon)\S* (про|де|в якому|у якому|з|about|where|with|in which)( |$)/;
const SHORT = 5;
const MEDIUM = 8;

export function dependsOnContext(question: string): boolean {
  const words = question.toLowerCase().replace(/[^\p{L}\p{N}'’]+/gu, ' ').trim().split(' ');
  if (words.length <= MEDIUM && words.some((w) => POINTING.has(w))) return true;
  if (words.length > SHORT) return false;
  if (DESCRIBES_FILM.test(words.join(' '))) return false;
  // A short question stands alone only when it names a film: quotes, digits, a capital letter past the first word,
  // or a Latin title inside a Ukrainian question.
  const namesFilm = /["«“„\d]/.test(question) || /\s\p{Lu}/u.test(question.trim())
    || (/[а-яіїєґ]/i.test(question) && /[a-z]{3,}/i.test(question));
  return !namesFilm;
}
