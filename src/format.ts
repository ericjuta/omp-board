import { Array as Arr, DateTime, Effect, Option, Record as Rec, Schema, String as Str } from 'effect';
import type { BoardInput } from './types.ts';
import { provenance } from './command.ts';

const OptionalString = Schema.NullOr(Schema.String).pipe(Schema.optional);
const Author = Schema.Struct({
  name: OptionalString,
  via: Schema.Struct({ name: OptionalString }).pipe(Schema.NullOr, Schema.optional),
});
const Claim = Schema.Struct({ actor: OptionalString, until: OptionalString });
const Blocked = Schema.Struct({ kind: OptionalString, reason: OptionalString });
const Task = Schema.Struct({
  state: Schema.String,
  needs: Schema.String.pipe(Schema.Array, Schema.NullOr, Schema.optional),
  result: OptionalString,
  reason: OptionalString,
  blocked: Blocked.pipe(Schema.NullOr, Schema.optional),
  claim: Claim.pipe(Schema.NullOr, Schema.optional),
});
/** The one message shape vb returns: decoded at the wire boundary, never trusted as a cast. */
export const Message = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  channel: Schema.String.pipe(Schema.optional),
  createdAt: OptionalString,
  deleted: Schema.Boolean.pipe(Schema.optional),
  labels: Schema.Record(Schema.String, Schema.String).pipe(Schema.NullOr, Schema.optional),
  author: Author.pipe(Schema.NullOr, Schema.optional),
  task: Task.pipe(Schema.NullOr, Schema.optional),
});
export type Wire = typeof Message.Type;

const decodeMessage = Schema.decodeUnknownOption(Message);

export function wire(value: unknown): Wire {
  const decoded = decodeMessage(value);
  if (Option.isNone(decoded)) throw new Error('Not a board message.');
  return decoded.value;
}

const TaskRow = Schema.Struct({ message: Schema.Unknown, replies: Schema.Finite.pipe(Schema.optional) });
const TaskPage = Schema.Struct({
  tasks: Schema.Unknown.pipe(Schema.Array, Schema.optional),
  cursor: Schema.String.pipe(Schema.optional),
  task: Schema.Unknown.pipe(Schema.optional),
  outcome: Schema.String.pipe(Schema.optional),
  claim: Schema.Struct({ until: Schema.String.pipe(Schema.optional) }).pipe(Schema.optional),
});
const ThreadPage = Schema.Struct({ message: Schema.Unknown, replies: Schema.Array(Schema.Unknown) });
const ChannelPage = Schema.Struct({
  threads: Schema.Struct({
    message: Schema.Unknown,
    replies: Schema.Finite.pipe(Schema.optional),
    last: Schema.Unknown.pipe(Schema.optional),
  }).pipe(Schema.Array),
  cursor: Schema.String.pipe(Schema.optional),
  older: Schema.NullOr(Schema.String).pipe(Schema.optional),
});
const WaitPage = Schema.Struct({
  event: Schema.Struct({ type: Schema.String.pipe(Schema.optional), message: Schema.Unknown.pipe(Schema.optional) }),
});
const OpenPage = Schema.Struct({ tasks: Schema.Array(Schema.Struct({ message: Schema.Unknown })) });
const decodeTaskPage = Schema.decodeUnknownOption(TaskPage.pipe(Schema.fromJsonString));
const decodeTaskRow = Schema.decodeUnknownOption(TaskRow);
const decodeThreadPage = Schema.decodeUnknownOption(ThreadPage.pipe(Schema.fromJsonString));
const decodeChannelPage = Schema.decodeUnknownOption(ChannelPage.pipe(Schema.fromJsonString));
const decodeWaitPage = Schema.decodeUnknownOption(WaitPage.pipe(Schema.fromJsonString));
const decodeOpenPage = Schema.decodeUnknownOption(OpenPage.pipe(Schema.fromJsonString));

const JsonOut = Schema.fromJsonString(Schema.Unknown);
const json = (value: unknown): string => Effect.runSync(Schema.encodeEffect(JsonOut)(value));

