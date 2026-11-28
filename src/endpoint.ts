import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { localURL } from './types.ts';

// The tool never accepts a destination or token from the model. Only local vb serve
// and explicit Tailscale Serve addresses are supported, never a Vercel team board.
export function configBase(env: NodeJS.ProcessEnv): string {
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

export function destination(env: NodeJS.ProcessEnv) {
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
