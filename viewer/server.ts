import { Array as Arr, Console, Effect, FileSystem, Schema, String as Str } from 'effect';
// The viewer must hand the operator and the suites a real `node:http.Server`:
// they call `listen(0, host)`, `listen(socketPath)`, `once('listening')`,
// `address()` and `close()`. Effect's HttpServer exposes none of those bind
// points, so the Effect program stops at the route table and this module is the
// thin Node adapter that writes the reply.
// @effect-diagnostics nodeBuiltinImport:off Reason: node:http is the required server object for the existing bind points.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { boardReader } from './board.ts';
import { Missing, Refused } from './failure.ts';
import { route, securityHeaders, type Reply, type RouteContext, type RouteRequest, type SnapshotReply } from './routes.ts';
import { runtime } from './runtime.ts';
import { deviceTagResolver } from './tags.ts';
import {
  HOST,
  MAX_CHANNELS,
  MAX_REPOS,
  portNumber,
  REFRESH_MS,
  sourceAddress,
  type HistoryPage,
  type ServeConfig,
  type Snapshot,
  type SnapshotSource,
  type ThreadPage,
} from './wire.ts';

export { boardReader, type BoardReader, type Transport } from './board.ts';
export { deviceTagResolver } from './tags.ts';
export { nodesByAddress } from './wire.ts';
export type { HistoryPage, ProjectedMessage, ServeConfig, Snapshot, SnapshotSource, ThreadPage } from './wire.ts';

const FAILURE = 'Board unavailable. Check the local Board service, channel and viewer configuration.';
const MISSING_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found · Board</title><link rel="stylesheet" href="/live/style.css"></head><body><main class="shell missing-page"><h1>Page not found</h1><p>This Board page isn’t available.</p><p><a href="/live">Back to Board</a></p></main></body></html>';
const THREAD_READS = 32;

/**
 * One bundled asset, read once at module load. The client is bundled from
 * `viewer/ui`; a checkout that was never built has no `dist/`, so the message
 * names the missing file and the command that produces it.
 */
const assetEffect = (file: string, type: string): Effect.Effect<readonly [string, Buffer], Refused, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem;
    const bytes = yield* fs.readFile(new URL(file, import.meta.url).pathname).pipe(
      Effect.mapError(error => Refused.make({
        message: `Viewer asset ${file} is missing (${errorCode(error)}). Run: npm run build:viewer`,
      })),
    );
    return [type, Buffer.from(bytes)] as const;
  });

const errorCode = (error: Refused | { reason?: { cause?: unknown } }): string => {
  if (typeof error !== 'object' || error === null || !('reason' in error)) return 'unknown';
  const cause = error.reason?.cause;
  return typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : 'unknown';
};

const assetSpecs: readonly (readonly [string, string, string])[] = [
  ['/live', 'index.html', 'text/html'],
  ['/live/app.js', 'dist/main.js', 'text/javascript'],
  ...Arr.map(['geist', 'nebula-sans'] as const, (name): readonly [string, string, string] =>
    [`/live/${name}.woff2`, `fonts/${name}.woff2`, 'font/woff2']),
  ['/live/style.css', 'dist/style.css', 'text/css'],
];

/**
 * Load every asset once, at module load. A checkout that was never built fails
 * here, before any server exists, with the same sentence and the same command as
 * before; the refusal's exact message is rethrown as a plain `Error` so the
 * operator sees the file and the fix, not an internal error tag.
 */
const assets = await runtime.runPromise(Effect.forEach(
  assetSpecs,
  ([routePath, file, type]) => assetEffect(file, type).pipe(Effect.map(asset => [routePath, asset] as const)),
  { concurrency: 'unbounded' },
)).then(
  entries => new Map<string, readonly [string, Buffer]>(entries),
  (error: unknown) => {
    throw new Error(Schema.is(Refused)(error) ? error.message : 'Viewer assets are missing. Run: npm run build:viewer');
  },
);

interface ReadSlot {
  pending?: Promise<SnapshotReply>;
  cached?: SnapshotReply;
  checked: number;
}

const now = (): number => performance.now();

