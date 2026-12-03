import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Board wire shapes. The reader validates ids and text before use, then clips every
// field it projects; these types describe what the local API returns, not who sent it.
interface WireTask {
  state?: string;
  needs?: unknown[];
  blocked?: { kind?: string; reason?: string };
  claim?: { until?: string };
  result?: string;
  reason?: string;
}

interface WireMessage {
  id: string;
  re?: string;
  replyTo?: string;
  channel?: string;
  text: string;
  author?: { name?: string };
  createdAt?: string;
  deleted?: boolean;
  labels?: Record<string, unknown>;
  task?: WireTask;
  version?: number;
}

interface WireEntry {
  message: WireMessage;
  replies?: number;
}

interface MessagePage {
  messages: WireMessage[];
}

interface ThreadResponse {
  message?: WireMessage;
  replies: WireMessage[];
}

interface TaskPage {
  tasks: WireEntry[];
  cursor?: string | number;
}

/** One projected message: the only form a client sees. */
export interface ProjectedMessage {
  id: string;
  rootId: string;
  replyTo?: string;
  author: string;
  at: string;
  text: string;
  state: string;
  leaseUntil?: string;
  labels?: string[];
  labelsPartial?: boolean;
  needs?: { id: string; state: string }[];
  hold?: { kind: string; reason: string };
  outcome?: string;
  verification?: { tier: string; how: string; at: string };
  replies?: number;
}

export interface ThreadPage {
  root: ProjectedMessage;
  replies: ProjectedMessage[];
  partial?: true;
}

export interface HistoryPage {
  documents: { id: string; thread: string; title: string; text: string }[];
  before: string | null;
  partial: boolean;
}

/** A snapshot as the client receives it; tests may supply only the fields they exercise. */
export interface Snapshot {
  channel?: string;
  channels?: readonly string[];
  checkedAt?: string;
  messages?: ProjectedMessage[];
  tasks?: ProjectedMessage[];
  settled?: ProjectedMessage[];
  parents?: ProjectedMessage[];
  openCapped?: true;
  settledCapped?: true;
  settledPartial?: true;
  [goalGroups]?: Map<string, Map<string, ProjectedMessage>>;
}

export interface ServeConfig {
  authority: string;
  login?: string;
  tags?: readonly string[];
}

export interface SnapshotSource {
  (channel?: string): Snapshot | Promise<Snapshot>;
  channels?: readonly string[];
  readThread?: (channel: string, id: string) => Promise<ThreadPage>;
  readHistory?: (channel: string, before?: string) => Promise<HistoryPage>;
}

// `tailscale status --json` reports `null` for a node without tags and includes
// fields this viewer ignores; only the two below are read.
interface TailnetNode {
  TailscaleIPs?: string[] | null;
  Tags?: string[] | null;
  [key: string]: unknown;
}

export interface TailnetStatus {
  Self?: TailnetNode;
  Peer?: Record<string, TailnetNode>;
}

const HOST = '127.0.0.1';
const LIMIT = 50;
const MAX_BYTES = 4 * 1024 * 1024;
const REFRESH_MS = 5_000;
const TASK_PAGES = 4;
const SETTLED_LIMIT = 10;
const REPLY_LIMIT = 200;
const THREAD_BYTES = 512 * 1024;
// A history page is a bounded, newest-first slice of one channel: at most this many
// documents and bytes, read backwards in small windows so each upstream read stays small.
const HISTORY_LIMIT = 200;
const HISTORY_BYTES = 1024 * 1024;
const HISTORY_WINDOW = 50;
const HISTORY_WINDOWS = 8;
const HISTORY_TITLES = 16;
const HISTORY_TITLE_CACHE = 512;
const views = new Set(['overview', 'queue', 'settled', 'activity']);
const threadId = /^\d{1,128}$/;
const goalGroups = Symbol('goal groups');
const notFound = Symbol('not found');
const MAX_CHANNELS = 20;
const settledStates = new Set(['completed', 'failed', 'canceled']);
const assets = new Map<string, readonly [string, Buffer]>(await Promise.all([
  ['/live', 'index.html', 'text/html'],
  ['/live/app.js', 'dist/main.js', 'text/javascript'],
  ...['geist', 'nebula-sans'].map(name => [`/live/${name}.woff2`, `fonts/${name}.woff2`, 'font/woff2']),
  ['/live/style.css', 'dist/style.css', 'text/css'],
].map(async ([route, file, type]) => [route, [type, await readFile(new URL(file, import.meta.url)).catch(error => {
  // The client is bundled from viewer/ui; a checkout that was never built has no dist/.
  throw new Error(`Viewer asset ${file} is missing (${(error as NodeJS.ErrnoException).code}). Run: npm run build:viewer`);
})]] as const)));

