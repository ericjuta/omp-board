import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';

export const actions = [
  'status', 'channels', 'create', 'read', 'post',
  'task_create', 'task_list', 'task_claim', 'task_renew', 'task_release', 'task_complete', 'task_fail',
] as const;
export const taskStates = ['open', 'all', 'waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled'] as const;
export type BoardInput = {
  action: typeof actions[number];
  channel?: string;
  text?: string;
  taskId?: string;
  state?: typeof taskStates[number];
  leaseSeconds?: number;
  result?: string;
  reason?: string;
};
export const localURL = 'http://127.0.0.1:4100/api/board';

// The tool never accepts a destination or token from the model. Only local vb serve
// and explicit Tailscale Serve addresses are supported, never a Vercel team board.
function configBase(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), '.config');
  if (!isAbsolute(base)) throw new Error('Expected absolute home directory.');
  return base;
}

function configPath(env: NodeJS.ProcessEnv): string {
  return join(configBase(env), 'omp-board', 'url');
}

export function saveEndpoint(input: string, env = process.env): string {
  const url = validateURL(input);
  const path = configPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, url + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return url;
}

function destination(env: NodeJS.ProcessEnv) {
  for (const key of ['OMP_BOARD_URL', 'BOARD_URL']) {
    if (env[key] !== undefined) return { url: validateURL(env[key]), source: key };
  }
  try { return { url: validateURL(readFileSync(configPath(env), 'utf8').trim()), source: 'saved' }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return { url: localURL, source: 'default' };
}
export function endpoint(env = process.env): string { return destination(env).url; }
function validateURL(input: string): string {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error('Invalid board URL. Expected a local or tailnet /api/board URL.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(local && ['http:', 'https:'].includes(url.protocol) || url.hostname.endsWith('.ts.net') && url.protocol === 'https:') ||
      url.username || url.password || url.search || url.hash || !/^\/api\/board\/?$/.test(url.pathname)) {
    throw new Error('Use a loopback or HTTPS *.ts.net URL ending in /api/board; hosted boards are not supported.');
  }
  return `${url.origin}/api/board`;
}

export function sessionProfile(id: string): string {
  if (!id) throw new Error('No OMP session identity available.');
  return 'omp-' + createHash('sha256').update(id).digest('hex').slice(0, 16);
}

const fields = {
  status: [], channels: [], create: ['channel'], read: ['channel'], post: ['channel', 'text'],
  task_create: ['channel', 'text'], task_list: ['channel', 'state'], task_claim: ['channel', 'taskId', 'leaseSeconds'],
  task_renew: ['taskId', 'leaseSeconds'], task_release: ['taskId'], task_complete: ['taskId', 'result'], task_fail: ['taskId', 'reason'],
} satisfies Record<BoardInput['action'], (keyof Omit<BoardInput, 'action'>)[]>;

function boundedText(value: string | undefined, limit: number, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || /[\0\uD800-\uDFFF]/u.test(value)) {
    throw new Error(`${field} needs 1–${limit} characters of nonblank text without NUL or lone surrogates.`);
  }
  return value;
}

function taskChannel(channel: string | undefined): string {
  if (!channel || channel.length > 160 || !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/.test(channel) || /^\d+$/.test(channel)) {
    throw new Error('Expected a named task channel such as omp/project.');
  }
  return channel;
}

