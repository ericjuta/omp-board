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
const TASK_PAGES = 4;
const SETTLED_LIMIT = 10;
const MAX_CHANNELS = 20;
const settledStates = new Set(['completed', 'failed', 'canceled']);
const assets = new Map(await Promise.all([
  ['/live', 'index.html', 'text/html'],
  ['/live/app.js', 'dist/main.js', 'text/javascript'],
  ['/live/style.css', 'style.css', 'text/css'],
].map(async ([route, file, type]) => [route, [type, await readFile(new URL(file, import.meta.url)).catch(error => {
  // The client is bundled from viewer/ui; a checkout that was never built has no dist/.
  throw new Error(`Viewer asset ${file} is missing (${error.code}). Run: npm run build:viewer`);
})]])));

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
function project(message, { replies, states } = {}) {
  if (typeof message.id !== 'string' || typeof message.text !== 'string') throw new Error('Invalid Board message');
  const { task } = message;
  const state = clip(task?.state, 32);
  const until = state === 'claimed' ? task.claim?.until : undefined;
  const lease = typeof until === 'string' ? Date.parse(until) : NaN;
  // Routing labels only: board.* labels repeat the task state.
  const labels = Object.entries(message.labels ?? {})
    .filter(([key, value]) => !key.startsWith('board.') && typeof value === 'string')
    .slice(0, 10).map(([key, value]) => clip(`${key}=${value}`, 120));
  const needs = (Array.isArray(task?.needs) ? task.needs : []).filter(id => typeof id === 'string').slice(0, 20)
    .map(id => ({ id: clip(id, 128), state: states?.get(id) ?? '' }));
  const hold = state === 'blocked' ? task.blocked : undefined;
  const outcome = settledStates.has(state) ? clip(task.result ?? task.reason, 1000) : '';
  // The claim holder and task owner are never projected.
  return {
    id: clip(message.id, 128),
    replyTo: clip(message.replyTo ?? message.re, 128),
    author: clip(message.author?.name || message.author?.handle, 160),
    at: clip(message.createdAt, 40),
    text: message.deleted ? '[Deleted]' : message.text.length > 4000 ? `${clip(message.text, 3999)}…` : message.text,
    state,
    ...(Number.isFinite(lease) ? { leaseUntil: new Date(lease).toISOString() } : {}),
    ...(labels.length ? { labels } : {}),
    ...(needs.length ? { needs } : {}),
    ...(hold ? { hold: { kind: clip(hold.kind, 32), reason: clip(hold.reason, 1000) } } : {}),
    ...(outcome ? { outcome } : {}),
    ...(Number.isInteger(replies) && replies > 0 ? { replies } : {}),
  };
}

export function boardReader({ channel: configured, boardPort = 4100, configHome } = {}) {
  // The operator's list is the whole audience boundary: nothing outside it is readable or named.
  const channels = typeof configured === 'string' ? [...new Set(configured.split(',').map(path => path.trim()))] : [];
  if (!channels.length || channels.length > MAX_CHANNELS ||
      channels.some(path => !/^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*$/i.test(path) || path.length > 500)) {
    throw new Error(`Set VIEWER_CHANNEL to exact Board channel paths, comma-separated (at most ${MAX_CHANNELS}); the first is the default`);
  }
  const base = `http://${HOST}:${portNumber(boardPort)}/api/board`;
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 32);
  const home = configHome || process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!isAbsolute(home)) throw new Error('XDG_CONFIG_HOME must be absolute');
  const tokenFile = join(home, 'board', 'local', `${hash}.json`);
  return Object.assign(async (channel = channels[0]) => {
    if (!channels.includes(channel)) throw new Error('Channel not configured');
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
    const open = await read('/tasks', { state: 'open' });
    // The Board lists tasks oldest first only, so settled work is found by a bounded forward scan.
    const all = [];
    let scanCapped = false;
    for (let page = 0, after; ; page++) {
      if (page === TASK_PAGES) { scanCapped = true; break; }
      const result = await read('/tasks', { state: 'all', ...(after === undefined ? {} : { after }) });
      all.push(...result.tasks);
      if (result.tasks.length < LIMIT || result.cursor == null) break;
      after = String(result.cursor);
    }
    const visible = entry => entry.message.channel === channel && !entry.message.deleted;
    const states = new Map([...all, ...open.tasks].map(entry => [entry.message.id, clip(entry.message.task?.state, 32)]));
    const task = entry => project(entry.message, { replies: entry.replies, states });
    return {
      channel,
      channels,
      checkedAt: new Date().toISOString(),
      messages: messages.messages.slice(-LIMIT).filter(m => m.channel === channel).reverse().map(m => project(m)),
      tasks: open.tasks.slice(0, LIMIT).filter(visible).map(task),
      settled: all.filter(entry => visible(entry) && settledStates.has(entry.message.task?.state))
        .sort((a, b) => (b.message.version ?? 0) - (a.message.version ?? 0)).slice(0, SETTLED_LIMIT).map(task),
      ...(scanCapped ? { settledPartial: true } : {}),
    };
  }, { channels });
}

export function viewerServer(readSnapshot, { refreshMs = REFRESH_MS, serve } = {}) {
  // One coalesced, cached read per configured channel; the key set is bounded by the reader's list.
  const reads = new Map();
  const snapshot = channel => {
    const slot = reads.get(channel) ?? {};
    reads.set(channel, slot);
    if (slot.pending) return slot.pending;
    if (slot.cached && performance.now() - slot.checked < refreshMs) return slot.cached;
    slot.pending = Promise.resolve().then(() => readSnapshot(channel)).then(
      data => [200, JSON.stringify(data)],
      () => [503, JSON.stringify({ error: 'Board unavailable. Check the local Board service, channel and viewer configuration.' })],
    ).then(result => {
      slot.cached = result;
      slot.checked = performance.now();
      return result;
    }).finally(() => { slot.pending = undefined; });
    return slot.pending;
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
    // `/live` and `/api/live` take one optional `channel` from the reader's configured list; nothing else has a query.
    const url = URL.parse(req.url, 'http://viewer');
    const channel = url?.searchParams.get('channel') ?? undefined;
    const picks = url?.pathname === '/live' || url?.pathname === '/api/live';
    if (!url || (url.search && !(picks && url.searchParams.size === 1 && readSnapshot.channels?.includes(channel)))) {
      return send(404, 'text/plain', 'Not found');
    }
    const asset = assets.get(url.pathname);
    if (asset) return send(200, ...asset);
    if (url.pathname === '/api/live') {
      const [status, body] = await snapshot(channel);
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