/** The reply for one configured channel, coalesced so concurrent tabs share one read. */
const snapshotCache = (readSnapshot: SnapshotSource, refreshMs: number) => {
  // One coalesced, cached read per configured channel; the key set is bounded by the reader's list.
  const reads = new Map<string, ReadSlot>();
  return (channel: string): Effect.Effect<SnapshotReply> =>
    Effect.gen(function*() {
      // Directory membership can change; don't retain departed projects forever.
      if (reads.size >= MAX_CHANNELS + MAX_REPOS && !reads.has(channel)) {
        const oldest = reads.keys().next();
        if (oldest.done !== true) reads.delete(oldest.value);
      }
      const slot: ReadSlot = reads.get(channel) ?? { checked: 0 };
      reads.set(channel, slot);
      if (slot.pending !== undefined) return yield* Effect.promise(() => slot.pending as Promise<SnapshotReply>);
      if (slot.cached !== undefined && now() - slot.checked < refreshMs) {
        return yield* Effect.succeed(slot.cached);
      }
      const pending = Promise.resolve()
        .then(() => readSnapshot(channel))
        .then(
          (data): SnapshotReply => ({ status: 200, data }),
          (): SnapshotReply => ({ status: 503, data: { error: FAILURE } }),
        ).then(result => {
          slot.cached = result;
          slot.checked = now();
          return result;
        }).finally(() => {
          slot.pending = undefined;
        });
      slot.pending = pending;
      return yield* Effect.promise(() => pending);
    });
};

/** A miss inside a reader promise answers with the generic page; anything else is a 503. */
const readFailure = (error: unknown): Missing | Refused =>
  typeof error === 'object' && error !== null && 'notFound' in error && error.notFound === true
    ? Missing.make({ message: 'Not found' })
    : Refused.make({ message: error instanceof Error ? error.message : 'Board read failed' });

/** Coalesce simultaneous thread reads, but keep no cache keyed by arbitrary IDs. */
const threadCache = (readSnapshot: SnapshotSource) => {
  const threads = new Map<string, Promise<ThreadPage>>();
  return (channel: string, id: string): Effect.Effect<ThreadPage, Missing | Refused> =>
    Effect.gen(function*() {
      const key = `${channel}:${id}`;
      const existing = threads.get(key);
      if (existing !== undefined) {
        return yield* Effect.tryPromise({ try: () => existing, catch: readFailure });
      }
      if (threads.size >= THREAD_READS) {
        return yield* Refused.make({ message: 'Too many thread reads' });
      }
      const readThread = readSnapshot.readThread;
      if (readThread === undefined) return yield* Refused.make({ message: 'Thread reads are not configured' });
      const pending = Promise.resolve().then(() => readThread(channel, id)).finally(() => threads.delete(key));
      threads.set(key, pending);
      return yield* Effect.tryPromise({ try: () => pending, catch: readFailure });
    });
};

/** One history page from the reader, with a miss kept distinguishable from a failure. */
const historyRead = (readSnapshot: SnapshotSource) =>
  (channel: string, before?: string): Effect.Effect<unknown, Missing | Refused> =>
    readSnapshot.readHistory === undefined
      ? Refused.make({ message: FAILURE })
      : Effect.tryPromise({
        try: () => (readSnapshot.readHistory as (channel: string, before?: string) => Promise<HistoryPage>)(channel, before),
        catch: readFailure,
      });

/** Options for one viewer: the read window, Serve's identity contract, and a tag seam. */
export interface ViewerOptions {
  refreshMs?: number;
  serve?: ServeConfig;
  deviceTags?: (address: string) => Promise<readonly string[] | undefined>;
}

/** Answer one request; the Node response is written by the caller of this program. */
const respond = (
  request: RouteRequest,
  context: RouteContext,
): Effect.Effect<Reply> => route({ request, context });

/**
 * The read-only board viewer. It returns the node `http.Server` the operator and
 * the suites bind directly: `listen(0, host)`, `listen(socketPath)`, `address()`
 * and `close()` all behave as they always have.
 */
export function viewerServer(readSnapshot: SnapshotSource, options?: ViewerOptions): Server;
export function viewerServer(options?: ViewerOptions): (readSnapshot: SnapshotSource) => Server;
export function viewerServer(...args: unknown[]): Server | ((readSnapshot: SnapshotSource) => Server) {
  const [first, second] = (typeof args[0] === 'function' ? args : [args[1], args[0]]) as
    [SnapshotSource | undefined, ViewerOptions | undefined];
  if (first === undefined) {
    return (readSnapshot: SnapshotSource) => build(readSnapshot, second ?? {});
  }
  return build(first, second ?? {});
}

