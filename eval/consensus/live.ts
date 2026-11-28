// Live mode: three model sessions, one per lens, on one disposable board. Makes real
// provider calls, so it runs only when asked, with an exact model and hard caps.
//
//   node eval/consensus/live.ts --model anthropic/claude-haiku-4-5-20251001
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { brief, close, grade, launch, lenses, workspace } from './consensus.ts';
import type { Lens } from './consensus.ts';

const { values } = parseArgs({ options: {
  model: { type: 'string' }, dispatches: { type: 'string', default: '30' },
  timeout: { type: 'string', default: '420' }, traces: { type: 'string' },
} });
const maxDispatches = Number(values.dispatches);
const timeoutSeconds = Number(values.timeout);
if (!values.model || !/^[a-z0-9][a-z0-9-]*\/.+$/i.test(values.model) || !Number.isInteger(maxDispatches) || maxDispatches < 1 || maxDispatches > 60 ||
    !Number.isInteger(timeoutSeconds) || timeoutSeconds < 60 || timeoutSeconds > 900) {
  console.error('usage: node eval/consensus/live.ts --model <provider/model> [--dispatches 1-60, default 30] [--timeout 60-900 seconds, default 420] [--traces <dir>]');
  process.exit(2);
}
const model = values.model;
console.error(`Up to ${lenses.length * maxDispatches} provider calls to ${model} (${lenses.length} sessions x ${maxDispatches}, 1,024 output tokens each), ${timeoutSeconds}s per session.`);

const runner = resolve(import.meta.dirname, '../board-handoff/runner/session.ts');
// Only the selected provider's key and the operator's OMP auth directory reach a session; never a board URL, token or the real HOME.
const providerKeys: Record<string, string[]> = { anthropic: ['ANTHROPIC_API_KEY'], openai: ['OPENAI_API_KEY'], openrouter: ['OPENROUTER_API_KEY'], google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] };

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
type Trace = Array<{ role: string }>;
/** `error` is set when the session did not run to the end. What it did before that still counts toward the cost. */
type Outcome = { lens: Lens; error?: string; speaker?: string; calls?: number; final?: string; usage?: Usage; trace?: Trace };

function session(lens: Lens, cwd: string, env: NodeJS.ProcessEnv, request: object): Promise<Outcome> {
  const { promise, resolve: settle } = Promise.withResolvers<Outcome>();
  const child = spawn('bun', [runner], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  // The session aborts its own turn at the timeout; this is the backstop for a runtime that does not return.
  const backstop = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } }, (timeoutSeconds + 30) * 1000);
  child.once('error', error => { clearTimeout(backstop); settle({ lens, error: error.message }); });
  child.once('close', code => {
    clearTimeout(backstop);
    // The runner prints one safe line on failure; provider and credential detail never reaches its stderr.
    if (code !== 0) { settle({ lens, error: stderr.trim().split('\n').at(-1)?.slice(0, 200) || `session exited with status ${code}` }); return; }
    try {
      const output = JSON.parse(stdout) as { model: string; stopReason: string; infrastructureError?: string; speaker: string; final: string; usage: Usage; trace: Trace };
      if (output.model !== model) throw new Error(`served by ${output.model}`);
      settle({
        lens, speaker: output.speaker, final: output.final, usage: output.usage, trace: output.trace,
        calls: output.trace.filter(entry => entry.role === 'assistant').length,
        // A turn cut off inside a tool call still returns its last message; that is not a session that finished.
        error: output.infrastructureError ?? (output.stopReason === 'stop' ? undefined : `the turn did not end (${output.stopReason})`),
      });
    } catch (error) { settle({ lens, error: error instanceof Error ? error.message : 'unreadable session output' }); }
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(request));
  return promise;
}

const board = await workspace();
let exit = 2;
try {
  const started = Date.now();
  const channel = 'omp/consensus';
  const launcher = board.as('consensus-launcher');
  const goal = await launch(launcher, channel);
  const env = { ...board.env };
  delete env.OMP_BOARD_URL; // The runner takes the board from its request, never from its environment.
  for (const key of [...providerKeys[model.slice(0, model.indexOf('/'))] ?? [], 'EVAL_OMP_AUTH_DIR']) if (process.env[key]) env[key] = process.env[key];
  const outcomes = await Promise.all(lenses.map(lens => {
    const cwd = join(board.root, `session-${lens}`);
    mkdirSync(cwd);
    return session(lens, cwd, env, { url: board.url, model, prompt: brief(channel, goal, lens), timeoutMs: timeoutSeconds * 1000, maxDispatches, skills: ['board', 'board-consensus'] });
  }));
  const verdict = grade(board.ledger(), goal);
  const sessionFailed = outcomes.some(({ error }) => error !== undefined);
  const closing = sessionFailed ? undefined : await close(launcher, goal, verdict);
  if (values.traces) {
    mkdirSync(values.traces, { recursive: true });
    for (const { lens, trace } of outcomes) if (trace) writeFileSync(join(values.traces, `${lens}.json`), JSON.stringify(trace, null, 1));
  }
  const usage = outcomes.flatMap(outcome => outcome.usage ? [outcome.usage] : []);
  console.log(JSON.stringify({
    model, goal, seconds: Math.round((Date.now() - started) / 1000),
    complete: verdict.complete, ratified: verdict.ratified, closing: closing ?? null,
    findings: verdict.findings, objections: verdict.objections, steps: verdict.steps,
    sessions: outcomes.map(({ lens, speaker, calls, final, error }) => ({ lens, speaker, calls, final, error })),
    providerCalls: outcomes.reduce((sum, { calls = 0 }) => sum + calls, 0),
    tokens: usage.reduce((sum, { totalTokens }) => sum + totalTokens, 0),
    costUSD: Number(usage.reduce((sum, { cost }) => sum + cost.total, 0).toFixed(4)),
  }, null, 1));
  // 0: the record is complete (ratified, or dissent recorded). 1: a step is missing or misplaced. 2: a session did not run to the end.
  exit = sessionFailed ? 2 : verdict.complete ? 0 : 1;
} finally {
  await board.stop();
}
process.exit(exit);
