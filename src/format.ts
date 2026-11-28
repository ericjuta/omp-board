import { Schema } from 'effect';
import type { BoardInput } from './types.ts';
import { provenance } from './command.ts';

const Author = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  via: Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.optional(Schema.NullOr(Schema.String)) }))),
});
const Claim = Schema.Struct({
  actor: Schema.optional(Schema.NullOr(Schema.String)),
  until: Schema.optional(Schema.NullOr(Schema.String)),
});
const Blocked = Schema.Struct({
  kind: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
});
const Task = Schema.Struct({
  state: Schema.String,
  needs: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  result: Schema.optional(Schema.NullOr(Schema.String)),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
  blocked: Schema.optional(Schema.NullOr(Blocked)),
  claim: Schema.optional(Schema.NullOr(Claim)),
});
/** The one message shape vb returns: decoded at the wire boundary, never trusted as a cast. */
export const Message = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  channel: Schema.optional(Schema.String),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  deleted: Schema.optional(Schema.Boolean),
  labels: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  author: Schema.optional(Schema.NullOr(Author)),
  task: Schema.optional(Schema.NullOr(Task)),
});
export type Wire = typeof Message.Type;

const decodeMessage = Schema.decodeUnknownSync(Message);

export function wire(value: unknown): Wire {
  try { return decodeMessage(value); }
  catch { throw new Error('Not a board message.'); }
}

function stamp(iso: string | null | undefined): string {
  const time = Date.parse(iso ?? '');
  return Number.isNaN(time) ? 'unknown time' : `${new Date(time).toISOString().slice(0, 16)}Z`;
}

/** Routing labels only: `board.*` labels repeat the task state. */
function routing(message: Wire): string[] {
  return Object.entries(message.labels ?? {}).filter(([key]) => !key.startsWith('board.')).map(([key, value]) => `${key}=${value}`);
}

/** A task as the model needs it: IDs, state and what it waits for, without the board's bookkeeping. */
export function brief(message: Wire, textLimit: number) {
  const { task } = message;
  const labels = routing(message);
  return {
    id: message.id,
    ...(task ? { state: task.state } : {}),
    ...(textLimit ? { text: message.text.slice(0, textLimit) } : {}),
    ...(textLimit && message.text.length > textLimit ? { clipped: true } : {}),
    ...(textLimit && labels.length ? { labels } : {}),
    ...(task?.needs?.length ? { needs: task.needs } : {}),
    ...(task?.claim?.until ? { holder: task.claim.actor?.split('+').at(-1), until: task.claim.until } : {}),
    ...(task?.blocked ? { hold: { kind: task.blocked.kind, reason: task.blocked.reason } } : {}),
    ...(task?.result ? (() => {
      const settled = provenance(task.result);
      return settled ? { ...(settled.outcome ? { result: settled.outcome } : {}), verification: settled.verification }
        : { result: task.result };
    })() : {}),
    ...(task?.reason ? { reason: task.reason } : {}),
  };
}

/** JSON with one field per line and plain lists inline: compact to read, and no line long enough for a host to clip. */
export function lines(value: unknown, indent = ''): string {
  if (!value || typeof value !== 'object' || Array.isArray(value) && value.every(item => typeof item !== 'object')) return JSON.stringify(value);
  const inner = `${indent} `;
  const entries = Array.isArray(value)
    ? value.map(item => lines(item, inner))
    : Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${JSON.stringify(key)}: ${lines(item, inner)}`);
  const [open, close] = Array.isArray(value) ? '[]' : '{}';
  return `${open}\n${entries.map(entry => inner + entry).join(',\n')}\n${indent}${close}`;
}

function taskOutput(input: BoardInput, output: string): string {
  const parsed: { tasks?: unknown[]; cursor?: string; task?: unknown; outcome?: string; claim?: { until?: string } } = JSON.parse(output);
  if (input.action === 'task_plan') {
    return lines({ tasks: (parsed.tasks ?? []).map((entry, index) => ({ key: input.plan?.[index]?.key, ...brief(wire(entry), 0) })) });
  }
  if (input.action === 'task_list') {
    const rows = (parsed.tasks ?? []).map(entry => entry as { message: unknown; replies?: number });
    // Whole rows always: shorten every text before dropping any task from the page.
    for (const textLimit of [300, 60, 0]) {
      const page = lines({
        tasks: rows.map(({ message, replies }) => ({ ...brief(wire(message), textLimit), ...(replies ? { replies } : {}) })),
        cursor: parsed.cursor,
      });
      if (page.length <= outputLimit || !textLimit) return page;
    }
  }
  return lines({
    task: brief(wire(parsed.task), 600),
    ...(parsed.outcome ? { outcome: parsed.outcome } : {}),
    ...(parsed.claim?.until ? { claim: { until: parsed.claim.until } } : {}),
  });
}

function heading(message: Wire): string {
  const { author, task } = message;
  const who = author?.name ? `${author.name}${author.via?.name ? ` via ${author.via.name}` : ''}` : 'unknown author';
  const labels = routing(message);
  const state = !task ? '' :
    task.state === 'claimed' && task.claim?.until ? `claimed by ${task.claim.actor?.split('+').at(-1)} until ${stamp(task.claim.until)}` :
    task.state === 'waiting' && task.needs?.length ? `waiting on ${task.needs.map(id => `#${id}`).join(' ')}` :
    task.state === 'blocked' ? `blocked (${task.blocked?.kind ?? 'hold'}): ${task.blocked?.reason ?? ''}` :
    task.result || task.reason ? `${task.state}: ${task.result || task.reason}` : task.state;
  return [`#${message.id}  ${who} · ${stamp(message.createdAt)}`, labels.length ? `[${labels.join(' ')}]` : '', state ? `task ${state}` : ''].filter(Boolean).join('  ');
}

