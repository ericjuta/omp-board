import { createRequire } from 'node:module';
import { Deferred, Duration, Effect, Exit, Fiber, Option, Ref, Scope, Stream, String as Str } from 'effect';
import type { PlatformError } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { path } from '../src/path.ts';
import { runtime } from '../src/runtime.ts';

/** A running disposable board: its loopback URL and a stop that ends the server. */
export interface ServedBoard {
  url: string;
  stop(): Promise<void>;
}

const ready = /http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board/;
const startupMs = 10_000;

/**
 * Start the locked `vb serve` on a free loopback port and return its board URL.
 * Nothing of a real board is inherited: the caller supplies the whole environment.
 * The port comes from the server after it has bound and written its local token file.
 */
const serveEffect = (data: string, env: NodeJS.ProcessEnv, cwd: string): Effect.Effect<ServedBoard, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    // The server outlives this program: the caller's `stop` closes this scope,
    // which ends the child and every stream fiber forked into it.
    const scope = Scope.makeUnsafe();
    const log = yield* Ref.make('');
    const found = Deferred.makeUnsafe<string, never>();
    const exited = Deferred.makeUnsafe<void, never>();
    const script = path.join(path.dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
    const handle = yield* Scope.provide(scope)(ChildProcess.make(process.execPath, [script, 'serve', '--port', '0', '--dir', data, '--no-inspect', '--no-open'], {
      cwd,
      env,
      extendEnv: false,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      // Not a detached group: the legacy stop signalled this child alone.
      detached: false,
    })).pipe(Effect.catchTag('PlatformError', error => Effect.die(new Error(`vb serve did not start:\n${error.message}`))));
    const stopEffect = handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.andThen(Scope.close(scope, Exit.void)));
    const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>): Effect.Effect<void> =>
      Stream.runForEach(Stream.decodeText(stream), text => Effect.gen(function*() {
        const all = yield* Ref.updateAndGet(log, current => current + text);
        const match = Str.match(ready)(all);
        if (Option.isNone(match)) return;
        yield* Deferred.succeed(found, match.value[0]).pipe(Effect.ignore);
      })).pipe(Effect.ignore);
    const out = yield* Effect.forkIn(drain(handle.stdout), scope);
    const err = yield* Effect.forkIn(drain(handle.stderr), scope);
    yield* Effect.forkIn(Effect.gen(function*() {
      yield* handle.exitCode.pipe(Effect.exit);
      yield* Deferred.succeed(exited, undefined).pipe(Effect.ignore);
    }), scope);

    const urlArm = Deferred.await(found).pipe(Effect.map(url => ({ kind: 'url' as const, url })));
    // A server that exits first has already closed its stdio, so the log is whole.
    const exitArm = Effect.gen(function*() {
      yield* Deferred.await(exited);
      yield* Fiber.join(out);
      yield* Fiber.join(err);
      return { kind: 'exit' as const };
    });
    const settled = yield* Effect.timeoutOption(Effect.raceFirst(urlArm, exitArm), Duration.millis(startupMs));
    if (Option.isNone(settled)) {
      const text = yield* Ref.get(log);
      yield* stopEffect;
      return yield* Effect.die(new Error(`vb serve did not start:\n${text}`));
    }
    if (settled.value.kind === 'exit') {
      const text = yield* Ref.get(log);
      yield* stopEffect;
      return yield* Effect.die(new Error(`vb serve exited:\n${text}`));
    }
    return { url: settled.value.url, stop: () => runtime.runPromise(stopEffect) };
  });

export function serveBoard(data: string, env: NodeJS.ProcessEnv, cwd: string): Promise<ServedBoard>;
export function serveBoard(env: NodeJS.ProcessEnv, cwd: string): (data: string) => Promise<ServedBoard>;
export function serveBoard(...args: unknown[]): unknown {
  if (typeof args[0] !== 'string') {
    const [env, cwd] = args as [NodeJS.ProcessEnv, string];
    return (data: string) => serveBoard(data, env, cwd);
  }
  const [data, env, cwd] = args as [string, NodeJS.ProcessEnv, string];
  return runtime.runPromise(serveEffect(data, env, cwd));
}
