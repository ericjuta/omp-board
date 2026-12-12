import { Array as Arr, Effect, Option, Result, Schema, String as Str } from 'effect';
import { Missing, Refused } from './failure.ts';
import { goalGroups, threadId, views, type ProjectedMessage, type ServeConfig, type Snapshot, type SnapshotSource } from './wire.ts';

/** One HTTP answer, before any Node response object exists. */
export interface Reply {
  status: number;
  type: string;
  body: string | Buffer;
  extra?: Record<string, string>;
}

export interface RouteRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

/** A snapshot read that has already turned its own failure into the 503 reply. */
export interface SnapshotReply {
  status: number;
  data: Snapshot | { readonly error: string };
}

export interface RouteContext {
  source: SnapshotSource;
  serve?: ServeConfig;
  livePage: string;
  pageType: string;
  assets: Map<string, readonly [string, Buffer]>;
  failure: string;
  missingPage: string;
  authority: string;
  /**
   * `true` when the caller is the operator's login or a named tagged device. When
   * `serve` is set, a caller that is not admitted this way is refused, including
   * every request over a TCP binding: Serve's identity headers are only trusted
   * on the private Unix socket it fronted.
   */
  authorized: boolean;
  /** Coalesced per-channel snapshot read with the refresh window; failures are already 503s. */
  snapshot: (channel: string) => Effect.Effect<SnapshotReply>;
  /** Coalesced thread read, capped at 32 concurrent keys. */
  thread: (channel: string, id: string) => Effect.Effect<unknown, Missing | Refused>;
  /** One history page, or a refusal when the source has no history read. */
  history: (channel: string, before?: string) => Effect.Effect<unknown, Missing | Refused>;
}

export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** The headers every answer carries, exactly as the server has always written them. */
export const securityHeaders = (type: string): Record<string, string> => ({
  'Content-Type': type === 'font/woff2' ? type : `${type}; charset=utf-8`,
  'Cache-Control': 'no-store',
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
});

const codec = Schema.fromJsonString(Schema.Unknown);

/** The exact bytes `JSON.stringify` produced, through the Schema encoder. */
export const jsonBody = (value: unknown): string => Effect.runSync(Schema.encodeEffect(codec)(value));

const json = (status: number, body: unknown): Reply => ({ status, type: 'application/json', body: jsonBody(body) });
const text = (status: number, body: string, extra?: Record<string, string>): Reply =>
  ({ status, type: 'text/plain', body, ...(extra === undefined ? {} : { extra }) });

const isPick = (path: string): boolean => path === '/live' || path === '/api/live' || path === '/api/history';

interface Query {
  channel?: string;
  thread?: string;
  before?: string;
}

