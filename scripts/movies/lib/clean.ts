// Removes Wikipedia markup left in ~20% of the dataset's plots (<ref>, {{templates}}, [[links]]).
// Markup noise ends up inside embeddings and pulls the vectors away from the story.

export function cleanPlot(raw: string): string {
  let s = raw;
  s = s.replace(/<ref[^>]*\/>/gi, ' ');                         // <ref name="x" />
  s = s.replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, ' ');            // <ref>...</ref>
  s = s.replace(/<ref[^}<]*?\}\}/gi, ' ');                       // broken refs: "<ref nameX|url ...}}"
  s = s.replace(/<\/?[a-z][^>]*>/gi, ' ');                       // other html tags
  s = s.replace(/\{\{\s*'s\s*\}\}/g, "'s");                      // {{'s}} -> 's
  for (let i = 0; i < 3 && s.includes('{{'); i++) {
    s = s.replace(/\{\{[^{}]*\}\}/g, ' ');                       // {{templates}}, innermost first
  }
  s = s.replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, '$1');        // [[target|label]] -> label
  s = s.replace(/[{}]{2,}|\[\[|\]\]/g, ' ');                     // stray braces / brackets
  s = s.replace(/\s+([,.;:!?])/g, '$1').replace(/\(\s*\)/g, ' ');
  return s.replace(/\s{2,}/g, ' ').trim();
}

/** True when a plot still looks like it contains markup after cleaning. */
export const hasMarkup = (s: string): boolean => /<ref|\{\{|\}\}|\[\[|\]\]/i.test(s);