/** Break a long line at spaces: hosts that clip long output lines then still show all of it. */
function wrap(line: string): string[] {
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 600) {
    const cut = rest.lastIndexOf(' ', 600);
    if (cut < 300) break;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
  }
  return [...parts, rest];
}

/** One message, whole. Only `textLimit` shortens it, and then it says so. */
function block(message: Wire, lead: string, indent: string, textLimit = Infinity): string {
  const text = message.deleted ? '[deleted]' : message.text;
  const shown = text.length > textLimit ? `${text.slice(0, textLimit)}\n[clipped: ${text.length - textLimit} more characters]` : text;
  return `${lead}${heading(message)}\n${shown.split('\n').flatMap(wrap).map(line => indent + line).join('\n')}`;
}

function threadOutput(input: BoardInput, output: string): string {
  const page: { message: unknown; replies: unknown[] } = JSON.parse(output);
  const root = wire(page.message);
  // IDs are positions in the board's log, so "after" is a plain comparison, whichever thread the ID came from.
  const after = input.after === undefined ? undefined : BigInt(input.after.split('.')[0]);
  const replies = page.replies.map(wire).filter(reply => after === undefined || BigInt(reply.id) > after);
  const blocks = replies.map(reply => block(reply, '  ↳ ', '    '));
  const budget = outputLimit - 600;
  const size = (parts: string[]) => parts.reduce((total, part) => total + part.length + 1, 0);
  const next = (last: string) => `last #${last}. For what comes next: wait or read "${root.id}" with after="${last}".`;
  if (input.after !== undefined) {
    // A page forward from a cursor: oldest first, and never a cut reply.
    let shown = 0;
    while (shown < blocks.length && size(blocks.slice(0, shown + 1)) <= budget) shown++;
    if (!blocks.length) return `${heading(root)}\nNo replies after #${input.after}.\n${next(input.after)}`;
    const last = replies[shown - 1].id;
    return [`${heading(root)}  (replies after #${input.after})`, ...blocks.slice(0, shown),
      shown < blocks.length ? `${blocks.length - shown} more replies: read "${root.id}" with after="${last}".` : next(last)].join('\n');
  }
  const whole = block(root, '', '      ');
  const last = replies.at(-1)?.id ?? root.id;
  if (size([whole, ...blocks]) <= budget) return [whole, ...blocks, next(last)].join('\n');
  // Too long for one result: the newest replies matter most, so keep those whole and page the rest.
  const start = block(root, '', '      ', 1500);
  let from = blocks.length;
  while (from > 0 && size([start, ...blocks.slice(from - 1)]) <= budget) from--;
  return [start, `… ${from} earlier replies not shown: read "${root.id}" with after="${root.id}" to page from the first.`,
    ...blocks.slice(from), next(last)].join('\n');
}

function channelOutput(input: BoardInput, output: string): string {
  const page: { threads: { message: unknown; replies?: number; last?: unknown }[]; cursor?: string; older?: string | null } = JSON.parse(output);
  // Every thread of the page stays: a long root is shortened, never a thread dropped, so the cursors stay exact.
  const rootLimit = Math.max(200, Math.floor((outputLimit - 2000) / Math.max(page.threads.length, 1)) - 500);
  const threads = page.threads.map(({ message, replies, last }) => {
    const latest = last ? wire(last) : undefined;
    const tail = latest
      ? `${replies} ${replies === 1 ? 'reply' : 'replies'} · last ${heading(latest)}: ${latest.text.slice(0, 200).replace(/\s+/g, ' ')}${latest.text.length > 200 ? '…' : ''}`
      : 'no replies';
    return `${block(wire(message), '', '      ', rootLimit)}\n      ${tail}`;
  });
  return [
    threads.length ? threads.join('\n\n') : `No threads in ${input.channel}${input.after === undefined ? '' : ` after ${input.after}`}.`,
    '',
    ...(page.older ? [`Older threads: read "${input.channel}" with before="${page.older}".`] : []),
    `cursor ${page.cursor}: read "${input.channel}" with after="${page.cursor}" for what is new. Read a thread by its ID for every reply.`,
  ].join('\n');
}

function waitOutput(input: BoardInput, output: string): string {
  const { event }: { event: { type?: string; message?: unknown } } = JSON.parse(output);
  if (!event.message) return `Event ${event.type ?? 'unknown'} in ${input.channel}. Read it for the current state.`;
  const message = wire(event.message);
  return `${block(message, '', '    ')}\nRead "${input.channel}" with after="${message.id}" for anything later.`;
}

const outputLimit = 16_000;

/** Render the vb result exactly as the tool always has: one function per action family. */
export function render(input: BoardInput, output: string): string {
  if (input.action.startsWith('task_')) return taskOutput(input, output);
  if (input.action === 'wait') return waitOutput(input, output);
  if (input.action === 'read') return /^\d+$/.test(input.channel ?? '') ? threadOutput(input, output) : channelOutput(input, output);
  throw new Error('Not a rendering action.');
}