/** One parsed query, or `undefined` when it is malformed or names something unlisted. */
const parseQuery = (path: string, query: string, channels: readonly string[]): Query | undefined => {
  if (!isPick(path) || query === '' || /[#?]/.test(query) ||
      Arr.some(Str.split('&')(query), part => !Str.includes('=')(part))) {
    return undefined;
  }
  const seen = new Set<string>();
  const parsed: Query = {};
  for (const [key, value] of new URLSearchParams(query)) {
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (key === 'channel' && Arr.contains(channels, value)) parsed.channel = value;
    else if (key === 'mission' && path === '/live' && threadId.test(value)) continue;
    else if (key === 'thread' && path !== '/api/history' && threadId.test(value)) parsed.thread = value;
    else if (key === 'before' && path === '/api/history' && threadId.test(value) && BigInt(value) > 0n) parsed.before = value;
    else if (!(key === 'view' && path === '/live' && views.has(value))) return undefined;
  }
  return parsed;
};

/** The host, Origin and Sec-Fetch-Site gate, evaluated before any route or read. */
export const allowed = ({ request, authority, serve }: {
  request: RouteRequest;
  authority: string;
  serve: boolean;
}): boolean => {
  const { host, origin, 'sec-fetch-site': site } = request.headers;
  // Serve can rewrite Host to localhost; Origin must still match the external HTTPS authority.
  const expectedOrigin = `${serve ? 'https' : 'http'}://${authority}`;
  const hostValue = typeof host === 'string' ? host : undefined;
  const originValue = typeof origin === 'string' ? origin : undefined;
  const siteValue = typeof site === 'string' ? site : undefined;
  const hostOk = hostValue === authority || (serve && hostValue === 'localhost');
  return hostOk &&
    (originValue === undefined || originValue === expectedOrigin) &&
    (siteValue === undefined || siteValue === 'same-origin' || siteValue === 'none');
};

/** A discussion as the thread route merges it: needs resolved to live task states. */
interface Discussion {
  root: ProjectedMessage;
  replies: ProjectedMessage[];
  partial?: true;
}

const isSnapshot = (value: Snapshot | { readonly error: string }): value is Snapshot =>
  !('error' in value);

const isDiscussion = (value: unknown): value is Discussion => {
  if (typeof value !== 'object' || value === null || !('root' in value) || !('replies' in value)) return false;
  return typeof value.root === 'object' && value.root !== null && Arr.isArray(value.replies);
};

const threadBody = (data: Snapshot, discussion: Discussion): unknown => {
  const tasks = data[goalGroups]?.get(discussion.root.id);
  const states = new Map<string, string>(Arr.map(
    Arr.filter(
      [...(data.tasks ?? []), ...(data.settled ?? []), ...(data.messages ?? []), ...(tasks?.values() ?? [])],
      entry => entry.state !== '',
    ),
    entry => [entry.id, entry.state] as [string, string],
  ));
  const withNeeds = (entry: ProjectedMessage): ProjectedMessage => entry.needs === undefined
    ? entry
    : { ...entry, needs: Arr.map(entry.needs, need => ({ ...need, state: states.get(need.id) ?? need.state })) };
  return {
    ...data,
    thread: {
      ...discussion,
      root: withNeeds(discussion.root),
      replies: Arr.map(discussion.replies, withNeeds),
      goalTasks: [...tasks?.values() ?? []],
    },
  };
};

/**
 * Choose and answer one request: the whole route table, in the order the server
 * has always used, with the same status codes, bodies and headers. Every read
 * happens here, so a malformed or unlisted request never reads channel content.
 */
export const route = ({ request, context }: {
  request: RouteRequest;
  context: RouteContext;
}): Effect.Effect<Reply> => {
  const { serve, livePage, pageType, assets, missingPage, authority, authorized, source } = context;
  const failure = (): Reply => json(503, { error: context.failure });
  const missing = (): Reply => ({ status: 404, type: 'text/html', body: missingPage });
  return Effect.gen(function*() {
    if (serve !== undefined && !authorized) return text(403, 'Forbidden');
    if (!allowed({ request, authority, serve: serve !== undefined })) return text(403, 'Forbidden');
    if (request.method !== 'GET') return text(405, 'Method not allowed', { Allow: 'GET' });
    const url = request.url;
    if (url === '/') return text(302, 'See /live', { Location: '/live' });
    // Match literal origin-form paths rather than normalizing dot segments, slashes or hosts.
    const at = Option.getOrUndefined(Str.indexOf('?')(url));
    const path = at === undefined ? url : Str.slice(0, at)(url);
    const query = at === undefined ? undefined : Str.slice(at + 1)(url);
    const channels = source.listChannels !== undefined && isPick(path)
      ? yield* Effect.promise(source.listChannels)
      : source.channels ?? [];
    let parsed: Query = {};
    if (query !== undefined) {
      const named = parseQuery(path, query, channels);
      if (named === undefined) return missing();
      parsed = named;
    }
    if (path === '/live') return { status: 200, type: pageType, body: livePage };
    const asset = assets.get(path);
    if (asset !== undefined) return { status: 200, type: asset[0], body: asset[1] };
    if (path === '/api/history') {
      if (source.readHistory === undefined) return failure();
      const channel = parsed.channel ?? channels[0] ?? '';
      const answer = yield* Effect.result(context.history(channel, parsed.before));
      if (Result.isFailure(answer)) return Schema.is(Missing)(answer.failure) ? missing() : failure();
      return json(200, answer.success);
    }
    if (path !== '/api/live') return missing();
    const channel = parsed.channel ?? channels[0] ?? '';
    const discussion = parsed.thread === undefined
      ? undefined
      : yield* Effect.result(context.thread(channel, parsed.thread));
    if (discussion !== undefined && Result.isFailure(discussion)) {
      return Schema.is(Missing)(discussion.failure) ? missing() : failure();
    }
    const cached = yield* context.snapshot(channel);
    // A channel's cached content can outlive the directory it was read with.
    const snapshot = source.listChannels !== undefined && isSnapshot(cached.data)
      ? { status: cached.status, data: { ...cached.data, channels } } : cached;
    // A 503 carries only the generic sentence; the thread body is built only from a 200.
    if (snapshot.status !== 200 || discussion === undefined || Result.isFailure(discussion) ||
        !isDiscussion(discussion.success) || !isSnapshot(snapshot.data)) {
      return json(snapshot.status, snapshot.data);
    }
    return json(200, threadBody(snapshot.data, discussion.success));
  });
};
