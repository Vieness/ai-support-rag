// Runs SQL through `docker compose exec postgres psql` (no local Postgres client needed).
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function psql(sql, { user = 'support_owner', tuplesOnly = false } = {}) {
  const args = ['compose', 'exec', '-T', '-e', 'PGCLIENTENCODING=UTF8', 'postgres',
    'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', 'support'];
  if (tuplesOnly) args.push('-A', '-t');
  const r = spawnSync('docker', args, { cwd: ROOT, input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const err = new Error((r.stderr || r.stdout || '').trim() || `psql exited with ${r.status}`);
    err.psql = true;
    throw err;
  }
  return r.stdout;
}