const holderOf = (actor: string | null | undefined): string | undefined => actor === undefined || actor === null ? undefined : Option.getOrElse(Arr.last(Str.split('+')(actor)), () => actor);

function stamp(iso: string | null | undefined): string {
  const parsed = DateTime.make(iso ?? '');
  if (Option.isNone(parsed)) return 'unknown time';
  return `${Str.slice(0, 16)(DateTime.toDate(parsed.value).toISOString())}Z`;
}

/** Routing labels only: `board.*` labels repeat the task state. */
function routing(message: Wire): string[] {
  const labels = message.labels ?? {};
  return Arr.map(
    Arr.filter(Rec.toEntries(labels), ([key]) => !Str.startsWith('board.')(key)),
    ([key, value]) => `${key}=${value}`,
  );
}

/** A task as the model needs it: IDs, state and what it waits for, without the board's bookkeeping. */
export function brief({ message, textLimit }: { message: Wire; textLimit: number }): Record<string, unknown> {
  const { task } = message;
  const labels = routing(message);
  const needs = task?.needs ?? [];
  const claim = task?.claim;
  const blocked = task?.blocked;
  const result = task?.result;
  const settled = result === undefined || result === null ? undefined : provenance(result);
  return {
    id: message.id,
    ...(task === undefined || task === null ? {} : { state: task.state }),
    ...(textLimit > 0 ? { text: Str.slice(0, textLimit)(message.text) } : {}),
    ...(textLimit > 0 && message.text.length > textLimit ? { clipped: true } : {}),
    ...(textLimit > 0 && labels.length > 0 ? { labels } : {}),
    ...(needs.length > 0 ? { needs } : {}),
    ...(claim?.until === undefined || claim.until === null ? {} : { holder: holderOf(claim.actor), until: claim.until }),
    ...(blocked === undefined || blocked === null ? {} : { hold: { kind: blocked.kind, reason: blocked.reason } }),
    ...(result === undefined || result === null ? {} : settled === undefined ? { result }
      : { ...(settled.outcome === '' ? {} : { result: settled.outcome }), verification: settled.verification }),
    ...(task?.reason === undefined || task.reason === null ? {} : { reason: task.reason }),
  };
}

/** JSON with one field per line and plain lists inline: compact to read, and no line long enough for a host to clip. */
function renderLines(value: unknown, indent: string): string {
  if (value === null || value === undefined || typeof value !== 'object' || Arr.isArray(value) && Arr.every(value, item => typeof item !== 'object')) return json(value);
  const inner = `${indent} `;
  const entries = Arr.isArray(value)
    ? Arr.map(value, item => renderLines(item, inner))
    : Arr.map(
      Arr.filter(Rec.toEntries(value as Record<string, unknown>), ([, item]) => item !== undefined),
      ([key, item]) => `${json(key)}: ${renderLines(item, inner)}`,
    );
  const [open, close] = Arr.isArray(value) ? ['[', ']'] : ['{', '}'];
  return `${open}\n${Arr.join(Arr.map(entries, entry => inner + entry), ',\n')}\n${indent}${close}`;
}

export function lines(value: unknown): string { return renderLines(value, ''); }

/** The open tasks a task_list printed, or `undefined` when the output is not a task page. */
export function openTasks(output: string): readonly { message: unknown }[] | undefined {
  const decoded = decodeOpenPage(output);
  return Option.isNone(decoded) ? undefined : decoded.value.tasks;
}

