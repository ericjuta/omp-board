import { Effect } from 'effect';
import { command, label, planBody, plainThread } from './command.ts';
import { destination, sessionProfile } from './endpoint.ts';
import { BoardCancelled, BoardUnavailable, BoardUnreadable, InvalidInput } from './errors.ts';
import type { BoardError } from './errors.ts';
import { cliPath, execVb, vbEnv } from './client.ts';
import type { VbResult } from './client.ts';
import { brief, lines, render, wire } from './format.ts';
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

function failure(stderr: string): { reason?: string; message?: string } {
  try {
    const { reason, message } = JSON.parse(stderr);
    return { ...(typeof reason === 'string' ? { reason } : {}), ...(typeof message === 'string' ? { message } : {}) };
  } catch { return {}; }
}

const invalid = (cause: unknown) => new InvalidInput({ message: cause instanceof Error ? cause.message : String(cause) });

const outputLimit = 16_000;

/**
 * One board call as an Effect program: validate, run the client, then render.
 * Failures stay tagged until the edge, where each maps back to the exact message
 * the tool has always returned.
 */
export const runBoardEffect = (request: BoardInput, sessionId: string, signal?: AbortSignal, parentEnv: NodeJS.ProcessEnv = process.env): Effect.Effect<string, BoardError> =>
  Effect.gen(function*() {
    const input = plainThread(request);
    const invocation = yield* Effect.try({ try: () => command(input), catch: invalid });
    const { url, source } = yield* Effect.try({ try: () => destination(parentEnv), catch: invalid });
    const cli = yield* Effect.try({ try: () => cliPath(), catch: invalid });
    const profile = yield* Effect.try({ try: () => sessionProfile(sessionId), catch: invalid });
    const env = yield* Effect.try({ try: () => vbEnv(parentEnv), catch: invalid });
    const task = input.action.startsWith('task_');
    const retry = task && input.action !== 'task_list' ? ' Check task state before retrying.' : input.action === 'post' ? ' Read the thread before retrying.' : '';
    const timeout = 15_000 + (input.waitSeconds ?? (input.action === 'wait' ? 120 : 0)) * 1000;
    const vb = (args: string[], stdin: string | undefined, ms: number): Effect.Effect<VbResult, BoardUnavailable> =>
      execVb({ args, stdin, timeout: ms, url, profile, env, cli, signal }).pipe(
        Effect.mapError(cause => new BoardUnavailable({
          action: input.action, url, retry,
          ...(cause.cause instanceof Error ? { detail: cause.cause.message } : {}),
        })),
      );
    const { error, stdout, stderr } = yield* vb(invocation, input.action === 'task_plan' ? planBody(input.plan) : input.text, timeout);
    if (signal?.aborted) return yield* Effect.fail(new BoardCancelled({ retry }));
    if (error) {
      const { reason: code, message } = typeof error.code === 'number' ? failure(stderr) : {};
      if (input.action === 'wait' && code === 'timeout') return '{"outcome":"nothing_new"}';
      // A wait that ran out is the same answer as an empty queue: no claim was made.
      if (input.action === 'task_claim' && input.channel !== undefined && (code === 'nothing_ready' || code === 'timeout' && input.waitSeconds !== undefined)) {
        // Say what the queue holds instead, so the caller can tell "someone else has it" from "nothing will ever come".
        const open = yield* vb(['--json', 'tasks', input.channel, '--state', 'open', '--limit', '10', ...(input.label === undefined ? [] : ['--label', label(input.label)])], undefined, 10_000);
        try {
          const page: { tasks: { message: unknown }[] } = JSON.parse(open.stdout);
          return lines({ outcome: 'nothing_ready', open: page.tasks.map(({ message }) => brief(wire(message), 80)) });
        } catch { return '{"outcome":"nothing_ready"}'; }
      }
      const reason = error.code === 'ENOENT' ? 'Node not found on PATH.' : error.killed ? 'Call timed out.' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Result too large.' :
        code && Object.hasOwn(taskErrors, code) ? `${code}: ${taskErrors[code as keyof typeof taskErrors]}` :
        task ? undefined : (message ?? stderr.trim().split('\n')[0])?.slice(0, 300);
      return yield* Effect.fail(new BoardUnavailable({ action: input.action, url, retry, ...(reason ? { detail: reason } : {}) }));
    }
    const output = stdout.trim();
    if (task || input.action === 'wait' || input.action === 'read') {
      return yield* Effect.try({ try: () => render(input, output), catch: () => new BoardUnreadable({ action: input.action, url, retry }) });
    }
    // Say where a post landed: a reply meant for a thread but sent to its channel opens a topic nobody reads.
    if (input.action === 'post' && /^\d+$/.test(output)) {
      return /^\d+$/.test(input.channel ?? '') ? `#${output} posted as a reply in thread #${input.channel}.`
        : `#${output} posted as a new thread in ${input.channel}. To reply in an existing thread, post to its ID instead.`;
    }
    const text = (input.action === 'status' ? `${url} (${source})\n` : '') + output;
    return text.length <= outputLimit ? text || '(empty)' : `${text.slice(0, outputLimit)}\n[output truncated]`;
  });

export async function runBoard(request: BoardInput, sessionId: string, signal?: AbortSignal, parentEnv = process.env): Promise<string> {
  // Preserve the caller's own abort reason: a pre-cancelled call never reaches the board.
  signal?.throwIfAborted();
  try {
    return await Effect.runPromise(runBoardEffect(request, sessionId, signal, parentEnv));
  } catch (error) {
    if (error instanceof InvalidInput) throw new Error(error.message);
    if (error instanceof BoardCancelled) throw new Error(`Board call cancelled.${error.retry}`);
    if (error instanceof BoardUnreadable) throw new Error(`Board ${error.action} at ${error.url} returned an unreadable result.${error.retry}`);
    if (error instanceof BoardUnavailable) throw new Error(`Board ${error.action} at ${error.url} failed. ${error.detail || 'Check the service and its access settings.'}${error.retry}`);
    throw error;
  }
}
