// Live mode: three model sessions, one per lens, on one disposable board. Makes real
// provider calls, so it runs only when asked, with an exact model and hard caps.
//
//   node eval/consensus/live.ts --model anthropic/claude-haiku-4-5-20251001
import { parseArgs } from 'node:util';
import { Array as Arr, Clock, Console, Effect, Exit, Fiber, FileSystem, Option, Path, Record as Rec, Ref, Schema, Scope, Stream, String as Str } from 'effect';
import type { PlatformError } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { runtime } from '../../src/runtime.ts';
import { brief, close, grade, launch, lenses, workspace } from './consensus.ts';
import type { Lens, Verdict } from './consensus.ts';

const usage = 'usage: node eval/consensus/live.ts --model <provider/model> [--dispatches 1-60, default 30] [--timeout 60-900 seconds, default 420] [--traces <dir>]';

/** Only the selected provider's key and the operator's OMP auth directory reach a session; never a board URL, token or the real HOME. */
const providerKeys: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'], openai: ['OPENAI_API_KEY'], openrouter: ['OPENROUTER_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
};

const modelPattern = /^[a-z0-9][a-z0-9-]*\/.+$/i;

const Usage = Schema.Struct({
  input: Schema.Finite, output: Schema.Finite, cacheRead: Schema.Finite, cacheWrite: Schema.Finite,
  totalTokens: Schema.Finite, cost: Schema.Struct({ total: Schema.Finite }),
});
type Usage = typeof Usage.Type;
const Trace = Schema.Array(Schema.StructWithRest(Schema.Struct({ role: Schema.String }), [Schema.Record(Schema.String, Schema.Unknown)]));
type Trace = typeof Trace.Type;
/** `error` is set when the session did not run to the end. What it did before that still counts toward the cost. */
type Outcome = { lens: Lens; error?: string; speaker?: string; calls?: number; final?: string; usage?: Usage; trace?: Trace };

const SessionOutput = Schema.Struct({
  model: Schema.String,
  stopReason: Schema.String,
  infrastructureError: Schema.String.pipe(Schema.optional),
  speaker: Schema.String,
  final: Schema.String,
  usage: Usage,
  trace: Trace,
});
const decodeSession = Schema.decodeOption(Schema.fromJsonString(SessionOutput));

/** Exact JSON bytes for a report, formatted as the CLI has always printed it. */
const encode = (value: unknown, space?: number): string =>
  Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, space === undefined ? {} : { space }))(value));

type Caps = { model: string; dispatches: number; seconds: number; traces: string | undefined };

/** The operator's own environment, read at the CLI edge. */
const parentEnv = (): NodeJS.ProcessEnv => process.env;

/** Validate the flags exactly as the CLI always has: anything else is the usage line alone. */
function readCaps(): Caps {
  const { values } = parseArgs({ options: {
    model: { type: 'string' }, dispatches: { type: 'string', default: '30' },
    timeout: { type: 'string', default: '420' }, traces: { type: 'string' },
  } });
  const dispatches = Number(values.dispatches);
  const seconds = Number(values.timeout);
  const valid = values.model !== undefined && modelPattern.test(values.model) && Number.isInteger(dispatches) && dispatches >= 1 && dispatches <= 60 &&
    Number.isInteger(seconds) && seconds >= 60 && seconds <= 900;
  return valid && values.model !== undefined
    ? { model: values.model, dispatches, seconds, traces: values.traces }
    : { model: '', dispatches, seconds, traces: undefined };
}

const attempt = <A>(run: () => Promise<A>): Effect.Effect<A> => Effect.promise(run);

/** The last line of a child's stderr, bounded: the runner prints one safe line on failure. */
const lastLine = (stderr: string): string =>
  Option.flatMap(Arr.last(Str.split('\n')(Str.trim(stderr))), Option.fromNullishOr).pipe(Option.map(Str.slice(0, 200)), Option.getOrUndefined) ?? '';

