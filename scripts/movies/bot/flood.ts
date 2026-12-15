// Counts events in a sliding window, in memory: it protects the database, so it must not need the database.

export type Verdict = 'ok' | 'first_over' | 'over';

export function createLimiter(max: number, windowMs: number) {
  const seen = new Map<number | string, { times: number[]; told: boolean }>();
  return {
    /** 'first_over' once per burst, so the sender can be told one time and not on every message. */
    hit(key: number | string, now = Date.now()): Verdict {
      if (seen.size > 5000) for (const [k, s] of seen) if (now - (s.times.at(-1) ?? 0) > windowMs) seen.delete(k);
      const s = seen.get(key) ?? { times: [], told: false };
      seen.set(key, s);
      s.times = s.times.filter((t) => now - t < windowMs);
      if (s.times.length < max) {
        s.times.push(now); // refused events don't count, or flooding would extend its own lockout
        s.told = false;
        return 'ok';
      }
      const verdict = s.told ? 'over' : 'first_over';
      s.told = true;
      return verdict;
    },
  };
}
