import { Array as Arr, Effect, Option, Record as Rec, Schema, String as Str } from 'effect';
import type { ChildProcessSpawner } from 'effect/process';
import { command, label, planBody, plainThread, presenceBody } from './command.ts';
import { destination, sessionProfile } from './endpoint.ts';
import { BoardCancelled, BoardUnavailable, BoardUnreadable, InvalidInput } from './errors.ts';
import type { BoardError } from './errors.ts';
import { cliPath, execVb, vbEnv } from './client.ts';
import type { VbResult } from './client.ts';
import { brief, lines, openTasks, render, wire } from './format.ts';
import { runtime } from './runtime.ts';
import type { BoardInput } from './types.ts';

const taskErrors = {
  task_claimed: 'Another claim already holds the task. Read it before starting work.',
  claim_not_held: 'This session holds no claim on the task.',
  claim_lost: 'This session’s lease expired or the task moved on. Stop working under that claim.',
  task_finished: 'The task is already finished.',
  task_waiting: 'The task is waiting for its dependencies.',
  task_blocked: 'The task is blocked.',
  task_assigned: 'The task is assigned to another profile.',
  task_not_owned: 'Only the task owner can do that.',
  not_a_task: 'That thread is not a task.',
  channel_not_found: 'No such task channel.',
  no_tasks: 'This board does not support tasks.',
};

const Failure = Schema.Struct({ reason: Schema.String.pipe(Schema.optional), message: Schema.String.pipe(Schema.optional) });
const decodeFailure = Schema.decodeUnknownOption(Failure.pipe(Schema.fromJsonString));

function failure(stderr: string): { reason?: string; message?: string } {
  const decoded = decodeFailure(stderr);
  if (Option.isNone(decoded)) return {};
  const { reason, message } = decoded.value;
  return { ...(reason === undefined ? {} : { reason }), ...(message === undefined ? {} : { message }) };
}

const invalid = (cause: unknown) => InvalidInput.make({ message: cause instanceof Error ? cause.message : String(cause) });

const outputLimit = 16_000;

/**
 * One board call as an Effect program: validate, run the client, then render.
 * Failures stay tagged until the edge, where each maps back to the exact message
 * the tool has always returned.
 */
