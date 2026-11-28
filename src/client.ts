import { createRequire } from 'node:module';
import { Duration, Effect, Option, Stream } from 'effect';
import type { PlatformError } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { configBase } from './endpoint.ts';
import { OutputOverflow, VbFailure } from './errors.ts';
import { path } from './path.ts';

/** The child's failure as the tool reports it: a code, whether it was killed, and a message. */
export type VbError = { code?: number | string; killed?: boolean; message: string };
export type VbResult = { error: VbError | null; stdout: string; stderr: string };

/** The installed vb CLI: the plugin never guesses another board client. */
export function cliPath(): string {
  return path.join(path.dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
}

/** The child environment: no provider credentials, no unrelated BOARD_ settings, no project cwd. */
export function vbEnv(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // A relative XDG_CONFIG_HOME is invalid. Do not pass it to vb, which would
  // otherwise resolve its token/lease store relative to the CLI's cwd.
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', XDG_CONFIG_HOME: configBase(parentEnv) };
  for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'NODE_EXTRA_CA_CERTS']) {
    const value = parentEnv[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

export type VbContext = {
  args: string[];
  stdin: string | undefined;
  timeout: number;
  url: string;
  profile: string;
  env: NodeJS.ProcessEnv;
  cli: string;
  signal: AbortSignal | undefined;
};

const maxBuffer = 8 * 1024 * 1024;
const cancelled = (message: string): VbResult => ({ error: { code: 'ABORT_ERR', killed: true, message }, stdout: '', stderr: '' });

function collect(stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>): Effect.Effect<string, PlatformError.PlatformError | OutputOverflow> {
  return Effect.gen(function*() {
    const decoder = new TextDecoder();
    let text = '';
    yield* Stream.runForEach(stream, chunk => {
      text += decoder.decode(chunk, { stream: true });
      return text.length > maxBuffer ? Effect.fail(OutputOverflow.make({})) : Effect.void;
    });
    return text + decoder.decode();
  });
}

/** @internal
 * Run one vb call. The child gets the caller's AbortSignal, so an OMP
 * cancellation kills it; a fiber interruption (timeout) closes the scope and
 * kills it too. The result carries the process outcome, never a rejection.
 */
export function execVb({ args, stdin, timeout, url, profile, env, cli, signal }: VbContext): Effect.Effect<VbResult, VbFailure, ChildProcessSpawner.ChildProcessSpawner> {
  const bytes = new TextEncoder().encode(stdin === undefined ? '' : stdin);
  const spawn = Effect.gen(function*() {
    const handle = yield* ChildProcess.make('node', [cli, '--url', url, '--as', profile, ...args], {
      cwd: path.dirname(cli),
      env,
      extendEnv: false,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      forceKillAfter: '1 second',
    });
    // A CLI that exits before consuming stdin must not turn EPIPE into the call's answer.
    yield* Effect.forkScoped(Stream.run(Stream.make(bytes), handle.stdin).pipe(Effect.ignore));
    const [stdout, stderr, code] = yield* Effect.all(
      [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
      { concurrency: 'unbounded' },
    );
    return { stdout, stderr, code };
  });
  const run = Effect.scoped(spawn).pipe(
    Effect.map(({ stdout, stderr, code }) => ({ error: code === 0 ? null : { code, message: stderr }, stdout, stderr })),
    Effect.catchTags({
      OutputOverflow: () => Effect.succeed({ error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'Result too large.' }, stdout: '', stderr: '' }),
      PlatformError: cause => Effect.succeed({
        error: { code: cause.reason._tag === 'NotFound' ? 'ENOENT' : 'PlatformError', message: cause.message },
        stdout: '', stderr: '',
      }),
    }),
    Effect.mapError(cause => VbFailure.make({ cause })),
  );
  const timed = Effect.timeoutOption(run, Duration.millis(timeout)).pipe(
    Effect.map(Option.match({
      onNone: () => ({ error: { killed: true, message: 'Call timed out.' }, stdout: '', stderr: '' }),
      onSome: result => result,
    })),
  );
  const aborted = Effect.callback<VbResult>(resume => {
    if (signal === undefined) return;
    if (signal.aborted) {
      resume(Effect.succeed(cancelled('Cancelled.')));
      return;
    }
    const onAbort = () => resume(Effect.succeed(cancelled('Cancelled.')));
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', onAbort));
  });
  return Effect.raceFirst(timed, aborted);
}
