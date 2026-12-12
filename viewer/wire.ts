import { Array as Arr, DateTime, Option, Record as Rec, String as Str } from 'effect';
import { isIP } from 'node:net';

// Board wire shapes. The reader validates ids and text before use, then clips every
// field it projects; these types describe what the local API returns, not who sent it.
export interface WireTask {
  state?: string;
  needs?: unknown[];
  blocked?: { kind?: string; reason?: string };
  claim?: { until?: string };
  result?: string;
  reason?: string;
}

export interface WireMessage {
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

export interface WireEntry {
  message: WireMessage;
  replies?: number;
}

export interface MessagePage {
  messages: WireMessage[];
}

export interface ThreadResponse {
  message?: WireMessage;
  replies: WireMessage[];
}

export interface TaskPage {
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

/** One self-reported session presence heartbeat. Never names a lease holder. */
export type PresenceStatus = 'working' | 'idle' | 'done';

export interface PresenceEntry {
  author: string;
  status: PresenceStatus;
  model?: string;
  at: string;
  note?: string;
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
  presence?: PresenceEntry[];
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
  listChannels?: () => Promise<readonly string[]>;
  readThread?: (channel: string, id: string) => Promise<ThreadPage>;
  readHistory?: (channel: string, before?: string) => Promise<HistoryPage>;
}

// `tailscale status --json` reports `null` for a node without tags and includes
// fields this viewer ignores; only the two below are read.
export interface TailnetNode {
  TailscaleIPs?: string[] | null;
  Tags?: string[] | null;
  [key: string]: unknown;
}

export interface TailnetStatus {
  Self?: TailnetNode;
  Peer?: Record<string, TailnetNode>;
}

export const HOST = '127.0.0.1';
export const LIMIT = 50;
export const MAX_BYTES = 4 * 1024 * 1024;
export const REFRESH_MS = 5_000;
export const TASK_PAGES = 4;
export const SETTLED_LIMIT = 10;
export const REPLY_LIMIT = 200;
export const THREAD_BYTES = 512 * 1024;
// A history page is a bounded, newest-first slice of one channel: at most this many
// documents and bytes, read backwards in small windows so each upstream read stays small.
export const HISTORY_LIMIT = 200;
export const HISTORY_BYTES = 1024 * 1024;
export const HISTORY_WINDOW = 50;
export const HISTORY_WINDOWS = 8;
export const HISTORY_TITLES = 16;
export const HISTORY_TITLE_CACHE = 512;
export const MAX_CHANNELS = 20;
export const MAX_REPOS = 100;
export const PRESENCE_LIMIT = 20;
export const TAG_REFRESH_MS = 30_000;
export const views = new Set(['overview', 'queue', 'settled', 'activity', 'stories']);
export const presenceStatuses = new Set<PresenceStatus>(['working', 'idle', 'done']);
export const threadId = /^\d{1,128}$/;
export const goalGroups = Symbol('goal groups');
/** A read named a message, thread or channel outside the operator's list. */
export const notFound = Symbol('not found');
export const settledStates = new Set(['completed', 'failed', 'canceled']);

export function clip(value: unknown, limit: number): string;
export function clip(limit: number): (value: unknown) => string;
export function clip(...args: unknown[]): string | ((value: unknown) => string) {
  const [value, limit] = (typeof args[0] === 'number' ? [args[1], args[0]] : args) as [unknown, number];
  if (typeof value === 'number') return (other: unknown) => clip(other, value);
  return typeof value === 'string' ? Str.slice(0, limit)(value) : '';
}

// A thread's title is its root's first line: enough to recognise a result, not a summary.
// The first line is taken by locating the newline rather than splitting the whole text,
// so a history page of long messages does not allocate a line array per document.
export const titleOf = (text: unknown): string => {
  if (typeof text !== 'string') return '';
  const at = Option.getOrUndefined(Str.indexOf('\n')(text));
  const head = at === undefined
    ? text
    : Str.slice(0, at > 0 && text[at - 1] === '\r' ? at - 1 : at)(text);
  const line = Str.trim(Str.replace(/\s+/g, ' ')(head));
  return line.length > 160 ? `${Str.slice(0, 159)(line)}…` : line;
};

// The plugin appends this trailer to a completion result: tier, method, time.
export const verificationNote = /\[verification: (agent|process|human) \| ([^|\]]{1,200}) \| (\d{4}-\d\d-\d\dT\d\d:\d\dZ)\]$/;

const modelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,79}$/;
const defaultPresenceText = /^Presence:\s+(?:working|idle|done)(?:\s+\([^)]+\))?$/;