const runBoardEffect = (request: BoardInput, sessionId: string, signal?: AbortSignal, parentEnv: NodeJS.ProcessEnv = process.env, readPage?: (output: string) => string): Effect.Effect<string, BoardError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    const input = plainThread(request);
    const invocation = yield* Effect.try({ try: () => command(input), catch: invalid });
    const { url, source } = yield* Effect.tryPromise({ try: () => destination(parentEnv), catch: invalid });
    const cli = yield* Effect.try({ try: () => cliPath(), catch: invalid });
    const profile = yield* Effect.tryPromise({ try: () => sessionProfile(sessionId), catch: invalid });
    const env = yield* Effect.try({ try: () => vbEnv(parentEnv), catch: invalid });
    const task = Str.startsWith('task_')(input.action);
    const retry = task && input.action !== 'task_list' ? ' Check task state before retrying.'
      : input.action === 'post' ? ' Read the thread before retrying.'
      : input.action === 'presence' ? ' Read the channel before retrying.' : '';
    const timeout = 15_000 + (input.waitSeconds ?? (input.action === 'wait' ? 120 : 0)) * 1000;
    const vb = (args: string[], stdin: string | undefined, ms: number): Effect.Effect<VbResult, BoardUnavailable, ChildProcessSpawner.ChildProcessSpawner> =>
      execVb({ args, stdin, timeout: ms, url, profile, env, cli, signal }).pipe(
        Effect.mapError(cause => BoardUnavailable.make({
          action: input.action, url, retry,
          ...(cause.cause instanceof Error ? { detail: cause.cause.message } : {}),
        })),
      );
    const plan = input.plan === undefined ? undefined : [...input.plan];
    const stdin = input.action === 'task_plan' ? planBody(plan) : input.action === 'presence' ? presenceBody(input) : input.text;
    const { error, stdout, stderr } = yield* vb(invocation, stdin, timeout);
    if (signal?.aborted === true) return yield* BoardCancelled.make({ retry });
    if (error !== null) {
      const { reason: code, message } = typeof error.code === 'number' ? failure(stderr) : {};
      if (input.action === 'wait' && code === 'timeout') return '{"outcome":"nothing_new"}';
      // A wait that ran out is the same answer as an empty queue: no claim was made.
      if (input.action === 'task_claim' && input.channel !== undefined && (code === 'nothing_ready' || code === 'timeout' && input.waitSeconds !== undefined)) {
        // Say what the queue holds instead, so the caller can tell "someone else has it" from "nothing will ever come".
        const open = yield* vb(['--json', 'tasks', input.channel, '--state', 'open', '--limit', '10', ...(input.label === undefined ? [] : ['--label', label(input.label)])], undefined, 10_000);
        const page = openTasks(open.stdout);
        if (page === undefined) return '{"outcome":"nothing_ready"}';
        return lines({ outcome: 'nothing_ready', open: Arr.map(page, ({ message }) => brief({ message: wire(message), textLimit: 80 })) });
      }
      const reason = error.code === 'ENOENT' ? 'Node not found on PATH.' : error.killed === true ? 'Call timed out.' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Result too large.' :
        code !== undefined && Rec.has(taskErrors, code as keyof typeof taskErrors) ? `${code}: ${taskErrors[code as keyof typeof taskErrors]}` :
        task ? undefined : Str.slice(0, 300)(message ?? Str.split('\n')(Str.trim(stderr))[0]);
      return yield* BoardUnavailable.make({ action: input.action, url, retry, ...(reason === undefined ? {} : { detail: reason }) });
    }
    const output = Str.trim(stdout);
    if (task || input.action === 'wait' || input.action === 'read') {
      return yield* Effect.try({ try: () => readPage !== undefined ? readPage(output) : render({ input, output }), catch: () => BoardUnreadable.make({ action: input.action, url, retry }) });
    }
    // Say where a post landed: a reply meant for a thread but sent to its channel opens a topic nobody reads.
    if (input.action === 'post' && /^\d+$/.test(output)) {
      return /^\d+$/.test(input.channel ?? '') ? `#${output} posted as a reply in thread #${input.channel}.`
        : `#${output} posted as a new thread in ${input.channel}. To reply in an existing thread, post to its ID instead.`;
    }
    if (input.action === 'presence' && /^\d+$/.test(output)) {
      return `#${output} published presence (${input.status}${input.model === undefined ? '' : `, ${input.model}`}) in ${input.channel}.`;
    }
    const text = (input.action === 'status' ? `${url} (${source})\n` : '') + output;
    return text.length <= outputLimit ? (text === '' ? '(empty)' : text) : `${Str.slice(0, outputLimit)(text)}\n[output truncated]`;
  });

export function runBoard(request: BoardInput, sessionId: string, signal?: AbortSignal, parentEnv?: NodeJS.ProcessEnv): Promise<string>;
export function runBoard(sessionId: string, signal?: AbortSignal, parentEnv?: NodeJS.ProcessEnv): (request: BoardInput) => Promise<string>;
export function runBoard(requestOrSession: BoardInput | string, ...rest: unknown[]): Promise<string> | ((request: BoardInput) => Promise<string>) {
  const [sessionId, signal, parentEnv] = rest as [string | undefined, AbortSignal | undefined, NodeJS.ProcessEnv | undefined];
  if (typeof requestOrSession === 'string') return request => runBoard(request, requestOrSession, signal, parentEnv);
  const request = requestOrSession;
  // Preserve the caller's own abort reason: a pre-cancelled call never reaches the board.
  try { signal?.throwIfAborted(); }
  catch (error) { return Promise.reject(error); }
  return runtime.runPromise(runBoardEffect(request, sessionId ?? '', signal, parentEnv ?? process.env)).catch((error: unknown) => {
    if (Schema.is(InvalidInput)(error)) throw new Error(error.message);
    if (Schema.is(BoardCancelled)(error)) throw new Error(`Board call cancelled.${error.retry}`);
    if (Schema.is(BoardUnreadable)(error)) throw new Error(`Board ${error.action} at ${error.url} returned an unreadable result.${error.retry}`);
    if (Schema.is(BoardUnavailable)(error)) throw new Error(`Board ${error.action} at ${error.url} failed. ${error.detail || 'Check the service and its access settings.'}${error.retry}`);
    throw error;
  });
}

/** Read structured data without exposing a new agent action or parsing display text. */
export function readPage({channel, session, renderPage, env}: {channel: string; session: string; renderPage: (output: string) => string; env: NodeJS.ProcessEnv}) {
  return runtime.runPromise(runBoardEffect({ action: 'read', channel }, session, undefined, env, renderPage));
}