function taskOutput(input: BoardInput, output: string): string {
  const decoded = decodeTaskPage(output);
  if (Option.isNone(decoded)) throw new Error('Not a task page.');
  const parsed = decoded.value;
  if (input.action === 'task_plan') {
    const plan = input.plan ?? [];
    return lines({ tasks: Arr.map(parsed.tasks ?? [], (entry, index) => ({ key: plan[index]?.key, ...brief({ message: wire(entry), textLimit: 0 }) })) });
  }
  if (input.action === 'task_list') {
    const rows = Arr.flatMap(parsed.tasks ?? [], entry => {
      const row = decodeTaskRow(entry);
      return Option.isNone(row) ? [] : [row.value];
    });
    // Whole rows always: shorten every text before dropping any task from the page.
    for (const textLimit of [300, 60, 0]) {
      const page = lines({
        tasks: Arr.map(rows, ({ message, replies }) => ({ ...brief({ message: wire(message), textLimit }), ...(replies === undefined || replies === 0 ? {} : { replies }) })),
        cursor: parsed.cursor,
      });
      if (page.length <= outputLimit || textLimit === 0) return page;
    }
  }
  return lines({
    task: brief({ message: wire(parsed.task), textLimit: 600 }),
    ...(parsed.outcome === undefined ? {} : { outcome: parsed.outcome }),
    ...(parsed.claim?.until === undefined ? {} : { claim: { until: parsed.claim.until } }),
  });
}

function heading(message: Wire): string {
  const { author, task } = message;
  const name = author?.name ?? '';
  const via = author?.via?.name ?? '';
  const who = name === '' ? 'unknown author' : `${name}${via === '' ? '' : ` via ${via}`}`;
  const labels = routing(message);
  const state = task === undefined || task === null ? '' :
    task.state === 'claimed' && task.claim?.until !== undefined && task.claim.until !== null ? `claimed by ${holderOf(task.claim.actor)} until ${stamp(task.claim.until)}` :
    task.state === 'waiting' && (task.needs?.length ?? 0) > 0 ? `waiting on ${Arr.join(Arr.map(task.needs ?? [], id => `#${id}`), ' ')}` :
    task.state === 'blocked' ? `blocked (${task.blocked?.kind ?? 'hold'}): ${task.blocked?.reason ?? ''}` :
    (task.result ?? '') !== '' || (task.reason ?? '') !== '' ? `${task.state}: ${task.result ?? task.reason}` : task.state;
  return Arr.join(Arr.filter([
    `#${message.id}  ${who} · ${stamp(message.createdAt)}`,
    labels.length > 0 ? `[${Arr.join(labels, ' ')}]` : '',
    state === '' ? '' : `task ${state}`,
  ], part => part !== ''), '  ');
}

/** Break a long line at spaces: hosts that clip long output lines then still show all of it. */
function wrap(line: string): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 600) {
    const found = Str.lastIndexOf(' ')(Str.slice(0, 601)(rest));
    const cut = Option.getOrElse(found, () => -1);
    if (cut < 300) break;
    parts.push(Str.slice(0, cut)(rest));
    rest = Str.slice(cut + 1)(rest);
  }
  return [...parts, rest];
}

/** One message, whole. Only `textLimit` shortens it, and then it says so. */
function block(message: Wire, lead: string, indent: string, textLimit = Infinity): string {
  const text = message.deleted === true ? '[deleted]' : message.text;
  const shown = text.length > textLimit ? `${Str.slice(0, textLimit)(text)}\n[clipped: ${text.length - textLimit} more characters]` : text;
  const body = Arr.join(Arr.map(Arr.flatMap(Str.split('\n')(shown), wrap), line => indent + line), '\n');
  return `${lead}${heading(message)}\n${body}`;
}