/** True for dedicated session presence heartbeats, which surface in the rail rather than the activity feed. */
export const isPresenceMessage = (message: WireMessage): boolean =>
  message.task === undefined && message.labels?.kind === 'presence';

/** Extract a bounded, self-reported presence record from a heartbeat message; ignores invalid shapes. */
export function presenceOf(message: WireMessage): PresenceEntry | undefined {
  if (message.deleted === true || !isPresenceMessage(message)) return undefined;
  const rawStatus = message.labels?.status;
  if (typeof rawStatus !== 'string' || !presenceStatuses.has(rawStatus as PresenceStatus)) return undefined;
  const author = Str.trim(clip(message.author?.name, 160));
  if (author === '') return undefined;
  const parsed = typeof message.createdAt === 'string' ? DateTime.make(message.createdAt) : Option.none<DateTime.Utc>();
  if (Option.isNone(parsed)) return undefined;
  const rawModel = message.labels?.model;
  const model = typeof rawModel === 'string' && modelPattern.test(rawModel) ? clip(rawModel, 80) : undefined;
  const candidate = titleOf(message.text);
  const note = candidate !== '' && !defaultPresenceText.test(candidate) ? candidate : undefined;
  return {
    author,
    status: rawStatus as PresenceStatus,
    at: DateTime.formatIso(parsed.value),
    ...(model === undefined ? {} : { model }),
    ...(note === undefined ? {} : { note }),
  };
}

export interface ProjectOptions {
  replies?: number;
  states?: Map<string, string>;
  preview?: boolean;
}

export function project(message: WireMessage, options?: ProjectOptions): ProjectedMessage;
export function project(options?: ProjectOptions): (message: WireMessage) => ProjectedMessage;
export function project(...args: unknown[]): ProjectedMessage | ((message: WireMessage) => ProjectedMessage) {
  const [message, options] = (typeof args[0] === 'object' && args[0] !== null && 'text' in args[0]
    ? args
    : [args[1], args[0]]) as [WireMessage | undefined, ProjectOptions | undefined];
  if (message === undefined) return (other: WireMessage) => projectMessage(other, options ?? {});
  return projectMessage(message, options ?? {});
}

