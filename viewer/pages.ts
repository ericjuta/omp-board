import { Array as Arr, DateTime, Effect, Option, Schema } from 'effect';
import type { Missing, Refused } from './failure.ts';
import { missing, refused } from './failure.ts';
import {
  clip,
  goalGroups,
  HISTORY_BYTES,
  HISTORY_LIMIT,
  HISTORY_TITLES,
  HISTORY_TITLE_CACHE,
  HISTORY_WINDOW,
  HISTORY_WINDOWS,
  isPresenceMessage,
  LIMIT,
  PRESENCE_LIMIT,
  presenceOf,
  REPLY_LIMIT,
  SETTLED_LIMIT,
  settledStates,
  TASK_PAGES,
  THREAD_BYTES,
  threadId,
  titleOf,
  type HistoryPage,
  type MessagePage,
  type PresenceEntry,
  type ProjectedMessage,
  type Snapshot,
  type TaskPage,
  type ThreadPage,
  type ThreadResponse,
  type WireEntry,
  type WireMessage,
} from './wire.ts';
import { project } from './wire.ts';

/** One GET against the local Board, already authorized by the reader's credential. */
export type Read = (
  path: string,
  params: Record<string, string>,
  missing?: boolean,
) => Effect.Effect<unknown, Refused | Missing>;

export type Failure = Refused | Missing;

const encodeEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * The exact bytes `JSON.stringify` produced, through the Schema encoder. Every
 * byte budget in this module counts *public* JSON, so the encoding has to match
 * what the client receives, not an upstream length.
 */
const jsonBytes = (value: unknown): number => Buffer.byteLength(encodeJson(value));

function encodeJson(value: unknown): string {
  try {
    return Effect.runSync(encodeEffect(value));
  } catch {
    return '';
  }
}

/** One message by exact channel position; a reply ID resolves to its root, so this reads a log slot. */
const readMessageAt = (read: Read, channel: string, id: string): Effect.Effect<WireMessage | undefined, Failure> =>
  Effect.gen(function*() {
    if (!threadId.test(id) || BigInt(id) === 0n) return undefined;
    const page = (yield* read('/messages', { channel, after: (BigInt(id) - 1n).toString(), limit: '1' })) as MessagePage;
    const item = page.messages[0];
    return item !== undefined && item.id === id && item.channel === channel ? item : undefined;
  });

/**
 * One discussion, root first. Bytes and counts are those of the projected page:
 * a thread that would exceed either cap answers `partial` with the newest
 * replies that fit, and a selected reply outside that window is still retained.
 */
export interface ThreadRead {
  read: Read;
  channels: readonly string[];
  channel: string;
  id: string;
}

export const readThread = ({ read, channels, channel, id }: ThreadRead): Effect.Effect<ThreadPage, Failure> =>
  Effect.gen(function*() {
    if (!Arr.contains(channels, channel) || !threadId.test(id)) return yield* missing();
    // `vb read <id>` uses this route. For a reply ID it returns the root as `message`.
    // Establish the root and its channel before asking for any pages.
    const found = (yield* read(`/messages/${id}`, { limit: '1' }, true)) as ThreadResponse | null;
    if (found === null || found.message === undefined || found.message.channel !== channel) {
      return yield* missing();
    }
    const root = project(found.message);
    const replies: ProjectedMessage[] = [];
    let bytes = jsonBytes(root) + 128;
    const result = (partial: boolean): Effect.Effect<ThreadPage, Failure> =>
      Effect.gen(function*() {
        if (partial && id !== root.id && !Arr.some(replies, reply => reply.id === id) && BigInt(id) > 0n) {
          // A channel cursor is a log position. Read the single message at the requested
          // position, and verify it is the selected reply in this channel and thread.
          const item = yield* readMessageAt(read, channel, id);
          if (item?.re === root.id) {
            const selected = project(item);
            const size = jsonBytes(selected) + 1;
            bytes = jsonBytes(root) + 128 + Arr.reduce(replies, 0, (sum, reply) => sum + jsonBytes(reply) + 1);
            while (replies.length > 0 && (replies.length >= REPLY_LIMIT || bytes + size > THREAD_BYTES)) {
              bytes -= jsonBytes(replies.pop() as ProjectedMessage) + 1;
            }
            replies.push(selected);
          }
        }
        return { root, replies, ...(partial ? { partial: true as const } : {}) };
      });
    if (found.replies.length === 0) return yield* result(false);
    // Board returns the newest without `after`, but a page after a message is oldest first.
    // Small pages also bound each upstream response; the byte limit below is on public JSON.
    const path = `/messages/${root.id}`;
    let after = root.id;
    for (;;) {
      const limit = Math.min(20, REPLY_LIMIT + 1 - replies.length);
      const page = (yield* read(path, { after, limit: String(limit) }, true)) as ThreadResponse | null;
      if (page === null || page.message?.channel !== channel) return yield* missing();
      let overflow = false;
      for (const item of page.replies) {
        if (item.channel !== channel) continue;
        const projected = project(item);
        bytes += jsonBytes(projected) + 1;
        if (replies.length === REPLY_LIMIT || bytes > THREAD_BYTES) {
          overflow = true;
          break;
        }
        replies.push(projected);
      }
      if (overflow) return yield* result(true);
      if (page.replies.length < limit) return yield* result(false);
      const last = Option.getOrUndefined(Arr.last(page.replies));
      if (last === undefined || last.id === after) return yield* refused('Invalid Board thread cursor');
      after = String(last.id);
    }
  });