function threadOutput(input: BoardInput, output: string): string {
  const decoded = decodeThreadPage(output);
  if (Option.isNone(decoded)) throw new Error('Not a thread page.');
  const page = decoded.value;
  const root = wire(page.message);
  // IDs are positions in the board's log, so "after" is a plain comparison, whichever thread the ID came from.
  const after = input.after === undefined ? undefined : BigInt(Str.split('.')(input.after)[0]);
  const replies = Arr.filter(Arr.map(page.replies, wire), reply => after === undefined || BigInt(reply.id) > after);
  const blocks = Arr.map(replies, reply => block(reply, '  ↳ ', '    '));
  const budget = outputLimit - 600;
  const size = (parts: string[]) => Arr.reduce(parts, 0, (total, part) => total + part.length + 1);
  const next = (last: string) => `last #${last}. For what comes next: wait or read "${root.id}" with after="${last}".`;
  if (input.after !== undefined) {
    // A page forward from a cursor: oldest first, and never a cut reply.
    let shown = 0;
    while (shown < blocks.length && size(Arr.take(shown + 1)(blocks)) <= budget) shown++;
    if (blocks.length === 0) return `${heading(root)}\nNo replies after #${input.after}.\n${next(input.after)}`;
    const last = replies[shown - 1].id;
    return Arr.join([`${heading(root)}  (replies after #${input.after})`, ...Arr.take(shown)(blocks),
      shown < blocks.length ? `${blocks.length - shown} more replies: read "${root.id}" with after="${last}".` : next(last)], '\n');
  }
  const whole = block(root, '', '      ');
  const last = Option.getOrElse(Arr.last(replies), () => root).id;
  if (size([whole, ...blocks]) <= budget) return Arr.join([whole, ...blocks, next(last)], '\n');
  // Too long for one result: the newest replies matter most, so keep those whole and page the rest.
  const start = block(root, '', '      ', 1500);
  let from = blocks.length;
  while (from > 0 && size([start, ...Arr.drop(from - 1)(blocks)]) <= budget) from--;
  return Arr.join([start, `… ${from} earlier replies not shown: read "${root.id}" with after="${root.id}" to page from the first.`,
    ...Arr.drop(from)(blocks), next(last)], '\n');
}

function channelOutput(input: BoardInput, output: string): string {
  const decoded = decodeChannelPage(output);
  if (Option.isNone(decoded)) throw new Error('Not a channel page.');
  const page = decoded.value;
  // Every thread of the page stays: a long root is shortened, never a thread dropped, so the cursors stay exact.
  const rootLimit = Math.max(200, Math.floor((outputLimit - 2000) / Math.max(page.threads.length, 1)) - 500);
  const threads = Arr.map(page.threads, ({ message, replies, last }) => {
    const latest = last === undefined || last === null ? undefined : wire(last);
    const text = latest === undefined ? '' : Str.replace(/\s+/g, ' ')(Str.slice(0, 200)(latest.text));
    const tail = latest === undefined
      ? 'no replies'
      : `${replies} ${replies === 1 ? 'reply' : 'replies'} · last ${heading(latest)}: ${text}${latest.text.length > 200 ? '…' : ''}`;
    return `${block(wire(message), '', '      ', rootLimit)}\n      ${tail}`;
  });
  return Arr.join([
    threads.length > 0 ? Arr.join(threads, '\n\n') : `No threads in ${input.channel}${input.after === undefined ? '' : ` after ${input.after}`}.`,
    '',
    ...(page.older === undefined || page.older === null ? [] : [`Older threads: read "${input.channel}" with before="${page.older}".`]),
    `cursor ${page.cursor}: read "${input.channel}" with after="${page.cursor}" for what is new. Read a thread by its ID for every reply.`,
  ], '\n');
}

function waitOutput(input: BoardInput, output: string): string {
  const decoded = decodeWaitPage(output);
  if (Option.isNone(decoded)) throw new Error('Not a wait page.');
  const { event } = decoded.value;
  if (event.message === undefined || event.message === null) return `Event ${event.type ?? 'unknown'} in ${input.channel}. Read it for the current state.`;
  const message = wire(event.message);
  return `${block(message, '', '    ')}\nRead "${input.channel}" with after="${message.id}" for anything later.`;
}

const outputLimit = 16_000;

/** Render the vb result exactly as the tool always has: one function per action family. */
export function render({ input, output }: { input: BoardInput; output: string }): string {
  if (Str.startsWith('task_')(input.action)) return taskOutput(input, output);
  if (input.action === 'wait') return waitOutput(input, output);
  if (input.action === 'read') return /^\d+$/.test(input.channel ?? '') ? threadOutput(input, output) : channelOutput(input, output);
  throw new Error('Not a rendering action.');
}
export const readPages = { decodeThreadPage, decodeChannelPage };
