// Movie agent CLI.
//
//   node scripts/movies/agent.ts "фільм, де злодії крадуть ідеї через сни"    one question, with the tool trace
//   node scripts/movies/agent.ts --chat                                       conversation (follow-up questions)
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { closeDb, describeDbError } from '../lib/db.ts';
import { config, type ChatMessage } from './lib/llm.ts';
import { runAgent, type AgentTrace } from './agent-core.ts';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { chat: { type: 'boolean' } } });

function printTrace(t: AgentTrace, ms: number): void {
  console.log(`\n${t.answer}\n`);
  console.log(`${config.groqModel} · ${t.steps} LLM call(s), ${t.toolCalls.length} tool call(s) · ` +
    `${t.usage.input} in / ${t.usage.output} out (${t.usage.reasoning} reasoning) tokens · ${(ms / 1000).toFixed(1)} s`);
}

async function main(): Promise<void> {
  if (values.chat) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let history: ChatMessage[] = [];
    console.log('Movie agent. Ask about films (plots up to 2012). Empty line to exit.');
    for (;;) {
      const q = (await rl.question('\n> ')).trim();
      if (!q) break;
      const t0 = Date.now();
      const trace = await runAgent(q, { history });
      history = trace.history.slice(-12); // keep the last turns only: old tool results cost tokens on every call
      printTrace(trace, Date.now() - t0);
    }
    rl.close();
    return;
  }
  const question = positionals.join(' ').trim();
  if (!question) {
    console.log('Usage: node scripts/movies/agent.ts "<question>"  |  node scripts/movies/agent.ts --chat');
    process.exitCode = 1;
    return;
  }
  const t0 = Date.now();
  printTrace(await runAgent(question), Date.now() - t0);
}

try {
  await main();
} catch (e) {
  console.error(describeDbError(e));
  process.exitCode = 1;
} finally {
  await closeDb();
}
