import { Effect, FileSystem, Option, Path, Schema, String as Str } from 'effect';
import { Digest } from 'effect/crypto';
import { Missing, Refused, refused } from './failure.ts';
import { readHistory, readSnapshot, readThread, type Failure, type Read } from './pages.ts';
import { runtime } from './runtime.ts';
import {
  channelList,
  HOST,
  MAX_BYTES,
  portNumber,
  type HistoryPage,
  type Snapshot,
  type ThreadPage,
} from './wire.ts';

/** The reader's promise-facing seam: the platform `fetch`, or a test double. */
export type Transport = typeof globalThis.fetch;

/** Every service a board read may ask for, as the module runtime supplies them. */
/** @internal */
export type ViewerServices = FileSystem.FileSystem | Digest.Digest | Path.Path;

const readBudget = 3_000;
const tokenPattern = /^[\w.-]{1,4096}$/;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * Concatenate a response body up to the ceiling. A body over the ceiling or one
 * that is not valid UTF-8 is a refusal: the caller never sees a partial page.
 */
const readBounded = (body: ReadableStream<Uint8Array>): Effect.Effect<string, Refused> =>
  Effect.gen(function*() {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let size = 0;
    let text = '';
    for (;;) {
      const chunk = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: () => refused('Board read failed'),
      });
      if (chunk.done === true) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) return yield* refused('Board response too large');
      text += decoder.decode(chunk.value, { stream: true });
    }
  }).pipe(
    // The decode and read failures are distinct internally, though the viewer answers
    // both with its one generic sentence.
    Effect.catchTag('Refused', error => Effect.fail(error.message === 'Board response too large'
      ? error
      : refused('Board read failed'))),
    Effect.ensuring(Effect.promise(() => body.cancel().catch(() => undefined)).pipe(Effect.ignore)),
  );

/**
 * One authorized GET against the local Board: bearer token, no redirects, and one
 * deadline for the whole read. The response is bounded and its content type is
 * checked, so a proxy's HTML error page is never parsed as data.
 */
const transportRead = (transport: Transport, base: string, token: string): Read => {
  const signal = AbortSignal.timeout(readBudget);
  return (path, params, allowMissing = false) => Effect.gen(function*() {
    const url = `${base}${path}?${new URLSearchParams(params)}`;
    const response = yield* Effect.tryPromise({
      try: () => transport(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal,
      }),
      catch: () => refused('Board read failed'),
    });
    if (allowMissing && response.status === 404) {
      yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore);
      return null;
    }
    const type = response.headers.get('content-type') ?? '';
    if (response.ok !== true || response.body === null || !Str.startsWith('application/json')(type)) {
      yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore);
      return yield* refused('Board read failed');
    }
    const text = yield* readBounded(response.body);
    const decoded = decodeJson(text);
    if (Option.isNone(decoded)) return yield* refused('Board read failed');
    return decoded.value;
  });
};

/** The saved local credential: an exact endpoint and a bearer token this reader issued itself. */
const credential = (file: string, base: string): Effect.Effect<string, Refused, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => refused('Invalid local Board credential')));
    const decoded = decodeJson(text);
    if (Option.isNone(decoded) || typeof decoded.value !== 'object' || decoded.value === null) {
      return yield* refused('Invalid local Board credential');
    }
    const saved = decoded.value as { url?: unknown; token?: unknown };
    if (saved.url !== base || typeof saved.token !== 'string' || !tokenPattern.test(saved.token)) {
      return yield* refused('Invalid local Board credential');
    }
    return saved.token;
  });

/**
 * The credential file for this endpoint. The digest of the endpoint names it,
 * exactly as the plugin wrote it, so restarting `vb serve` needs no config change.
 */
const tokenPath = (
  base: string,
  home: string | undefined,
  fallbackHome: string,
): Effect.Effect<string, Refused, ViewerServices> =>
  Effect.gen(function*() {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const hex = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(base));
    const dir = home !== undefined && home !== '' ? home : path.join(fallbackHome, '.config');
    if (!path.isAbsolute(dir)) return yield* refused('XDG_CONFIG_HOME must be absolute');
    return path.join(dir, 'board', 'local', `${Str.slice(0, 32)(hex)}.json`);
  });

/**
 * The Promise edge: a refusal keeps the reader's exact sentence, and a miss stays
 * distinguishable so the viewer answers with its generic page instead of a 503.
 */
const legacy = <A>(program: Effect.Effect<A, Failure, ViewerServices>): Promise<A> =>
  runtime.runPromise(program).catch((error: unknown) => {
    throw Schema.is(Missing)(error)
      ? Object.assign(new Error('Not found'), { notFound: true })
      : new Error(Schema.is(Refused)(error) ? error.message : 'Board read failed');
  });

/** The reader the viewer consumes and the tests inject: callable, with the extra reads attached. */
export interface BoardReader {
  (channel?: string): Promise<Snapshot>;
  channels: readonly string[];
  readThread: (channel: string, id: string) => Promise<ThreadPage>;
  readHistory: (channel: string, before?: string) => Promise<HistoryPage>;
}

export function boardReader({ channel: configured, boardPort = 4100, configHome, transport }: {
  channel?: string;
  boardPort?: string | number;
  configHome?: string;
  transport?: Transport;
} = {}): BoardReader {
  // The operator's list is the whole audience boundary: nothing outside it is readable or named.
  // A wrong list or port throws here, before any request, naming what to fix.
  const channels = channelList(configured);
  const base = `http://${HOST}:${portNumber(boardPort)}/api/board`;
  // Host configuration, read once when the reader is built: an explicit config home,
  // else XDG_CONFIG_HOME, else `$HOME/.config`. A relative home is rejected now, not
  // on the first read.
  // @effect-diagnostics processEnv:off Reason: the config home is host configuration, read once when the reader is built.
  const xdgHome = process.env.XDG_CONFIG_HOME;
  const configuredHome = configHome ?? (xdgHome !== undefined && xdgHome !== '' ? xdgHome : undefined);
  // @effect-diagnostics processEnv:off Reason: the fallback home is host configuration, read once when the reader is built.
  const fallbackHome = process.env.HOME ?? '';
  const tokenFile = runtime.runSync(tokenPath(base, configuredHome, fallbackHome));
  const fetchTransport: Transport = transport ?? globalThis.fetch;
  // Root titles for replies whose root is outside the page, remembered across requests so a
  // discussion read once is not looked up again. Bounded: the map keeps the newest entries.
  const titles = new Map<string, string>();

  /** Read the credential afresh so restarting `vb serve` needs no viewer restart. */
  const connect = (): Effect.Effect<Read, Refused, ViewerServices> =>
    credential(tokenFile, base).pipe(Effect.map(token => transportRead(fetchTransport, base, token)));

  const callable = (channel: string = channels[0]): Promise<Snapshot> =>
    legacy(Effect.gen(function*() {
      const read = yield* connect();
      return yield* readSnapshot({ read, channels, channel });
    }));
  const readOneThread = (channel: string, id: string): Promise<ThreadPage> =>
    legacy(Effect.gen(function*() {
      const read = yield* connect();
      return yield* readThread({ read, channels, channel, id });
    }));
  const readPage = (channel: string, before?: string): Promise<HistoryPage> =>
    legacy(Effect.gen(function*() {
      const read = yield* connect();
      return yield* readHistory({ read, channels, titles, channel, before });
    }));
  return Object.assign(callable, { channels, readThread: readOneThread, readHistory: readPage });
}
