import { Console, Effect, FileSystem, Option, Schema, String as Str } from 'effect';
import { Digest } from 'effect/crypto';
import { checkChannel, endpoint, localBoard } from './board.ts';
import { dispatchOnce, type Dispatched } from './dispatch.ts';
import { Refused } from './errors.ts';
import { path } from './path.ts';
import { runtime } from './runtime.ts';
import type { RunWorker } from './worker.ts';
import { prepareWorker } from './worker.ts';

const usage = 'Usage: dispatcher/run --once omp/queue /absolute/offline-worker';
const stopped = 'Dispatcher stopped: check invocation, sandbox prerequisites, and local Board access. Read the task state before retrying.';
const missing = 'Local Board credential missing or invalid.';

const decoder = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ token: Schema.Unknown })));

const refused = (message: string) => Refused.make({ message });

function argumentCheck(argv: readonly string[]): Effect.Effect<{ channel: string; worker: string }, Refused> {
  return Effect.gen(function*() {
    if (argv.length !== 5 || argv[2] !== '--once') return yield* refused(usage);
    const [, , , channel, worker] = argv;
    yield* Effect.try({ try: () => checkChannel(channel), catch: () => refused(usage) });
    return { channel, worker };
  });
}

const credentialKey = (): Effect.Effect<string, Refused, Digest.Digest> => Effect.gen(function*() {
  const digest = yield* Digest.Digest;
  const hex = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(endpoint));
  return Str.slice(0, 32)(hex);
}).pipe(Effect.mapError(() => refused(missing)));

/** Read the saved local Board credential without echoing its contents. */
function credential(): Effect.Effect<string, Refused, FileSystem.FileSystem | Digest.Digest> {
  return Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem;
    const env = process.env;
    const xdg = env.XDG_CONFIG_HOME;
    const home = env.HOME;
    const config = xdg !== undefined && xdg !== '' && path.isAbsolute(xdg) ? xdg : path.join(home !== undefined && home !== '' ? home : '', '.config');
    const file = path.join(config, 'board', 'local', `${yield* credentialKey()}.json`);
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => refused(missing)));
    const decoded = decoder(text);
    if (Option.isNone(decoded) || typeof decoded.value.token !== 'string') return yield* refused(missing);
    return decoded.value.token;
  });
}

/** Both reports go to this invocation's stderr and nowhere else. */
const diagnose = (source: 'preflight' | 'worker', detail: string) =>
  Console.error(`${source === 'preflight' ? 'Sandbox preflight' : 'Offline worker'}: ${detail}`);

function mainEffect(channel: string, worker: string, shutdown: AbortSignal): Effect.Effect<Dispatched, Refused, FileSystem.FileSystem | Digest.Digest> {
  return Effect.gen(function*() {
    // A worker report is untrusted and may quote task text; the launcher already
    // bounds it and reduces it to printable ASCII.
    const run: RunWorker = yield* Effect.tryPromise({
      try: () => prepareWorker(worker, shutdown, diagnose),
      catch: error => refused(error instanceof Error ? error.message : 'Worker preparation failed.'),
    });
    const token = yield* credential();
    return yield* Effect.tryPromise({
      try: () => dispatchOnce({ claimNext: localBoard(channel, token)(globalThis.fetch), run, shutdown }),
      catch: error => refused(error instanceof Error ? error.message : 'Dispatch failed.'),
    });
  });
}

function signals(): Effect.Effect<AbortSignal, never, never> {
  const controller = new AbortController();
  return Effect.sync(() => {
    const stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return controller.signal;
  });
}

const program = Effect.gen(function*() {
  const { channel, worker } = yield* argumentCheck(process.argv);
  const shutdown = yield* signals();
  const result = yield* mainEffect(channel, worker, shutdown);
  yield* Console.log(`Dispatcher: ${result}.`);
  if (result === 'lost' || result === 'failed') process.exitCode = 1;
});

// Never print Board bodies, task text, or arbitrary exception strings. The only
// worker output printed is the bounded stderr tail reported through `diagnose`.
runtime.runPromise(program).catch(() => {
  process.stderr.write(stopped + '\n');
  process.exitCode = 1;
});