type Launch = {
  lens: Lens; cwd: string; env: NodeJS.ProcessEnv; request: Uint8Array;
  model: string; seconds: number; runner: string;
};

/**
 * Run one model session in its own `bun` child, in its own process group. The session aborts
 * its own turn at the timeout; the backstop here kills the whole group if that runtime never
 * returns. Nothing is thrown: a session that did not run to the end is an Outcome with `error`.
 */
const session = ({ lens, cwd, env, request, model, seconds, runner }: Launch): Effect.Effect<Outcome, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const scope = Scope.makeUnsafe();
    const command = ChildProcess.make('bun', [runner], { cwd, env, extendEnv: false, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: true });
    const spawned = yield* command.pipe(Scope.provide(scope), Effect.exit);
    if (Exit.isFailure(spawned)) {
      yield* Scope.close(scope, Exit.void);
      return { lens, error: 'The session runtime could not start.' };
    }
    const handle = spawned.value;
    const out = yield* Ref.make('');
    const err = yield* Ref.make('');
    const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>, ref: Ref.Ref<string>) =>
      Effect.forkIn(Stream.runForEach(Stream.decodeText(stream), text => Ref.update(ref, current => current + text)).pipe(Effect.ignore), scope);
    const outFiber = yield* drain(handle.stdout, out);
    const errFiber = yield* drain(handle.stderr, err);
    const backstop = yield* Effect.forkIn(Effect.sleep((seconds + 30) * 1000).pipe(Effect.andThen(handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))), scope);
    yield* Effect.forkIn(Stream.run(Stream.make(request), handle.stdin).pipe(Effect.ignore), scope);
    const exit = yield* Effect.exit(handle.exitCode);
    yield* Fiber.interrupt(backstop).pipe(Effect.ignore);
    yield* Fiber.join(outFiber);
    yield* Fiber.join(errFiber);
    const [stdout, stderr] = [yield* Ref.get(out), yield* Ref.get(err)];
    yield* Scope.close(scope, Exit.void);
    const code = Exit.isSuccess(exit) ? exit.value : undefined;
    if (code !== 0) {
      const line = lastLine(stderr);
      // A signalled child has no code: Node reports `null`, and that is what the report has always said.
      return { lens, error: line === '' ? `session exited with status ${code === undefined ? 'null' : code}` : line };
    }
    const decoded = decodeSession(stdout);
    if (Option.isNone(decoded)) return { lens, error: 'unreadable session output' };
    const output = decoded.value;
    if (output.model !== model) return { lens, error: `served by ${output.model}` };
    return {
      lens, speaker: output.speaker, final: output.final, usage: output.usage, trace: output.trace,
      calls: Arr.length(Arr.filter(output.trace, entry => entry.role === 'assistant')),
      // A turn cut off inside a tool call still returns its last message; that is not a session that finished.
      error: output.infrastructureError ?? (output.stopReason === 'stop' ? undefined : `the turn did not end (${output.stopReason})`),
    };
  });

/** One report line for a session, as the JSON has always carried it. */
const summary = ({ lens, speaker, calls, final, error }: Outcome) => ({ lens, speaker, calls, final, error });

/** Everything a run writes to stdout, in the field order the report has always had. */
const report = (caps: Caps, goal: string, seconds: number, verdict: Verdict, outcomes: readonly Outcome[], closing: string | undefined) => {
  const usage = Arr.flatMap(outcomes, outcome => outcome.usage === undefined ? [] : [outcome.usage]);
  const calls = Arr.reduce(outcomes, 0, (sum, outcome) => sum + (outcome.calls ?? 0));
  const tokens = Arr.reduce(usage, 0, (sum, entry) => sum + entry.totalTokens);
  const cost = Arr.reduce(usage, 0, (sum, entry) => sum + entry.cost.total);
  return {
    model: caps.model, goal, seconds: Math.round(seconds / 1000),
    complete: verdict.complete, ratified: verdict.ratified, closing: closing ?? null,
    findings: verdict.findings, objections: verdict.objections, steps: verdict.steps,
    sessions: Arr.map(outcomes, summary),
    providerCalls: calls,
    tokens,
    costUSD: Number(cost.toFixed(4)),
  };
};