function portNumber(raw: string | number) {
  const text = String(raw);
  if (!/^[1-9]\d{0,4}$/.test(text) || Number(text) > 65535) throw new Error('Invalid viewer or Board port');
  return Number(text);
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('application/json')) {
    await response.body?.cancel();
    throw new Error('Board read failed');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = response.body.getReader();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error('Board response too large');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

const clip = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : '';
// A thread's title is its root's first line: enough to recognise a result, not a summary.
const titleOf = (text: unknown) => {
  if (typeof text !== 'string') return '';
  const line = text.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};
// The plugin appends this trailer to a completion result: tier, method, time.
const verificationNote = /\[verification: (agent|process|human) \| ([^|\]]{1,200}) \| (\d{4}-\d\d-\d\dT\d\d:\d\dZ)\]$/;
function project(message: WireMessage, { replies, states, preview = false }: {
  replies?: number;
  states?: Map<string, string>;
  preview?: boolean;
} = {}): ProjectedMessage {
  if (typeof message.id !== 'string' || typeof message.text !== 'string') throw new Error('Invalid Board message');
  const { task } = message;
  const state = clip(task?.state, 32);
  const until = state === 'claimed' ? task?.claim?.until : undefined;
  const lease = typeof until === 'string' ? Date.parse(until) : NaN;
  // Routing labels only: board.* labels repeat the task state.
  const labels: string[] = [];
  let labelsPartial = false;
  for (const [key, value] of Object.entries(message.labels ?? {})) {
    if (key.startsWith('board.') || typeof value !== 'string') continue;
    if (labels.length === 10) { labelsPartial = true; break; }
    const label = `${key}=${value}`;
    labels.push(clip(label, 120));
    labelsPartial ||= label.length > 120;
  }
  const needs = (Array.isArray(task?.needs) ? task.needs : []).filter((id): id is string => typeof id === 'string').slice(0, 20)
    .map(id => ({ id: clip(id, 128), state: states?.get(id) ?? '' }));
  const hold = state === 'blocked' ? task?.blocked : undefined;
  const settledNote = settledStates.has(state) ? task?.result ?? task?.reason : '';
  const note = typeof settledNote === 'string' ? settledNote : '';
  const proof = typeof settledNote === 'string' ? verificationNote.exec(note.trimEnd()) : null;
  const outcome = proof
    ? clip(note.trimEnd().replace(verificationNote, '').trimEnd(), 1000)
    : clip(settledNote, 1000);
  const replyCount = typeof replies === 'number' && Number.isInteger(replies) && replies > 0 ? replies : 0;
  // The claim holder and task owner are never projected.
  return {
    id: clip(message.id, 128),
    rootId: clip(message.re ?? message.id, 128),
    replyTo: clip(message.replyTo ?? message.re, 128),
    author: clip(message.author?.name, 160),
    at: clip(message.createdAt, 40),
    text: message.deleted ? '[Deleted]' : preview && message.text.length > 240 ? `${clip(message.text, 239)}…` : message.text,
    state,
    ...(Number.isFinite(lease) ? { leaseUntil: new Date(lease).toISOString() } : {}),
    ...(labels.length ? { labels } : {}),
    ...(labelsPartial ? { labelsPartial: true } : {}),
    ...(needs.length ? { needs } : {}),
    ...(hold ? { hold: { kind: clip(hold.kind, 64), reason: clip(hold.reason, 1000) } } : {}),
    ...(outcome ? { outcome } : {}),
    // The trailer grammar allows 200 characters; keep all of it rather than truncating the basis.
    ...(proof ? { verification: { tier: proof[1], how: proof[2], at: proof[3] } } : {}),
    ...(replyCount > 0 ? { replies: replyCount } : {}),
  };
}

