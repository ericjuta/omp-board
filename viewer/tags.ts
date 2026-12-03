import { Effect, Option, Schema, Stream, String as Str } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { Refused, refused } from './failure.ts';
import { runtime } from './runtime.ts';
import { nodesByAddress, TAG_REFRESH_MS, type TailnetStatus } from './wire.ts';

export { nodesByAddress };

const decodeStatus = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
// `tailscale status --json` is a few kilobytes; the old call capped it at 8 MiB.
const statusLimit = 8 * 1024 * 1024;
const statusTimeout = 3_000;

/** Read the tailnet as `tailscale status --json` reports it; anything else is a refusal. */
const readStatus = (bin: string): Effect.Effect<string, Refused, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const handle = yield* ChildProcess.make(bin, ['status', '--json'], {
      stdout: 'pipe',
      stderr: 'ignore',
      forceKillAfter: '1 second',
    });
    const text = yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runFold(() => '', (acc: string, chunk: string) => acc + chunk),
      Effect.mapError(() => refused('Tailscale status failed')),
    );
    const exit = yield* handle.exitCode;
    if (Number(exit) !== 0) return yield* refused('Tailscale status failed');
    if (Str.length(text) > statusLimit) return yield* refused('Tailscale status failed');
    return text;
  }).pipe(Effect.scoped, Effect.timeout(statusTimeout), Effect.orElseSucceed(() => ''));

const statusOf = (text: string): TailnetStatus | undefined => {
  if (text === '') return undefined;
  const decoded = decodeStatus(text);
  if (Option.isNone(decoded) || typeof decoded.value !== 'object' || decoded.value === null) return undefined;
  return decoded.value as TailnetStatus;
};

export function deviceTagResolver(options: {
  bin?: string;
  refreshMs?: number;
  read?: () => Promise<TailnetStatus>;
} = {}): (address: string) => Promise<readonly string[] | undefined> {
  const { refreshMs = TAG_REFRESH_MS, read } = options;
  // The environment is read here, at the launch edge, exactly once.
  // @effect-diagnostics processEnv:off Reason: the tailnet tool path is host configuration, read once when the resolver is built.
  const bin = options.bin ?? process.env.VIEWER_TAILSCALE_BIN ?? 'tailscale';
  // A zero `performance.now()` at process start must not look like a fresh cache,
  // or the first tagged request would be denied. Start expired instead.
  let at = Number.NEGATIVE_INFINITY;
  let byAddress = new Map<string, readonly string[]>();
  // A failed lookup rejects and leaves the cache expired, so the next request
  // retries rather than caching an empty tailnet for a whole refresh window.
  const refresh = (): Promise<TailnetStatus | undefined> =>
    read !== undefined ? read() : runtime.runPromise(readStatus(bin)).then(statusOf);
  return (address: string) => {
    if (performance.now() - at > refreshMs) {
      return refresh().then(status => {
        byAddress = nodesByAddress(status);
        at = performance.now();
        return byAddress.get(address);
      });
    }
    return Promise.resolve(byAddress.get(address));
  };
}
