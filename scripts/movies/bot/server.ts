// HTTP service for the movie bot, called only by n8n inside the docker network.
//   POST /telegram  body: Telegram update        -> { actions, job? }
//   POST /ask       body: { job_id }             -> { actions }   (runs the agent; can take a minute)
//   POST /undelivered  body: { chat_id, text, error }  (a reply Telegram refused)
//   GET  /health
// Every POST needs the X-Api-Key header (MOVIE_AGENT_API_KEY).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { AGENT_VERSION, answerAboutFilm, runAgent } from '../agent-core.ts';
import { embedOne } from '../lib/llm.ts';
import { closeDb, db } from '../../lib/db.ts';
import { botConfig } from './config.ts';
import { log } from './log.ts';
import { startMonitor } from './monitor.ts';
import { deliverScreens, registerCommands, statusLine } from './screens.ts';
import { answerJob, handleUpdate, undelivered, type Deps, type TgUpdate } from './handler.ts';

const deps: Deps = {
  statusLine,
  runAgent: (q, earlier, onStep) => runAgent(q, {
    quiet: true,
    onStep,
    history: earlier.flatMap((t) => [{ role: 'user' as const, content: t.question }, { role: 'assistant' as const, content: t.answer }]),
  }),
  aboutFilm: (filmId, question, focus, onStep) => answerAboutFilm(filmId, question, focus, { onStep }),
  embed: embedOne,
  agentVersion: AGENT_VERSION,
};

const MAX_BODY = 64 * 1024;

function authorized(req: IncomingMessage): boolean {
  const given = Buffer.from(String(req.headers['x-api-key'] ?? ''));
  const expected = Buffer.from(botConfig.apiKey ?? '');
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
    parts.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/health') {
      await db('support_app').query('SELECT 1');
      return send(res, 200, { ok: true, agent_version: AGENT_VERSION, admin: Boolean(botConfig.adminId) });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    const body = await readJson(req);
    if (req.url === '/telegram') return send(res, 200, await deliverScreens(await handleUpdate(body as TgUpdate, deps)));
    if (req.url === '/ask') {
      const jobId = (body as { job_id?: unknown }).job_id;
      return send(res, 200, typeof jobId === 'string' ? await deliverScreens(await answerJob(jobId, deps)) : { actions: [] });
    }
    if (req.url === '/undelivered') return send(res, 200, { result: await undelivered(body as Record<string, unknown>) });
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    log('ERROR', 'http', `${req.method} ${req.url}: ${(e as Error).message}`);
    send(res, status, { error: status === 500 ? 'internal error' : (e as Error).message, actions: [] });
  }
});

if (!botConfig.apiKey) {
  log('ERROR', 'server', 'MOVIE_AGENT_API_KEY is not set: every request will be refused. Run: npm run secrets');
}
server.listen(botConfig.port, () => {
  log('INFO', 'server', `movie-agent listening on :${botConfig.port} · agent ${AGENT_VERSION} · ` +
    `admin ${botConfig.adminId ? 'set' : 'NOT set (setup mode)'} · budget ${botConfig.dailyTokens} tokens/day`);
  startMonitor();
  void registerCommands();
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close();
    void closeDb().finally(() => process.exit(0));
  });
}