type Read = (path: string, params: Record<string, string>, missing?: boolean) => Promise<unknown>;

export function boardReader({ channel: configured, boardPort = 4100, configHome }: {
  channel?: string;
  boardPort?: string | number;
  configHome?: string;
} = {}) {
  // The operator's list is the whole audience boundary: nothing outside it is readable or named.
  const channels = typeof configured === 'string' ? [...new Set(configured.split(',').map(path => path.trim()))] : [];
  if (!channels.length || channels.length > MAX_CHANNELS ||
      channels.some(path => !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i.test(path) || path.length > 500)) {
    throw new Error(`Set VIEWER_CHANNEL to exact Board channel paths, comma-separated (at most ${MAX_CHANNELS}); the first is the default`);
  }
  const base = `http://${HOST}:${portNumber(boardPort)}/api/board`;
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 32);
  const home = configHome || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!isAbsolute(home)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const tokenFile = join(home, 'board', 'local', `${hash}.json`);
  async function connect(): Promise<Read> {
    // Read afresh so restarting vb serve does not require restarting the viewer.
    const signal = AbortSignal.timeout(3_000);
    const saved: { url?: unknown; token?: unknown } = JSON.parse(await readFile(tokenFile, { encoding: 'utf8', signal }));
    if (saved.url !== base || typeof saved.token !== 'string' || !/^[\w.-]{1,4096}$/.test(saved.token)) {
      throw new Error('Invalid local Board credential');
    }
    return async (path, params, missing = false) => {
      const response = await fetch(`${base}${path}?${new URLSearchParams(params)}`, {
        method: 'GET', headers: { Authorization: `Bearer ${saved.token}` }, redirect: 'error', signal,
      });
      if (missing && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      return boundedJson(response);
    };
  }

  async function readMessageAt(read: Read, channel: string, id: string): Promise<WireMessage | undefined> {
    if (!threadId.test(id) || BigInt(id) === 0n) return;
    const { messages } = await read('/messages', { channel, after: (BigInt(id) - 1n).toString(), limit: '1' }) as MessagePage;
    const item = messages[0];
    return item?.id === id && item.channel === channel ? item : undefined;
  }

  async function readThread(channel: string, id: string): Promise<ThreadPage> {
    if (!channels.includes(channel) || !threadId.test(id)) throw notFound;
    // `vb read <id>` uses this route. For a reply ID it returns the root as `message`.
    // Establish the root and its channel before asking for any pages.
    const read = await connect();
    const found = await read(`/messages/${id}`, { limit: '1' }, true) as ThreadResponse | null;
    if (!found || !found.message || found.message.channel !== channel) throw notFound;
    const root = project(found.message);
    const replies: ProjectedMessage[] = [];
    let bytes = Buffer.byteLength(JSON.stringify(root)) + 128;
    const result = async (partial: boolean): Promise<ThreadPage> => {
      if (partial && id !== root.id && !replies.some(reply => reply.id === id) && BigInt(id) > 0n) {
        // A channel cursor is a log position. Read the single message at the requested
        // position, and verify it is the selected reply in this channel and thread.
        const item = await readMessageAt(read, channel, id);
        if (item?.re === root.id) {
          const selected = project(item);
          const size = Buffer.byteLength(JSON.stringify(selected)) + 1;
          bytes = Buffer.byteLength(JSON.stringify(root)) + 128 + replies.reduce((sum, reply) => sum + Buffer.byteLength(JSON.stringify(reply)) + 1, 0);
          while (replies.length && (replies.length >= REPLY_LIMIT || bytes + size > THREAD_BYTES)) {
            bytes -= Buffer.byteLength(JSON.stringify(replies.pop())) + 1;
          }
          replies.push(selected);
        }
      }
      return { root, replies, ...(partial ? { partial: true as const } : {}) };
    };
    if (!found.replies.length) return result(false);
    // Board returns the newest without `after`, but a page after a message is oldest first.
    // Small pages also bound each upstream response; the byte limit below is on public JSON.
    const path = `/messages/${root.id}`;
    let after = root.id;
    for (;;) {
      const limit = Math.min(20, REPLY_LIMIT + 1 - replies.length);
      const page = await read(path, { after, limit: String(limit) }, true) as ThreadResponse | null;
      if (!page || page.message?.channel !== channel) throw notFound;
      for (const item of page.replies) {
        if (item.channel !== channel) continue;
        const projected = project(item);
        bytes += Buffer.byteLength(JSON.stringify(projected)) + 1;
        if (replies.length === REPLY_LIMIT || bytes > THREAD_BYTES) return result(true);
        replies.push(projected);
      }
      if (page.replies.length < limit) return result(false);
      const last = page.replies.at(-1);
      if (!last || last.id === after) throw new Error('Invalid Board thread cursor');
      after = String(last.id);
    }
  }

  // Root titles for replies whose root is outside the page, remembered across requests so a
  // discussion read once is not looked up again. Bounded: the map keeps the newest entries.
  const titles = new Map<string, string>();
  function rememberTitle(id: string, title: string) {
    if (titles.size >= HISTORY_TITLE_CACHE) {
      const oldest = titles.keys().next().value;
      if (oldest !== undefined) titles.delete(oldest);
    }
    titles.set(id, title);
  }

  /**
   * One channel's history, newest first, as `{documents, before, partial}`. `before` is a
   * message ID: the page holds only messages older than it, and answers with the next such
   * ID or null at the start of the channel. `partial` says older messages may remain.
   *
   * Board's message read pages forward from a cursor or returns the newest page; it has no
   * backward cursor here. A backward page is therefore read as small ascending windows below
   * the boundary, each window's positions no wider than its limit, so no window truncates.
   */
  async function readHistory(channel: string, before?: string): Promise<HistoryPage> {
    if (!channels.includes(channel)) throw notFound;
    const read = await connect();
    const documents: { id: string; thread: string; text: string }[] = [];
    let bytes = 0;
    let partial = false;
    let covered: string | null = null;
    const document = (message: WireMessage) => {
      const id = clip(message.id, 128);
      const parent = typeof message.re === 'string' && threadId.test(message.re) && message.re !== id
        ? clip(message.re, 128) : id;
      return { id, thread: parent, text: message.deleted ? '[Deleted]' : message.text };
    };
    // Messages are ascending; take them newest first. A message that does not fit leaves
    // `covered` at the last one taken, so the next page resumes just below it.
    const take = (messages: WireMessage[]) => {
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.deleted) { covered = clip(message.id, 128); continue; }
        const item = document(message);
        const size = Buffer.byteLength(JSON.stringify(item)) + 1;
        // A page always carries at least one document, so a single oversized message
        // cannot stall the cursor; later documents stop at the byte budget.
        if (documents.length > 0 && (documents.length >= HISTORY_LIMIT || bytes + size > HISTORY_BYTES)) {
          partial = true;
          return false;
        }
        documents.push(item);
        bytes += size;
        covered = item.id;
      }
      return true;
    };
    let next: string | null = null;
    if (before === undefined) {
      // One extra message distinguishes a full page from the whole channel.
      const page = await read('/messages', { channel, limit: String(HISTORY_LIMIT + 1) }) as MessagePage;
      const messages = page.messages.filter(message => message.channel === channel);
      const whole = take(messages);
      if (!whole || messages.length > HISTORY_LIMIT) partial = true;
      covered ??= messages.at(-1)?.id ?? null;
      next = partial ? covered : null;
    } else {
      let floor = BigInt(before);
      let stopped = false;
      for (let window = 0; window < HISTORY_WINDOWS && floor > 0n; window++) {
        const from = floor > BigInt(HISTORY_WINDOW) ? floor - BigInt(HISTORY_WINDOW) : 0n;
        const page = await read('/messages', { channel, after: from.toString(), limit: String(HISTORY_WINDOW) }) as MessagePage;
        const messages = page.messages.filter(message => message.channel === channel && BigInt(message.id) < floor);
        const whole = take(messages);
        floor = from;
        if (!whole) { stopped = true; break; }
      }
      if (stopped) {
        partial = true;
        next = covered;
      } else if (floor > 0n) {
        partial = true;
        next = floor.toString();
      }
    }
    // Titles are thread-level: a root's first line, shared by its replies. Roots inside the
    // page are free; a bounded batch of lookups fills the rest and is cached for later pages.
    const roots = new Map<string, string>();
    for (const item of documents) {
      if (item.id === item.thread) roots.set(item.id, titleOf(item.text));
    }
    const missing = [...new Set(documents
      .filter(item => item.thread !== item.id && !roots.has(item.thread))
      .map(item => item.thread))];
    const lookups = missing.filter(id => !titles.has(id)).slice(0, HISTORY_TITLES);
    const found = await Promise.all(lookups.map(async id => {
      try {
        const root = await readMessageAt(read, channel, id);
        return [id, root && !root.deleted ? titleOf(root.text) : ''] as [string, string];
      } catch { return [id, ''] as [string, string]; }
    }));
    for (const [id, title] of found) rememberTitle(id, title);
    return {
      documents: documents.map(item => ({
        id: item.id,
        thread: item.thread,
        title: item.id === item.thread ? roots.get(item.id) ?? '' : roots.get(item.thread) ?? titles.get(item.thread) ?? '',
        text: item.text,
      })),
      before: next,
      partial,
    };
  }

  return Object.assign(async (channel: string = channels[0]): Promise<Snapshot> => {
    if (!channels.includes(channel)) throw new Error('Channel not configured');
    const read = await connect();
    const get = (path: string, extra: Record<string, string> = {}) => read(path, { channel, limit: String(LIMIT), ...extra });
    const [messages, open] = await Promise.all([
      get('/messages') as Promise<MessagePage>,
      get('/tasks', { state: 'open', limit: String(LIMIT + 1) }) as Promise<TaskPage>,
    ]);
    // Board lists tasks oldest first. Fetch one extra entry to distinguish exactly 200 from a cap.
    const all: WireEntry[] = [];
    let scanCapped = false;
    for (let page = 0, after: string | undefined; page <= TASK_PAGES; page++) {
      const result = await get('/tasks', { state: 'all', ...(after === undefined ? {} : { after }),
        ...(page === TASK_PAGES ? { limit: '1' } : {}) }) as TaskPage;
      if (page === TASK_PAGES) { scanCapped = result.tasks.length > 0; break; }
      all.push(...result.tasks);
      if (result.tasks.length < LIMIT || result.cursor == null) break;
      after = String(result.cursor);
    }
    const visible = (entry: WireEntry) => entry.message.channel === channel && !entry.message.deleted;
    const scanned = all.filter(visible);
    const queued = open.tasks.slice(0, LIMIT).filter(visible);
    const states = new Map<string, string>([...scanned, ...open.tasks.filter(visible)]
      .map(entry => [entry.message.id, clip(entry.message.task?.state, 32)] as [string, string]));
    const task = (entry: WireEntry) => project(entry.message, { replies: entry.replies, states });
    const ordered = scanned.filter(entry => settledStates.has(clip(entry.message.task?.state, 32)))
      .sort((a, b) => (b.message.version ?? 0) - (a.message.version ?? 0));
    const activity = messages.messages.slice(-LIMIT).filter(m => m.channel === channel).reverse();
    const known = new Set<string>([...activity.map(m => m.id), ...queued.map(e => e.message.id), ...ordered.slice(0, SETTLED_LIMIT).map(e => e.message.id)]);
    const missingParents = [...new Set(activity.map(m => m.replyTo ?? m.re)
      .filter((id): id is string => id !== undefined && threadId.test(id) && !known.has(id)))];
    // Replies may outlive their parent in the activity window. Look up that exact message
    // within the channel, using the same deadline and bounded concurrency.
    const byId = new Map<string, WireMessage>(scanned.map(e => [e.message.id, e.message] as [string, WireMessage]));
    const parents: ProjectedMessage[] = [];
    for (let offset = 0; offset < missingParents.length; offset += 8) {
      const batch = await Promise.all(missingParents.slice(offset, offset + 8).map(async id => {
        try {
          const parent = byId.get(id) ?? await readMessageAt(read, channel, id);
          if (parent) return project(parent, { states, preview: true });
        } catch { /* a missing preview does not discard the snapshot */ }
      }));
      parents.push(...batch.filter((parent): parent is ProjectedMessage => parent !== undefined));
    }
    const goals = new Map<string, Map<string, ProjectedMessage>>();
    for (const entry of [...scanned, ...queued]) {
      const goal = entry.message.labels?.goal;
      if (typeof goal !== 'string' || !threadId.test(goal)) continue;
      const group = goals.get(goal) ?? new Map<string, ProjectedMessage>();
      goals.set(goal, group);
      group.set(entry.message.id, task(entry));
    }
    return {
      channel,
      channels,
      checkedAt: new Date().toISOString(),
      messages: activity.map(m => project(m, { states })),
      tasks: queued.map(task),
      settled: ordered.slice(0, SETTLED_LIMIT).map(task),
      parents,
      ...(open.tasks.length > LIMIT ? { openCapped: true as const } : {}),
      ...(ordered.length > SETTLED_LIMIT ? { settledCapped: true as const } : {}),
      ...(scanCapped ? { settledPartial: true as const } : {}),
      [goalGroups]: goals,
    };
  }, { channels, readThread, readHistory });
}