function build(readSnapshot: SnapshotSource, { refreshMs = REFRESH_MS, serve, deviceTags }: ViewerOptions): Server {
  const { tags } = serve ?? {};
  const resolveTags = tags !== undefined && tags.length > 0 ? deviceTags ?? deviceTagResolver() : undefined;
  const snapshot = snapshotCache(readSnapshot, refreshMs);
  const thread = threadCache(readSnapshot);
  const history = historyRead(readSnapshot);
  // Only operator-configured paths are embedded. No Board read is needed to
  // show the switcher during first-load failures or a missing thread.
  const live = assets.get('/live');
  if (live === undefined) throw new Error('Viewer page asset is missing');
  const [pageType, page] = live;
  // Escape ampersands first, then quotes and angle brackets: the attribute value is
  // the operator's own channel list, embedded once so the switcher works before a read.
  const joined = Arr.join(Arr.isArray(readSnapshot.channels) ? readSnapshot.channels : [], ',');
  const channelAttr = Str.replaceAll('<', '&lt;')(
    Str.replaceAll('"', '&quot;')(Str.replaceAll('&', '&amp;')(joined)));
  const livePage = Str.replace('data-channels=""', `data-channels="${channelAttr}"`)(page.toString());

  /** Serve has already proven the caller is on the tailnet; this decides who it is. */
  const authorized = (request: IncomingMessage): Effect.Effect<boolean> =>
    Effect.gen(function*() {
      const login = request.headers['tailscale-user-login'];
      if (typeof login === 'string' && serve?.login !== undefined && serve.login !== '' && login === serve.login) {
        return true;
      }
      if (resolveTags === undefined || serve?.tags === undefined) return false;
      const address = sourceAddress(request.headers['x-forwarded-for']);
      if (address === undefined) return false;
      const resolved = yield* Effect.tryPromise({
        try: () => resolveTags(address),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (!Arr.isArray(resolved)) return false;
      return Arr.some(serve.tags, tag => Arr.contains(resolved, tag));
    });

  const server: Server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    void runtime.runPromise(handle(request, response)).catch(() => undefined);
  });

  function handle(request: IncomingMessage, response: ServerResponse): Effect.Effect<void> {
    return Effect.gen(function*() {
      const bound = server.address();
      const port = bound !== null && typeof bound !== 'string' ? bound.port : undefined;
      const authority = serve !== undefined ? serve.authority : `${HOST}:${port}`;
      // Serve has already proven the caller is on the tailnet, but only on the private
      // Unix socket it fronted: over a TCP binding its identity headers are unverified
      // and a request there is refused, exactly as before.
      const permitted = serve === undefined ? true : typeof bound === 'string' && (yield* authorized(request));
      const reply = yield* respond(
        {
          method: request.method ?? '',
          url: request.url ?? '',
          headers: request.headers as Record<string, string | string[] | undefined>,
        },
        {
          source: readSnapshot,
          serve,
          livePage,
          pageType,
          assets,
          failure: FAILURE,
          missingPage: MISSING_PAGE,
          authority,
          authorized: permitted,
          snapshot,
          thread,
          history,
        },
      );
      return yield* Effect.sync(() => write(response, reply));
    });
  }

  return server;
}

/** Write one reply with the exact headers and body the viewer has always sent. */
function write(response: ServerResponse, reply: Reply): void {
  response.writeHead(reply.status, { ...securityHeaders(reply.type), ...reply.extra });
  response.end(reply.body);
}

// Node resolves this module through symlinks; resolve the launch path the same
// way, or a checkout reached through a symlink would start nothing and exit 0.
const launchPath = await runtime.runPromise(Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const argv = process.argv[1];
  if (argv === undefined || argv === '') return undefined;
  return yield* fs.realPath(argv).pipe(Effect.orElseSucceed(() => undefined));
}));

if (launchPath !== undefined && import.meta.url === pathToFileURL(launchPath).href) {
  // @effect-diagnostics processEnv:off Reason: the CLI reads its host configuration from the environment at launch.
  const env = process.env;
  try {
    const port = portNumber(env.VIEWER_PORT ?? 4101);
    const read = boardReader({ channel: env.VIEWER_CHANNEL, repoOwner: env.VIEWER_REPO_OWNER, boardPort: env.VIEWER_BOARD_PORT ?? 4100 });
    const server = viewerServer(read);
    server.on('error', error => {
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'unknown error';
      runtime.runSync(Console.error(`Viewer could not listen (${code})`));
      process.exitCode = 1;
    });
    server.listen(port, HOST, () => runtime.runSync(Console.log(`Board viewer: http://${HOST}:${port}/live`)));
  } catch (error) {
    runtime.runSync(Console.error(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
