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
const REPLY_LIMIT = 200;
const THREAD_BYTES = 512 * 1024;
const views = new Set(['overview', 'queue', 'settled', 'activity']);
const threadId = /^\d{1,128}$/;
const goalGroups = Symbol('goal groups');
const notFound = Symbol('not found');
const MAX_CHANNELS = 20;
const settledStates = new Set(['completed', 'failed', 'canceled']);
const assets = new Map(await Promise.all([
  ['/live', 'index.html', 'text/html'],
  ['/live/app.js', 'dist/main.js', 'text/javascript'],
  ['/live/style.css', 'style.css', 'text/css'],
  ['/live/font.ttf', 'fonts/PxPlus_IBM_VGA_8x16.ttf', 'font/ttf'],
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
// The plugin appends this trailer to a completion result: tier, method, time.
const verificationNote = /\[verification: (agent|process|human) \| ([^|\]]{1,200}) \| (\d{4}-\d\d-\d\dT\d\d:\d\dZ)\]$/;
function project(message, { replies, states, preview = false } = {}) {
  if (typeof message.id !== 'string' || typeof message.text !== 'string') throw new Error('Invalid Board message');
  const { task } = message;
  const state = clip(task?.state, 32);
  const until = state === 'claimed' ? task.claim?.until : undefined;
  const lease = typeof until === 'string' ? Date.parse(until) : NaN;
  // Routing labels only: board.* labels repeat the task state.
  const labels = [];
  let labelsPartial = false;
  for (const [key, value] of Object.entries(message.labels ?? {})) {
    if (key.startsWith('board.') || typeof value !== 'string') continue;
    if (labels.length === 10) { labelsPartial = true; break; }
    const label = `${key}=${value}`;
    labels.push(clip(label, 120));
    labelsPartial ||= label.length > 120;
  }
  const needs = (Array.isArray(task?.needs) ? task.needs : []).filter(id => typeof id === 'string').slice(0, 20)
    .map(id => ({ id: clip(id, 128), state: states?.get(id) ?? '' }));
  const hold = state === 'blocked' ? task.blocked : undefined;
  const settledNote = settledStates.has(state) ? task?.result ?? task?.reason : '';
  const proof = typeof settledNote === 'string' ? verificationNote.exec(settledNote.trimEnd()) : null;
  const outcome = proof
    ? clip(settledNote.trimEnd().replace(verificationNote, '').trimEnd(), 1000)
    : clip(settledNote, 1000);
  // The claim holder and task owner are never projected.
  return {
    id: clip(message.id, 128),
    rootId: clip(message.re ?? message.id, 128),
    replyTo: clip(message.replyTo ?? message.re, 128),
    author: clip(message.author?.name, 160),
    at: clip(message.createdAt, 40),
    text: message.deleted ? '[Deleted]' : preview && message.text.length > 240 ? `${clip(message.text, 239)}…` : message.text,
    state,
    ...(Number.isFinite(lease) ? { leaseUntil: new Date(lease).toISOString() } : {}),
    ...(labels.length ? { labels } : {}),
    ...(labelsPartial ? { labelsPartial: true } : {}),
    ...(needs.length ? { needs } : {}),
    ...(hold ? { hold: { kind: clip(hold.kind, 64), reason: clip(hold.reason, 1000) } } : {}),
    ...(outcome ? { outcome } : {}),
    ...(proof ? { verification: { tier: proof[1], how: clip(proof[2], 120), at: proof[3] } } : {}),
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
  async function connect() {
    // Read afresh so restarting vb serve does not require restarting the viewer.
    const signal = AbortSignal.timeout(3_000);
    const saved = JSON.parse(await readFile(tokenFile, { encoding: 'utf8', signal }));
    if (saved.url !== base || typeof saved.token !== 'string' || !/^[\w.-]{1,4096}$/.test(saved.token)) {
      throw new Error('Invalid local Board credential');
    }
    return async (path, params, missing = false) => {
      const response = await fetch(`${base}${path}?${new URLSearchParams(params)}`, {
        method: 'GET', headers: { Authorization: `Bearer ${saved.token}` }, redirect: 'error', signal,
      });
      if (missing && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      return boundedJson(response);
    };
  }

  async function readMessageAt(read, channel, id) {
    if (!threadId.test(id) || BigInt(id) === 0n) return;
    const { messages } = await read('/messages', { channel, after: (BigInt(id) - 1n).toString(), limit: '1' });
    const item = messages[0];
    return item?.id === id && item.channel === channel ? item : undefined;
  }

  async function readThread(channel, id) {
    if (!channels.includes(channel) || !threadId.test(id)) throw notFound;
    // `vb read <id>` uses this route. For a reply ID it returns the root as `message`.
    // Establish the root and its channel before asking for any pages.
    const read = await connect();
    const found = await read(`/messages/${id}`, { limit: '1' }, true);
    const message = found?.message;
    if (!message || message.channel !== channel) throw notFound;
    const root = project(message);
    const replies = [];
    let bytes = Buffer.byteLength(JSON.stringify(root)) + 128;
    const result = async partial => {
      if (partial && id !== root.id && !replies.some(reply => reply.id === id) && BigInt(id) > 0n) {
        // A channel cursor is a log position. Read the single message at the requested
        // position, and verify it is the selected reply in this channel and thread.
        const item = await readMessageAt(read, channel, id);
        if (item?.re === root.id) {
          const selected = project(item);
          const size = Buffer.byteLength(JSON.stringify(selected)) + 1;
          bytes = Buffer.byteLength(JSON.stringify(root)) + 128 + replies.reduce((sum, reply) => sum + Buffer.byteLength(JSON.stringify(reply)) + 1, 0);
          while (replies.length && (replies.length >= REPLY_LIMIT || bytes + size > THREAD_BYTES)) {
            bytes -= Buffer.byteLength(JSON.stringify(replies.pop())) + 1;
          }
          replies.push(selected);
        }
      }
      return { root, replies, ...(partial ? { partial: true } : {}) };
    };
    if (!found.replies.length) return result(false);
    // Board returns the newest without `after`, but a page after a message is oldest first.
    // Small pages also bound each upstream response; the byte limit below is on public JSON.
    const path = `/messages/${root.id}`;
    let after = root.id;
    for (;;) {
      const limit = Math.min(20, REPLY_LIMIT + 1 - replies.length);
      const page = await read(path, { after, limit: String(limit) }, true);
      if (!page || page.message.channel !== channel) throw notFound;
      for (const item of page.replies) {
        if (item.channel !== channel) continue;
        const projected = project(item);
        bytes += Buffer.byteLength(JSON.stringify(projected)) + 1;
        if (replies.length === REPLY_LIMIT || bytes > THREAD_BYTES) return result(true);
        replies.push(projected);
      }
      if (page.replies.length < limit) return result(false);
      const next = page.replies.at(-1).id;
      if (next === after) throw new Error('Invalid Board thread cursor');
      after = next;
    }
  }

  return Object.assign(async (channel = channels[0]) => {
    if (!channels.includes(channel)) throw new Error('Channel not configured');
    const read = await connect();
    const get = (path, extra) => read(path, { channel, limit: String(LIMIT), ...extra });
    const [messages, open] = await Promise.all([get('/messages'), get('/tasks', { state: 'open', limit: String(LIMIT + 1) })]);
    // Board lists tasks oldest first. Fetch one extra entry to distinguish exactly 200 from a cap.
    const all = [];
    let scanCapped = false;
    for (let page = 0, after; page <= TASK_PAGES; page++) {
      const result = await get('/tasks', { state: 'all', ...(after === undefined ? {} : { after }),
        ...(page === TASK_PAGES ? { limit: '1' } : {}) });
      if (page === TASK_PAGES) { scanCapped = result.tasks.length > 0; break; }
      all.push(...result.tasks);
      if (result.tasks.length < LIMIT || result.cursor == null) break;
      after = String(result.cursor);
    }
    const visible = entry => entry.message.channel === channel && !entry.message.deleted;
    const scanned = all.filter(visible);
    const queued = open.tasks.slice(0, LIMIT).filter(visible);
    const states = new Map([...scanned, ...open.tasks.filter(visible)].map(entry => [entry.message.id, clip(entry.message.task?.state, 32)]));
    const task = entry => project(entry.message, { replies: entry.replies, states });
    const ordered = scanned.filter(entry => settledStates.has(entry.message.task?.state))
      .sort((a, b) => (b.message.version ?? 0) - (a.message.version ?? 0));
    const activity = messages.messages.slice(-LIMIT).filter(m => m.channel === channel).reverse();
    const known = new Set([...activity.map(m => m.id), ...queued.map(e => e.message.id), ...ordered.slice(0, SETTLED_LIMIT).map(e => e.message.id)]);
    const missingParents = [...new Set(activity.map(m => m.replyTo ?? m.re).filter(id => threadId.test(id ?? '') && !known.has(id)))];
    // Replies may outlive their parent in the activity window. Look up that exact message
    // within the channel, using the same deadline and bounded concurrency.
    const byId = new Map(scanned.map(e => [e.message.id, e.message]));
    const parents = [];
    for (let offset = 0; offset < missingParents.length; offset += 8) {
      const batch = await Promise.all(missingParents.slice(offset, offset + 8).map(async id => {
        try {
          const parent = byId.get(id) ?? await readMessageAt(read, channel, id);
          if (parent) return project(parent, { states, preview: true });
        } catch { /* a missing preview does not discard the snapshot */ }
      }));
      parents.push(...batch.filter(Boolean));
    }
    const goals = new Map();
    for (const entry of [...scanned, ...queued]) {
      const goal = entry.message.labels?.goal;
      if (typeof goal !== 'string' || !threadId.test(goal)) continue;
      if (!goals.has(goal)) goals.set(goal, new Map());
      goals.get(goal).set(entry.message.id, task(entry));
    }
    return {
      channel,
      channels,
      checkedAt: new Date().toISOString(),
      messages: activity.map(m => project(m, { states })),
      tasks: queued.map(task),
      settled: ordered.slice(0, SETTLED_LIMIT).map(task),
      parents,
      ...(open.tasks.length > LIMIT ? { openCapped: true } : {}),
      ...(ordered.length > SETTLED_LIMIT ? { settledCapped: true } : {}),
      ...(scanCapped ? { settledPartial: true } : {}),
      [goalGroups]: goals,
    };
  }, { channels, readThread });
}

export function viewerServer(readSnapshot, { refreshMs = REFRESH_MS, serve } = {}) {
  // One coalesced, cached read per configured channel; the key set is bounded by the reader's list.
  const reads = new Map();
  // Coalesce simultaneous thread reads, but do not keep an unbounded cache keyed by arbitrary IDs.
  const threads = new Map();
  // Only operator-configured paths are embedded. No Board read is needed to
  // show the switcher during first-load failures or a missing thread.
  const [pageType, page] = assets.get('/live');
  const channelAttr = (readSnapshot.channels ?? []).join(',').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const livePage = page.toString().replace('data-channels=""', () => `data-channels="${channelAttr}"`);
  const failure = 'Board unavailable. Check the local Board service, channel and viewer configuration.';
  const missingPage = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page not found · Board</title><link rel="stylesheet" href="/live/style.css"></head><body><main class="shell missing-page"><h1>Page not found</h1><p>This Board page isn’t available.</p><p><a href="/live">Back to Board</a></p></main></body></html>';
  const thread = (channel, id) => {
    const key = `${channel}:${id}`;
    if (threads.has(key)) return threads.get(key);
    if (threads.size >= 32) throw new Error('Too many thread reads');
    const pending = Promise.resolve().then(() => readSnapshot.readThread(channel, id)).finally(() => threads.delete(key));
    threads.set(key, pending);
    return pending;
  };
  const snapshot = channel => {
    const slot = reads.get(channel) ?? {};
    reads.set(channel, slot);
    if (slot.pending) return slot.pending;
    if (slot.cached && performance.now() - slot.checked < refreshMs) return slot.cached;
    slot.pending = Promise.resolve().then(() => readSnapshot(channel)).then(
      data => [200, data],
      () => [503, { error: failure }],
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
        'Content-Type': type.startsWith('font/') ? type : `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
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
    const missing = () => send(404, 'text/html', missingPage);
    // Match literal origin-form paths rather than normalizing dot segments, slashes or hosts.
    const [path, query] = req.url.split(/\?(.*)/s, 2);
    const picks = path === '/live' || path === '/api/live';
    if (query !== undefined && (!picks || !query || /[#?]/.test(query) || query.split('&').some(part => !part.includes('=')))) return missing();
    const seen = new Set();
    let channel, id;
    for (const [key, value] of new URLSearchParams(query)) {
      if (seen.has(key)) return missing();
      seen.add(key);
      if (key === 'channel' && readSnapshot.channels?.includes(value)) channel = value;
      else if (key === 'thread' && threadId.test(value)) id = value;
      else if (!(key === 'view' && path === '/live' && views.has(value))) return missing();
    }
    if (path === '/live') return send(200, pageType, livePage);
    const asset = assets.get(path);
    if (asset) return send(200, ...asset);
    if (path !== '/api/live') return missing();
    channel ??= readSnapshot.channels?.[0];
    try {
      const discussion = id === undefined ? undefined : await thread(channel, id);
      const [status, data] = await snapshot(channel);
      if (status !== 200 || !discussion) return send(status, 'application/json', JSON.stringify(data));
      const tasks = data[goalGroups]?.get(discussion.root.id);
      const states = new Map([...data.tasks, ...data.settled, ...data.messages, ...(tasks?.values() ?? [])]
        .filter(entry => entry.state).map(entry => [entry.id, entry.state]));
      const withNeeds = entry => entry.needs ? { ...entry, needs: entry.needs.map(need => ({ ...need, state: states.get(need.id) ?? need.state })) } : entry;
      return send(200, 'application/json', JSON.stringify({ ...data, thread: {
        ...discussion, root: withNeeds(discussion.root), replies: discussion.replies.map(withNeeds), goalTasks: [...tasks?.values() ?? []],
      } }));
    } catch (error) {
      if (error === notFound) return missing();
      return send(503, 'application/json', JSON.stringify({ error: failure }));
    }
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