const TAG_REFRESH_MS = 30_000;

// Serve overwrites X-Forwarded-For with the calling node's tailnet address and drops
// whatever its caller sent, so one address here is Tailscale's word for the device.
// Serve never gives a tagged device a login; resolving that address to the node's
// tags is what admits it, without opening the viewer to the rest of the tailnet.
function sourceAddress(header: unknown) {
  if (typeof header !== 'string') return undefined;
  const address = header.trim();
  return isIP(address) ? address : undefined;
}

// `Self` matters: a request from the serving node itself arrives with that node's
// address, and it is a tailnet caller like any other.
export function nodesByAddress(status?: TailnetStatus): Map<string, readonly string[]> {
  return new Map<string, readonly string[]>([status?.Self, ...Object.values(status?.Peer ?? {})]
    .filter((node): node is TailnetNode => Boolean(node)).flatMap(node =>
      (Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [])
        .map((ip): [string, readonly string[]] => [ip, Array.isArray(node.Tags) ? node.Tags : []])));
}

export function deviceTagResolver({
  bin = process.env.VIEWER_TAILSCALE_BIN || 'tailscale',
  refreshMs = TAG_REFRESH_MS,
  read = async (): Promise<TailnetStatus> => JSON.parse((await run(bin, ['status', '--json'], { timeout: 3_000, maxBuffer: 8 * 1024 * 1024 })).stdout),
}: { bin?: string; refreshMs?: number; read?: () => Promise<TailnetStatus> } = {}) {
  // `performance.now()` is near zero early in the process, so a zero start would
  // look like a fresh cache and deny the first caller. Start expired instead.
  let at = Number.NEGATIVE_INFINITY;
  let byAddress = new Map<string, readonly string[]>();
  return async (address: string) => {
    if (performance.now() - at > refreshMs) {
      byAddress = nodesByAddress(await read());
      at = performance.now();
    }
    return byAddress.get(address);
  };
}