function projectMessage(message: WireMessage, { replies, states, preview = false }: ProjectOptions = {}): ProjectedMessage {
  if (typeof message.id !== 'string' || typeof message.text !== 'string') throw new Error('Invalid Board message');
  const { task } = message;
  const state = clip(task?.state, 32);
  const until = state === 'claimed' ? task?.claim?.until : undefined;
  // An unparseable lease is omitted rather than guessed; a claimed task always has one.
  const lease = typeof until === 'string' ? DateTime.make(until) : Option.none<DateTime.Utc>();
  // `DateTime.make` parses exactly the strings `Date.parse` accepts, but reports
  // rejection as `None` instead of `NaN`; the lease is formatted only when known.
  // Routing labels only: board.* labels repeat the task state.
  const labels: string[] = [];
  let labelsPartial = false;
  for (const [key, value] of Rec.toEntries(message.labels ?? {})) {
    if (Str.startsWith('board.')(key) || typeof value !== 'string') continue;
    if (labels.length === 10) {
      labelsPartial = true;
      break;
    }
    const label = `${key}=${value}`;
    labels.push(clip(label, 120));
    if (label.length > 120) labelsPartial = true;
  }
  const needsField = task?.needs;
  const needs = Arr.map((id: string) => ({ id: clip(id, 128), state: states?.get(id) ?? '' }))(
    Arr.take(20)(Arr.filter((id): id is string => typeof id === 'string')(Arr.isArray(needsField) ? needsField : [])));
  const hold = state === 'blocked' ? task?.blocked : undefined;
  const settledNote = settledStates.has(state) ? task?.result ?? task?.reason : '';
  const note = typeof settledNote === 'string' ? settledNote : '';
  const trimmed = Str.trimEnd(note);
  const proof = typeof settledNote === 'string' ? verificationNote.exec(trimmed) : null;
  const outcome = proof !== null
    ? clip(Str.trimEnd(Str.replace(verificationNote, '')(trimmed)), 1000)
    : clip(settledNote, 1000);
  const replyCount = typeof replies === 'number' && Number.isInteger(replies) && replies > 0 ? replies : 0;
  const text = message.deleted === true
    ? '[Deleted]'
    : preview === true && message.text.length > 240 ? `${clip(message.text, 239)}…` : message.text;
  // The claim holder and task owner are never projected.
  return {
    id: clip(message.id, 128),
    rootId: clip(message.re ?? message.id, 128),
    replyTo: clip(message.replyTo ?? message.re, 128),
    author: clip(message.author?.name, 160),
    at: clip(message.createdAt, 40),
    text,
    state,
    ...(Option.isSome(lease) ? { leaseUntil: DateTime.formatIso(lease.value) } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(labelsPartial ? { labelsPartial: true } : {}),
    ...(needs.length > 0 ? { needs } : {}),
    ...(hold !== undefined ? { hold: { kind: clip(hold.kind, 64), reason: clip(hold.reason, 1000) } } : {}),
    ...(outcome !== '' ? { outcome } : {}),
    // The trailer grammar allows 200 characters; keep all of it rather than truncating the basis.
    ...(proof !== null ? { verification: { tier: proof[1], how: proof[2], at: proof[3] } } : {}),
    ...(replyCount > 0 ? { replies: replyCount } : {}),
  };
}

export const portNumber = (raw: string | number): number => {
  const text = String(raw);
  if (!/^[1-9]\d{0,4}$/.test(text) || Number(text) > 65535) throw new Error('Invalid viewer or Board port');
  return Number(text);
};

// Exact pins, always available even if optional repo discovery fails.
export const channelList = (configured?: string): readonly string[] => {
  const channels = typeof configured === 'string'
    ? [...new Set(Arr.map((path: string) => Str.trim(path))(Str.split(',')(configured)))]
    : [];
  if (channels.length === 0 || channels.length > MAX_CHANNELS ||
      Arr.some(channels, path => !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i.test(path) || path.length > 500)) {
    throw new Error(`Set VIEWER_CHANNEL to exact Board channel paths, comma-separated (at most ${MAX_CHANNELS}); the first is the default`);
  }
  return channels;
};

// Serve overwrites X-Forwarded-For with the calling node's tailnet address and drops
// whatever its caller sent, so one address here is Tailscale's word for the device.
// Serve never gives a tagged device a login; resolving that address to the node's
// tags is what admits it, without opening the viewer to the rest of the tailnet.
export const sourceAddress = (header: unknown): string | undefined => {
  if (typeof header !== 'string') return undefined;
  const address = Str.trim(header);
  return isIP(address) !== 0 ? address : undefined;
};

// `Self` matters: a request from the serving node itself arrives with that node's
// address, and it is a tailnet caller like any other.
export function nodesByAddress(status?: TailnetStatus): Map<string, readonly string[]> {
  // A node without `TailscaleIPs` contributes nothing; a node without `Tags` is a
  // tailnet device with no tags, which still maps (to an empty list) so it denies.
  const nodes: TailnetNode[] = [];
  for (const node of [status?.Self, ...Rec.values(status?.Peer ?? {})]) {
    if (typeof node === 'object' && node !== null) nodes.push(node);
  }
  const pairs: [string, readonly string[]][] = [];
  for (const node of nodes) {
    for (const ip of Arr.isArray(node.TailscaleIPs) ? node.TailscaleIPs : []) {
      pairs.push([ip, Arr.isArray(node.Tags) ? node.Tags : []]);
    }
  }
  return new Map<string, readonly string[]>(pairs);
}
