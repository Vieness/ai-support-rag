// The answer language is decided in code: models drift into a third language
// (Russian, in our tests) when told "reply in the question's language".
export type AnswerLanguage = 'Ukrainian' | 'English';

export const answerLanguage = (text: string): AnswerLanguage => (/[а-яіїєґ]/i.test(text) ? 'Ukrainian' : 'English');