interface SnapshotOk {
  status: 200;
  data: Snapshot;
}

interface SnapshotDown {
  status: 503;
  data: { error: string };
}

type SnapshotReply = SnapshotOk | SnapshotDown;

interface ReadSlot {
  pending?: Promise<SnapshotReply>;
  cached?: SnapshotReply;
  checked: number;
}

export function viewerServer(readSnapshot: SnapshotSource, { refreshMs = REFRESH_MS, serve, deviceTags }: {
  refreshMs?: number;
  serve?: ServeConfig;
  deviceTags?: (address: string) => Promise<readonly string[] | undefined>;
} = {}) {
  // One coalesced, cached read per configured channel; the key set is bounded by the reader's list.
  const reads = new Map<string, ReadSlot>();
  const resolveTags = serve?.tags?.length ? deviceTags ?? deviceTagResolver() : undefined;
  // Serve has already proven the caller is on the tailnet; this decides whether the
  // caller is the operator's login or a device carrying one of the named tags.
  const authorized = async (request: IncomingMessage) => {
    const login = request.headers['tailscale-user-login'];
    if (typeof login === 'string' && serve?.login && login === serve.login) return true;
    if (!resolveTags) return false;
    const address = sourceAddress(request.headers['x-forwarded-for']);
    if (address === undefined) return false;
    const tags = await resolveTags(address).catch(() => undefined);
    return Array.isArray(tags) && (serve?.tags ?? []).some(tag => tags.includes(tag));
  };
  // Coalesce simultaneous thread reads, but do not keep an unbounded cache keyed by arbitrary IDs.
  const threads = new Map<string, Promise<ThreadPage>>();
  // Only operator-configured paths are embedded. No Board read is needed to
  // show the switcher during first-load failures or a missing thread.
  const live = assets.get('/live');
  if (!live) throw new Error('Viewer page asset is missing');
  const [pageType, page] = live;
  const channelAttr = (readSnapshot.channels ?? []).join(',').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const livePage = page.toString().replace('data-channels=""', () => `data-channels="${channelAttr}"`);
  const failure = 'Board unavailable. Check the local Board service, channel and viewer configuration.';
  const missingPage = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found · Board</title><link rel="stylesheet" href="/live/style.css"></head><body><main class="shell missing-page"><h1>Page not found</h1><p>This Board page isn’t available.</p><p><a href="/live">Back to Board</a></p></main></body></html>';
  const thread = (channel: string, id: string): Promise<ThreadPage> => {
    const key = `${channel}:${id}`;
    const existing = threads.get(key);
    if (existing) return existing;
    if (threads.size >= 32) throw new Error('Too many thread reads');
    const readThread = readSnapshot.readThread;
    if (!readThread) throw new Error('Thread reads are not configured');
    const pending = Promise.resolve().then(() => readThread(channel, id)).finally(() => threads.delete(key));
    threads.set(key, pending);
    return pending;
  };
  const snapshot = (channel: string): Promise<SnapshotReply> => {
    const slot: ReadSlot = reads.get(channel) ?? { checked: 0 };
    reads.set(channel, slot);
    if (slot.pending) return slot.pending;
    if (slot.cached && performance.now() - slot.checked < refreshMs) return Promise.resolve(slot.cached);
    slot.pending = Promise.resolve().then(async (): Promise<SnapshotReply> => {
      try {
        return { status: 200, data: await readSnapshot(channel) };
      } catch {
        return { status: 503, data: { error: failure } };
      }
    }).then(result => {
      slot.cached = result;
      slot.checked = performance.now();
      return result;
    }).finally(() => { slot.pending = undefined; });
    return slot.pending;
  };
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const send = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        'Content-Type': type === 'font/woff2' ? type : `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...extra,
      });
      res.end(body);
    };
    const bound = server.address();
    const port = bound && typeof bound !== 'string' ? bound.port : undefined;
    const authority = serve ? serve.authority : `${HOST}:${port}`;
    if (serve && (typeof bound !== 'string' || !(await authorized(req)))) {
      return send(403, 'text/plain', 'Forbidden');
    }
    const { host, origin, 'sec-fetch-site': site } = req.headers;
    // Serve can rewrite Host to localhost; Origin must still match the external HTTPS authority.
    const expectedOrigin = `${serve ? 'https' : 'http'}://${authority}`;
    if ((host !== authority && !(serve && host === 'localhost')) || (origin !== undefined && origin !== expectedOrigin) ||
        (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      return send(403, 'text/plain', 'Forbidden');
    }
    if (req.method !== 'GET') return send(405, 'text/plain', 'Method not allowed', { Allow: 'GET' });
    const url = req.url ?? '';
    if (url === '/') return send(302, 'text/plain', 'See /live', { Location: '/live' });
    const missing = () => send(404, 'text/html', missingPage);
    // Match literal origin-form paths rather than normalizing dot segments, slashes or hosts.
    const question = url.indexOf('?');
    const path = question === -1 ? url : url.slice(0, question);
    const query = question === -1 ? undefined : url.slice(question + 1);
    const picks = path === '/live' || path === '/api/live' || path === '/api/history';
    if (query !== undefined && (!picks || !query || /[#?]/.test(query) || query.split('&').some(part => !part.includes('=')))) return missing();
    const seen = new Set<string>();
    let channel: string | undefined, id: string | undefined, before: string | undefined;
    for (const [key, value] of new URLSearchParams(query)) {
      if (seen.has(key)) return missing();
      seen.add(key);
      if (key === 'channel' && readSnapshot.channels?.includes(value)) channel = value;
      else if (key === 'thread' && path !== '/api/history' && threadId.test(value)) id = value;
      else if (key === 'before' && path === '/api/history' && threadId.test(value) && BigInt(value) > 0n) before = value;
      else if (!(key === 'view' && path === '/live' && views.has(value))) return missing();
    }
    if (path === '/live') return send(200, pageType, livePage);
    const asset = assets.get(path);
    if (asset) return send(200, ...asset);
    if (path === '/api/history') {
      channel ??= readSnapshot.channels?.[0] ?? '';
      const readHistory = readSnapshot.readHistory;
      if (typeof readHistory !== 'function') return send(503, 'application/json', JSON.stringify({ error: failure }));
      try {
        return send(200, 'application/json', JSON.stringify(await readHistory(channel, before)));
      } catch (error) {
        if (error === notFound) return missing();
        return send(503, 'application/json', JSON.stringify({ error: failure }));
      }
    }
    if (path !== '/api/live') return missing();
    channel ??= readSnapshot.channels?.[0] ?? '';
    try {
      const discussion = id === undefined ? undefined : await thread(channel, id);
      const result = await snapshot(channel);
      if (result.status !== 200 || !discussion) return send(result.status, 'application/json', JSON.stringify(result.data));
      const data = result.data;
      const tasks = data[goalGroups]?.get(discussion.root.id);
      const states = new Map<string, string>([...(data.tasks ?? []), ...(data.settled ?? []), ...(data.messages ?? []), ...(tasks?.values() ?? [])]
        .filter(entry => entry.state).map(entry => [entry.id, entry.state] as [string, string]));
      const withNeeds = (entry: ProjectedMessage) => entry.needs
        ? { ...entry, needs: entry.needs.map(need => ({ ...need, state: states.get(need.id) ?? need.state })) } : entry;
      return send(200, 'application/json', JSON.stringify({ ...data, thread: {
        ...discussion, root: withNeeds(discussion.root), replies: discussion.replies.map(withNeeds), goalTasks: [...tasks?.values() ?? []],
      } }));
    } catch (error) {
      if (error === notFound) return missing();
      return send(503, 'application/json', JSON.stringify({ error: failure }));
    }
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const port = portNumber(process.env.VIEWER_PORT ?? 4101);
    const read = boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT ?? 4100 });
    const server = viewerServer(read);
    server.on('error', error => {
      console.error(`Viewer could not listen (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
      process.exitCode = 1;
    });
    server.listen(port, HOST, () => console.log(`Board viewer: http://${HOST}:${port}/live`));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