/** Remember one root title, keeping the cache bounded to its newest entries. */
const rememberTitle = (titles: Map<string, string>, id: string, title: string): void => {
  if (titles.size >= HISTORY_TITLE_CACHE) {
    const oldest = titles.keys().next().value;
    if (oldest !== undefined) titles.delete(oldest);
  }
  titles.set(id, title);
};

/**
 * One channel's history, newest first, as `{documents, before, partial}`. `before` is a
 * message ID: the page holds only messages older than it, and answers with the next such
 * ID or null at the start of the channel. `partial` says older messages may remain.
 *
 * Board's message read pages forward from a cursor or returns the newest page; it has no
 * backward cursor here. A backward page is therefore read as small ascending windows below
 * the boundary, each window's positions no wider than its limit, so no window truncates.
 */
export interface HistoryRead {
  read: Read;
  channels: readonly string[];
  titles: Map<string, string>;
  channel: string;
  before?: string;
}

export const readHistory = ({ read, channels, titles, channel, before }: HistoryRead): Effect.Effect<HistoryPage, Failure> =>
  Effect.gen(function*() {
    if (!Arr.contains(channels, channel)) return yield* missing();
    const documents: { id: string; thread: string; text: string }[] = [];
    let bytes = 0;
    let partial = false;
    let covered: string | null = null;
    const document = (message: WireMessage): { id: string; thread: string; text: string } => {
      const id = clip(message.id, 128);
      const parent = typeof message.re === 'string' && threadId.test(message.re) && message.re !== id
        ? clip(message.re, 128) : id;
      return { id, thread: parent, text: message.deleted === true ? '[Deleted]' : message.text };
    };
    // Messages are ascending; take them newest first. A message that does not fit leaves
    // `covered` at the last one taken, so the next page resumes just below it.
    const take = (messages: WireMessage[]): boolean => {
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.deleted === true || isPresenceMessage(message)) {
          covered = clip(message.id, 128);
          continue;
        }
        const item = document(message);
        const size = jsonBytes(item) + 1;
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
      const page = (yield* read('/messages', { channel, limit: String(HISTORY_LIMIT + 1) })) as MessagePage;
      const messages = Arr.filter(page.messages, (message: WireMessage) => message.channel === channel);
      const whole = take(messages);
      if (!whole || messages.length > HISTORY_LIMIT) partial = true;
      if (covered === null) covered = Option.getOrUndefined(Arr.last(messages))?.id ?? null;
      next = partial ? covered : null;
    } else {
      let floor = BigInt(before);
      let stopped = false;
      for (let window = 0; window < HISTORY_WINDOWS && floor > 0n; window++) {
        const from = floor > BigInt(HISTORY_WINDOW) ? floor - BigInt(HISTORY_WINDOW) : 0n;
        const page = (yield* read('/messages', {
          channel,
          after: from.toString(),
          limit: String(HISTORY_WINDOW),
        })) as MessagePage;
        const messages = Arr.filter(page.messages, (message: WireMessage) => message.channel === channel && BigInt(message.id) < floor);
        const whole = take(messages);
        floor = from;
        if (!whole) {
          stopped = true;
          break;
        }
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
    const wanted = [...new Set(Arr.map(
      Arr.filter(documents, (item: { id: string; thread: string }) => item.thread !== item.id && !roots.has(item.thread)),
      (item: { id: string; thread: string }) => item.thread,
    ))];
    const lookups = Arr.take(Arr.filter(wanted, (id: string) => !titles.has(id)), HISTORY_TITLES);
    const found = yield* Effect.forEach(lookups, (id: string) => Effect.gen(function*() {
      const root = yield* readMessageAt(read, channel, id).pipe(Effect.orElseSucceed(() => undefined));
      return [id, root !== undefined && root.deleted !== true ? titleOf(root.text) : ''] as [string, string];
    }), { concurrency: 'unbounded' });
    for (const [id, title] of found) rememberTitle(titles, id, title);
    return {
      documents: Arr.map(documents, (item: { id: string; thread: string; text: string }) => ({
        id: item.id,
        thread: item.thread,
        title: item.id === item.thread
          ? roots.get(item.id) ?? ''
          : roots.get(item.thread) ?? titles.get(item.thread) ?? '',
        text: item.text,
      })),
      before: next,
      partial,
    };
  });

/**
 * One channel's snapshot: the activity window, the open queue, the newest settled work,
 * previews for parents outside the window, and the goal groups the thread route needs.
 */
export interface SnapshotRead {
  read: Read;
  channels: readonly string[];
  channel: string;
}

export const readSnapshot = ({ read, channels, channel }: SnapshotRead): Effect.Effect<Snapshot, Failure> =>
  Effect.gen(function*() {
    if (!Arr.contains(channels, channel)) return yield* refused('Channel not configured');
    const get = (path: string, extra: Record<string, string> = {}) =>
      read(path, { channel, limit: String(LIMIT), ...extra });
    const [messagesRaw, openRaw] = yield* Effect.all([
      get('/messages'),
      get('/tasks', { state: 'open', limit: String(LIMIT + 1) }),
    ], { concurrency: 'unbounded' });
    const messages = messagesRaw as MessagePage;
    const open = openRaw as TaskPage;
    // Board lists tasks oldest first. Fetch one extra entry to distinguish exactly 200 from a cap.
    const all: WireEntry[] = [];
    let scanCapped = false;
    let after: string | undefined;
    for (let page = 0; page <= TASK_PAGES; page++) {
      const result = (yield* get('/tasks', {
        state: 'all',
        ...(after === undefined ? {} : { after }),
        ...(page === TASK_PAGES ? { limit: '1' } : {}),
      })) as TaskPage;
      if (page === TASK_PAGES) {
        scanCapped = result.tasks.length > 0;
        break;
      }
      all.push(...result.tasks);
      if (result.tasks.length < LIMIT || result.cursor == null) break;
      after = String(result.cursor);
    }
    const visible = (entry: WireEntry): boolean =>
      entry.message.channel === channel && entry.message.deleted !== true;
    const scanned = Arr.filter(all, visible);
    const queued = Arr.take(Arr.filter(open.tasks, visible), LIMIT);
    const states = new Map<string, string>(Arr.map([...scanned, ...Arr.filter(open.tasks, visible)],
      (entry: WireEntry): [string, string] => [entry.message.id, clip(entry.message.task?.state, 32)]));
    const task = (entry: WireEntry): ProjectedMessage => project(entry.message, { replies: entry.replies, states });
    const ordered = Arr.sort(Arr.filter(scanned, (entry: WireEntry) =>
      settledStates.has(clip(entry.message.task?.state, 32))),
    (a: WireEntry, b: WireEntry) => {
      const x = b.message.version ?? 0;
      const y = a.message.version ?? 0;
      return x === y ? 0 : x < y ? -1 : 1;
    });
    const channelMessages = Arr.reverse(Arr.filter(Arr.takeRight(messages.messages, LIMIT),
      (message: WireMessage) => message.channel === channel));
    const presenceByAuthor = new Map<string, PresenceEntry>();
    for (const message of channelMessages) {
      const entry = presenceOf(message);
      if (entry !== undefined && !presenceByAuthor.has(entry.author) && presenceByAuthor.size < PRESENCE_LIMIT) {
        presenceByAuthor.set(entry.author, entry);
      }
    }
    const presence = [...presenceByAuthor.values()];
    const activity = Arr.filter(channelMessages, (message: WireMessage) => !isPresenceMessage(message));
    const known = new Set<string>([
      ...Arr.map(activity, (message: WireMessage) => message.id),
      ...Arr.map(queued, (entry: WireEntry) => entry.message.id),
      ...Arr.map(Arr.take(ordered, SETTLED_LIMIT), (entry: WireEntry) => entry.message.id),
    ]);
    const missingParents = [...new Set(Arr.filter(
      Arr.map(activity, (message: WireMessage) => message.replyTo ?? message.re),
      (id): id is string => id !== undefined && threadId.test(id) && !known.has(id),
    ))];
    // Replies may outlive their parent in the activity window. Look up that exact message
    // within the channel, using the same deadline and bounded concurrency.
    const byId = new Map<string, WireMessage>(Arr.map(scanned,
      (entry: WireEntry): [string, WireMessage] => [entry.message.id, entry.message]));
    const parents: ProjectedMessage[] = [];
    for (let offset = 0; offset < missingParents.length; offset += 8) {
      const batch = yield* Effect.forEach(Arr.take(Arr.drop(missingParents, offset), 8), (id: string) =>
        Effect.gen(function*() {
          let parent = byId.get(id);
          if (parent === undefined) {
            parent = yield* readMessageAt(read, channel, id).pipe(Effect.orElseSucceed(() => undefined));
          }
          if (parent === undefined) return undefined;
          return project(parent, { states, preview: true });
        }), { concurrency: 'unbounded' });
      parents.push(...Arr.filter(batch, (parent): parent is ProjectedMessage => parent !== undefined));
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
      checkedAt: DateTime.formatIso(DateTime.nowUnsafe()),
      messages: Arr.map(activity, (message: WireMessage) => project(message, { states })),
      tasks: Arr.map(queued, task),
      settled: Arr.map(Arr.take(ordered, SETTLED_LIMIT), task),
      parents,
      ...(presence.length > 0 ? { presence } : {}),
      ...(open.tasks.length > LIMIT ? { openCapped: true as const } : {}),
      ...(ordered.length > SETTLED_LIMIT ? { settledCapped: true as const } : {}),
      ...(scanCapped ? { settledPartial: true as const } : {}),
      [goalGroups]: goals,
    };
  });