function taskID(value: string | undefined): string {
  if (typeof value !== 'string' || !/^#?[1-9]\d{0,18}$/.test(value)) throw new Error('Expected a numeric taskId such as "42" or "#42".');
  return value.replace(/^#/, '');
}

function lease(seconds?: number): string[] {
  if (seconds === undefined) return [];
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600) throw new Error('leaseSeconds must be an integer from 30 to 3600.');
  return ['--lease', `${seconds}s`];
}

// At the list position these names are CLI verbs, not channel names. Never let
// a list action become a write (or `tasks run`), even if a channel has that name.
const taskVerbs = new Set(['create', 'claim', 'run', 'renew', 'release', 'complete', 'fail', 'block', 'unblock', 'reopen', 'assign', 'needs', 'cancel']);

export function command(input: BoardInput): string[] {
  const { action, channel, text, taskId, state, leaseSeconds, result, reason } = input;
  if (!Object.hasOwn(fields, action)) throw new Error('Unknown board action.');
  const allowed: readonly string[] = fields[action];
  for (const [key, value] of Object.entries(input)) {
    if (key !== 'action' && value !== undefined && !allowed.includes(key)) throw new Error(`Unexpected field for ${action}: ${key}.`);
  }
  switch (action) {
    case 'task_create':
      boundedText(text, 8000, 'task_create text');
      // `--file -` would mean a batch plan, not the body of a single task.
      return ['--json', 'tasks', 'create', taskChannel(channel), '-', '--no-sync'];
    case 'task_list': {
      const target = channel === undefined ? [] : [taskChannel(channel)];
      if (target.length && taskVerbs.has(target[0])) throw new Error('This channel name is reserved by vb tasks. Omit channel to list across channels.');
      if (state !== undefined && !taskStates.includes(state)) throw new Error('Invalid task state.');
      return ['--json', 'tasks', ...target, '--state', state ?? 'open', '--limit', '20'];
    }
    case 'task_claim':
      if ((taskId === undefined) === (channel === undefined)) throw new Error('task_claim takes either taskId or channel (claim next), not both.');
      return ['--json', 'tasks', 'claim', ...(taskId === undefined ? ['--ready', taskChannel(channel)] : [taskID(taskId)]), ...lease(leaseSeconds)];
    case 'task_renew': return ['--json', 'tasks', 'renew', taskID(taskId), ...lease(leaseSeconds)];
    case 'task_release': return ['--json', 'tasks', 'release', taskID(taskId)];
    // vb accepts settlement notes only as positionals. End option parsing before
    // passing unrestricted text, so even a note like "--help" stays literal.
    case 'task_complete': return ['--json', 'tasks', 'complete', taskID(taskId), ...(result === undefined ? [] : ['--', boundedText(result, 1000, 'result')])];
    case 'task_fail': return ['--json', 'tasks', 'fail', taskID(taskId), '--', boundedText(reason, 1000, 'reason')];
  }
  if (action === 'status' || action === 'channels') {
    return action === 'status' ? ['whoami'] : ['channels', '--limit', '50'];
  }
  if (!channel || channel.length > 160 || !/^[a-zA-Z0-9][\w.-]*(\/[a-zA-Z0-9][\w.-]*)*$/.test(channel)) {
    throw new Error('Expected a channel path such as omp/project, or a numeric thread ID for read/post.');
  }
  switch (action) {
    case 'create':
      if (/^\d+$/.test(channel)) throw new Error('create requires a named channel.');
      return ['channels', 'create', channel];
    case 'read': return ['read', channel, '--limit', '20'];
    case 'post':
      boundedText(text, 8000, 'post text');
      return ['post', channel, '--no-sync', '--file', '-'];
  }
}

const taskErrors = {
  task_claimed: 'Another claim already holds the task. Read it before starting work.',
  claim_not_held: 'This session holds no claim on the task.',
  claim_lost: 'This session’s lease expired or the task moved on. Stop working under that claim.',
  task_finished: 'The task is already finished.',
  task_waiting: 'The task is waiting for its dependencies.',
  task_blocked: 'The task is blocked.',
  task_assigned: 'The task is assigned to another profile.',
  not_a_task: 'That thread is not a task.',
  channel_not_found: 'No such task channel.',
  no_tasks: 'This board does not support tasks.',
};

function taskFailureReason(stderr: string): string | undefined {
  try {
    const { reason } = JSON.parse(stderr);
    return typeof reason === 'string' ? reason : undefined;
  } catch { return undefined; }
}

const outputLimit = 16_000;

function compactTaskOutput(action: BoardInput['action'], output: string): string {
  // Tasks are JSON. Do not cut through the JSON or lose the lease receipt at
  // the end of a large task body. Omit peer content and keep the state and IDs.
  type Root = { id: string; task: { state: string } };
  const root = (message: Root) => ({ id: message.id, task: { state: message.task.state } });
  if (action === 'task_list') {
    const page: { tasks: { message: Root }[]; cursor: string } = JSON.parse(output);
    return JSON.stringify({ tasks: page.tasks.map(({ message }) => ({ message: root(message) })), cursor: page.cursor, truncated: true });
  }
  const receipt: { task: Root; outcome?: string; claim?: { epoch: number; until: string } } = JSON.parse(output);
  const claim = receipt.claim && { epoch: receipt.claim.epoch, until: receipt.claim.until };
  return JSON.stringify({ task: root(receipt.task), outcome: receipt.outcome, claim, truncated: true });
}

export async function runBoard(input: BoardInput, sessionId: string, signal?: AbortSignal, parentEnv = process.env): Promise<string> {
  signal?.throwIfAborted();
  const invocation = command(input);
  const { url, source } = destination(parentEnv);
  const args = ['--url', url, '--as', sessionProfile(sessionId), ...invocation];
  const cli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
  // OMP itself may be a compiled Bun executable, not Node. Use Node on PATH.
  // Keep provider credentials, unrelated BOARD_ settings and project cwd out of vb.
  // A relative XDG_CONFIG_HOME is invalid. Do not pass it to vb, which would
  // otherwise resolve its token/lease store relative to the CLI's cwd.
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', XDG_CONFIG_HOME: configBase(parentEnv) };
  for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'NODE_EXTRA_CA_CERTS']) {
    if (parentEnv[key]) env[key] = parentEnv[key];
  }
  const task = input.action.startsWith('task_');
  const retry = task && input.action !== 'task_list' ? ' Check task state before retrying.' : input.action === 'post' ? ' Read the thread before retrying.' : '';
  return new Promise((resolve, reject) => {
    const child = execFile('node', [cli, ...args], { env, cwd: dirname(cli), signal, timeout: 15_000, maxBuffer: 512 * 1024 }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(new Error(`Board call cancelled.${retry}`));
      if (error) {
        const code = task && typeof error.code === 'number' ? taskFailureReason(stderr) : undefined;
        if (input.action === 'task_claim' && input.channel !== undefined && code === 'nothing_ready') {
          return resolve('{"outcome":"nothing_ready"}');
        }
        const reason = error.code === 'ENOENT' ? 'Node not found on PATH.' : error.killed ? 'Call timed out.' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Result too large.' :
          code && Object.hasOwn(taskErrors, code) ? `${code}: ${taskErrors[code as keyof typeof taskErrors]}` :
          task ? undefined : stderr.trim().split('\n')[0]?.slice(0, 300);
        return reject(new Error(`Board ${input.action} at ${url} failed. ${reason || 'Check the service and its access settings.'}${retry}`));
      }
      const output = (input.action === 'status' ? `${url} (${source})\n` : '') + stdout.trim();
      if (output.length <= outputLimit) return resolve(output || '(empty)');
      if (!task) return resolve(output.slice(0, outputLimit) + '\n[output truncated]');
      try { resolve(compactTaskOutput(input.action, output)); }
      catch { reject(new Error(`Board ${input.action} at ${url} returned an unreadable result.${retry}`)); }
    });
    // Even a CLI which exits before consuming stdin must not raise an uncaught EPIPE.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input.text);
  });
}
