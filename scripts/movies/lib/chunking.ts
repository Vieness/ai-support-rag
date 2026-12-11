// Splitting plots into searchable pieces.

const MAX_WORDS = 180;
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

/**
 * Split a plot into sentences, then pack sentences into chunks of ~MAX_WORDS,
 * repeating the last sentence of a chunk at the start of the next one (overlap),
 * so an event described across the boundary is still found.
 */
export function chunkPlot(plot: string): string[] {
  const sentences = plot.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+(?=["'(A-Z0-9])/).filter(Boolean);
  const chunks: string[] = [];
  let cur: string[] = [];
  let count = 0;
  for (const s of sentences) {
    const n = words(s);
    if (count + n > MAX_WORDS && cur.length) {
      chunks.push(cur.join(' '));
      const last = cur[cur.length - 1]!;
      cur = words(last) < MAX_WORDS / 3 ? [last] : []; // overlap: carry one short sentence over
      count = cur.length ? words(last) : 0;
    }
    cur.push(s);
    count += n;
  }
  if (cur.length) chunks.push(cur.join(' '));
  return chunks;
}

/** Header embedded with every chunk ("contextual retrieval"): a chunk alone often never names the film. */
export function contextHeader(f: { title: string; release_year: number | null; genres: string[] }): string {
  const year = f.release_year ? ` (${f.release_year})` : '';
  const genres = f.genres.length ? ` — ${f.genres.slice(0, 5).join(', ')}` : '';
  return `${f.title}${year}${genres}`;
}
