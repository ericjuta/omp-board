import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';

export const actions = ['status', 'channels', 'create', 'read', 'post'] as const;
export type BoardInput = { action: typeof actions[number]; channel?: string; text?: string };
export const localURL = 'http://127.0.0.1:4100/api/board';

// The tool never accepts a destination or token from the model. Only local vb serve
// and explicit Tailscale Serve addresses are supported, never a Vercel team board.
function configPath(env: NodeJS.ProcessEnv): string {
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), '.config');
  if (!isAbsolute(base)) throw new Error('Expected absolute home directory.');
  return join(base, 'omp-board', 'url');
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

export function command({ action, channel, text }: BoardInput): string[] {
  if (text !== undefined && action !== 'post') throw new Error('Only post takes text.');
  if (action === 'status' || action === 'channels') {
    if (channel !== undefined) throw new Error(`${action} takes no channel.`);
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
      if (!text?.trim() || text.length > 8000) throw new Error('post needs 1–8000 characters of nonblank text.');
      return ['post', channel, '--no-sync', '--file', '-'];
    default: throw new Error('Unknown board action.');
  }
}

export async function runBoard(input: BoardInput, sessionId: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const { url, source } = destination(process.env);
  const args = ['--url', url, '--as', sessionProfile(sessionId), ...command(input)];
  const cli = join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
  // OMP itself may be a compiled Bun executable, not Node. Use Node on PATH.
  // Keep provider credentials, unrelated BOARD_ settings and project cwd out of vb.
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1' };
  for (const key of ['PATH', 'HOME', 'XDG_CONFIG_HOME', 'USER', 'TMPDIR', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = execFile('node', [cli, ...args], { env, cwd: dirname(cli), signal, timeout: 15_000, maxBuffer: 512 * 1024 }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(new Error('Board call cancelled.'));
      if (error) {
        const reason = error.code === 'ENOENT' ? 'Node not found on PATH.' : error.killed ? 'Call timed out.' : error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Result too large.' : stderr.trim().split('\n')[0]?.slice(0, 300);
        return reject(new Error(`Board ${input.action} at ${url} failed. ${reason || 'Check the service and its access settings.'}${input.action === 'post' ? ' Read the thread before retrying.' : ''}`));
      }
      const output = (input.action === 'status' ? `${url} (${source})\n` : '') + stdout.trim();
      resolve(output.length > 16000 ? output.slice(0, 16000) + '\n[output truncated]' : output || '(empty)');
    });
    // Even a CLI which exits before consuming stdin must not raise an uncaught EPIPE.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input.text);
  });
}