const body = (caps: Caps): Effect.Effect<number, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> => Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = yield* Clock.currentTimeMillis;
  const channel = 'omp/consensus';
  const board = yield* attempt(() => workspace());
  return yield* Effect.gen(function*() {
    const launcher = board.as('consensus-launcher');
    const goal = yield* attempt(() => launch(launcher, channel));
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Rec.toEntries<string, string | undefined>(board.env as Record<string, string | undefined>)) {
      if (key !== 'OMP_BOARD_URL') env[key] = value; // The runner takes the board from its request, never from its environment.
    }
    const provider = Arr.headNonEmpty(Str.split('/')(caps.model));
    for (const key of [...(providerKeys[provider] ?? []), 'EVAL_OMP_AUTH_DIR']) {
      const value = parentEnv()[key];
      if (value !== undefined && value !== '') env[key] = value;
    }
    const runner = path.resolve(import.meta.dirname, '../board-handoff/runner/session.ts');
    const outcomes = yield* Effect.all(Arr.map(lenses, lens => {
      const cwd = path.join(board.root, `session-${lens}`);
      const request = new TextEncoder().encode(encode({
        url: board.url, model: caps.model, prompt: brief(channel, goal, lens),
        timeoutMs: caps.seconds * 1000, maxDispatches: caps.dispatches, skills: ['board', 'board-consensus'],
      }));
      return fs.makeDirectory(cwd).pipe(
        Effect.catchTag('PlatformError', error => Effect.die(new Error(`The session directory could not be created: ${error.message}`))),
        Effect.andThen(session({ lens, cwd, env, request, model: caps.model, seconds: caps.seconds, runner })),
      );
    }), { concurrency: 'unbounded' });
    const verdict = grade(board.ledger(), goal);
    const sessionFailed = Arr.some(outcomes, outcome => outcome.error !== undefined);
    const closing = sessionFailed ? undefined : yield* attempt(() => close(launcher, goal, verdict));
    if (caps.traces !== undefined) {
      yield* fs.makeDirectory(caps.traces, { recursive: true });
      yield* Effect.forEach(outcomes, outcome => {
        if (outcome.trace === undefined) return Effect.void;
        return fs.writeFileString(path.join(caps.traces ?? '', `${outcome.lens}.json`), encode(outcome.trace, 1));
      }, { concurrency: 1 });
    }
    const elapsed = (yield* Clock.currentTimeMillis) - started;
    yield* Console.log(encode(report(caps, goal, elapsed, verdict, outcomes, closing), 1));
    // 0: the record is complete (ratified, or dissent recorded). 1: a step is missing or misplaced. 2: a session did not run to the end.
    return sessionFailed ? 2 : verdict.complete ? 0 : 1;
  }).pipe(Effect.ensuring(Effect.promise(() => board.stop())));
}).pipe(Effect.orDie);

const main = Effect.gen(function*() {
  const caps = readCaps();
  if (caps.model === '') {
    yield* Console.error(usage);
    yield* Effect.sync(() => { process.exitCode = 2; });
    return;
  }
  yield* Console.error(`Up to ${lenses.length * caps.dispatches} provider calls to ${caps.model} (${lenses.length} sessions x ${caps.dispatches}, 1,024 output tokens each), ${caps.seconds}s per session.`);
  const code = yield* body(caps);
  yield* Effect.sync(() => { process.exitCode = code; });
});

runtime.runPromise(main).catch(() => {
  process.stderr.write('Live consensus: the run could not be completed.\n');
  process.exitCode = 2;
});
