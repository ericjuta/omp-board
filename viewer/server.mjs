import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOST = '127.0.0.1';
const LIMIT = 50;
const MAX_BYTES = 4 * 1024 * 1024;
const REFRESH_MS = 5_000;
const assets = new Map(await Promise.all([
  ['/live', 'index.html', 'text/html'],
  ['/live/app.js', 'app.js', 'text/javascript'],
  ['/live/style.css', 'style.css', 'text/css'],
].map(async ([route, file, type]) => [route, [type, await readFile(new URL(file, import.meta.url))]])));

function portNumber(raw) {
  if (!/^[1-9]\d{0,4}$/.test(raw) || Number(raw) > 65535) throw new Error('Invalid viewer or Board port');
  return Number(raw);
}

async function boundedJson(response) {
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

const clip = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
function project(message) {
  if (typeof message.id !== 'string' || typeof message.text !== 'string') throw new Error('Invalid Board message');
  const state = clip(message.task?.state, 32);
  const until = state === 'claimed' ? message.task.claim?.until : undefined;
  const lease = typeof until === 'string' ? Date.parse(until) : NaN;
  return {
    id: clip(message.id, 128),
    replyTo: clip(message.replyTo ?? message.re, 128),
    author: clip(message.author?.name || message.author?.handle, 160),
    at: clip(message.createdAt, 40),
    text: message.deleted ? '[Deleted]' : message.text.length > 4000 ? `${clip(message.text, 3999)}…` : message.text,
    state,
    ...(Number.isFinite(lease) ? { leaseUntil: new Date(lease).toISOString() } : {}),
  };
}

export function boardReader({ channel, boardPort = 4100, configHome } = {}) {
  if (typeof channel !== 'string' || !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i.test(channel) || channel.length > 500) {
    throw new Error('Set VIEWER_CHANNEL to one exact Board channel path');
  }
  const base = `http://${HOST}:${portNumber(boardPort)}/api/board`;
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 32);
  const home = configHome || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!isAbsolute(home)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const tokenFile = join(home, 'board', 'local', `${hash}.json`);
  return async () => {
    // Read afresh so restarting vb serve does not require restarting the viewer.
    const signal = AbortSignal.timeout(3_000);
    const saved = JSON.parse(await readFile(tokenFile, { encoding: 'utf8', signal }));
    if (saved.url !== base || typeof saved.token !== 'string' || !/^[\w.-]{1,4096}$/.test(saved.token)) {
      throw new Error('Invalid local Board credential');
    }
    const read = async (path, extra) => {
      const query = new URLSearchParams({ channel, limit: String(LIMIT), ...extra });
      return boundedJson(await fetch(`${base}${path}?${query}`, {
        method: 'GET', headers: { Authorization: `Bearer ${saved.token}` }, redirect: 'error', signal,
      }));
    };
    const messages = await read('/messages');
    const tasks = await read('/tasks', { state: 'open' });
    return {
      channel,
      checkedAt: new Date().toISOString(),
      messages: messages.messages.slice(-LIMIT).filter(m => m.channel === channel).reverse().map(project),
      tasks: tasks.tasks.slice(0, LIMIT).map(t => t.message).filter(m => m.channel === channel && !m.deleted).map(project),
    };
  };
}

export function viewerServer(readSnapshot, { refreshMs = REFRESH_MS, serve } = {}) {
  let pending;
  let cached;
  let checked;
  const snapshot = async () => {
    if (pending) return pending;
    if (cached && performance.now() - checked < refreshMs) return cached;
    pending = Promise.resolve().then(readSnapshot).then(
      data => [200, JSON.stringify(data)],
      () => [503, JSON.stringify({ error: 'Board unavailable. Check the local Board service, channel and viewer configuration.' })],
    ).then(result => {
      cached = result;
      checked = performance.now();
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    const send = (status, type, body, extra) => {
      res.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        ...extra,
      });
      res.end(body);
    };
    const address = server.address();
    const authority = serve ? serve.authority : `${HOST}:${address.port}`;
    if (serve && (typeof address !== 'string' || !serve.login || req.headers['tailscale-user-login'] !== serve.login)) {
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
    if (req.url === '/') return send(302, 'text/plain', 'See /live', { Location: '/live' });
    const asset = assets.get(req.url);
    if (asset) return send(200, ...asset);
    if (req.url === '/api/live') {
      const [status, body] = await snapshot();
      return send(status, 'application/json', body);
    }
    return send(404, 'text/plain', 'Not found');
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const port = portNumber(process.env.VIEWER_PORT ?? 4101);
    const read = boardReader({ channel: process.env.VIEWER_CHANNEL, boardPort: process.env.VIEWER_BOARD_PORT ?? 4100 });
    const server = viewerServer(read);
    server.on('error', error => {
      console.error(`Viewer could not listen (${error.code ?? 'unknown error'})`);
      process.exitCode = 1;
    });
    server.listen(port, HOST, () => console.log(`Board viewer: http://${HOST}:${port}/live`));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
