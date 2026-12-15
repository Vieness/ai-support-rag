// Postgres connections, one small pool per database role.
// The port is published on 127.0.0.1 only (docker-compose.yml), passwords come from .env.
import pg from 'pg';
import { env, requireEnv } from './env.ts';

export type Role = 'support_owner' | 'support_app' | 'support_agent' | 'support_ui';

const PASSWORD_VAR: Record<Role, string> = {
  support_owner: 'SUPPORT_OWNER_PASSWORD',
  support_app: 'SUPPORT_APP_PASSWORD',
  support_agent: 'SUPPORT_AGENT_PASSWORD',
  support_ui: 'SUPPORT_UI_PASSWORD',
};

const pools = new Map<Role, pg.Pool>();

export function db(role: Role = 'support_owner'): pg.Pool {
  let pool = pools.get(role);
  if (!pool) {
    pool = new pg.Pool({
      host: env.PGHOST ?? '127.0.0.1',
      port: Number(env.PGPORT ?? 5432),
      database: 'support',
      user: role,
      password: requireEnv(PASSWORD_VAR[role], 'Run: npm run secrets'),
      max: 4,
      application_name: 'support-scripts',
      connectionTimeoutMillis: 5_000,
    });
    // An idle connection dropped by a Postgres restart is an 'error' event; unhandled, it would end the process.
    pool.on('error', (e) => console.error(`Postgres connection lost (${role}): ${e.message}`));
    pools.set(role, pool);
  }
  return pool;
}

/** Runs fn inside BEGIN ... COMMIT (or ROLLBACK on error / when rollback is true). */
export async function transaction<T>(
  role: Role,
  fn: (client: pg.PoolClient) => Promise<T>,
  { rollback = false } = {},
): Promise<T> {
  const client = await db(role).connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query(rollback ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function closeDb(): Promise<void> {
  await Promise.all([...pools.values()].map((p) => p.end()));
  pools.clear();
}

/** Readable message for connection problems (stack not running, wrong password). */
export function describeDbError(e: unknown): string {
  const err = e as { code?: string; message?: string };
  if (err.code === 'ECONNREFUSED') return 'Postgres is not reachable on 127.0.0.1:5432. Start it: docker compose up -d postgres';
  if (err.code === '28P01') return `Postgres rejected the password: ${err.message}. Check the SUPPORT_*_PASSWORD values in .env`;
  return err.message ?? String(e);
}
