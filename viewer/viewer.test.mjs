import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { boardReader, viewerServer } from './server.mjs';

const host = '127.0.0.1';
const exec = promisify(execFile);
async function start(t, reader, options) {
  const server = viewerServer(reader, options).listen(0, host);
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  return `http://${host}:${server.address().port}`;
}

test('only local, same-origin GET routes; concurrent tabs share success and failure reads', async t => {
  let reads = 0;
  const base = await start(t, async () => {
    await delay(40);
    if (++reads === 1) throw new Error('private upstream detail');
    return { messages: [], tasks: [] };
  }, { refreshMs: 100 });
  for (const [path, init, expected] of [
    ['/live', {}, 200], ['/live/app.js', {}, 200], ['/live/style.css', {}, 200],
    ['/', { redirect: 'manual' }, 302], ['/api/live', { method: 'POST' }, 405],
    ['/api/live?channel=other', {}, 404], ['/api/tasks', {}, 404], ['/api/runs', {}, 404],
    ['/api/live', { headers: { Origin: 'https://elsewhere.example' } }, 403],
    ['/api/live', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
  ]) {
    const response = await fetch(base + path, init);
    assert.equal(response.status, expected, `${path} ${JSON.stringify(init)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    await response.arrayBuffer();
  }
  const badHost = await new Promise((resolve, reject) => {
    httpGet(base + '/api/live', { headers: { Host: 'elsewhere.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(badHost, 403);
  assert.equal(reads, 0);
  const results = await Promise.all(Array.from({ length: 8 }, () => fetch(base + '/api/live')));
  for (const response of results) {
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /private upstream detail/);
  }
  assert.equal(reads, 1);
  assert.equal((await fetch(base + '/api/live')).status, 503);
  await delay(120);
  assert.equal((await fetch(base + '/api/live')).status, 200);
  assert.equal((await fetch(base + '/api/live')).status, 200);
  assert.equal(reads, 2);
});

test('browser logic renders message text literally and keeps the last read on outage', async () => {
  const elements = new Map();
  const node = () => ({ textContent: '', append(...children) { this.children = children; },
    replaceChildren(...children) { this.children = children; } });
  const get = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  const timers = [];
  const markup = '<img src=x onerror=alert(1)>';
  const entry = { id: '12', replyTo: '11', text: markup, state: '', at: '', author: '' };
  const snapshot = { channel: 'omp/viewer', checkedAt: new Date().toISOString(), tasks: [], messages: [entry] };
  let offline = false;
  const script = await readFile(new URL('app.js', import.meta.url), 'utf8');
  await runInNewContext(script, {
    fetch: async () => ({ ok: !offline, json: async () => snapshot }), AbortSignal,
    document: { querySelector: id => get(id.slice(1)), getElementById: get, createElement: node },
    setTimeout: callback => timers.push(callback),
  });
  const [meta, text] = get('activity').children[0].children;
  assert.equal(text.textContent, markup);
  assert.match(meta.textContent, /Reply to #11/);
  assert.equal(get('tasks').children[0].textContent, 'No open tasks.');
  offline = true;
  await timers.shift()();
  assert.match(get('status').textContent, /showing last successful read/);
  assert.equal(get('activity').children[0].children[1], text);
  offline = false;
  snapshot.messages = [];
  await timers.shift()();
  assert.match(get('status').textContent, /^Live/);
  assert.equal(get('activity').children[0].textContent, 'No messages yet.');
});

test('pinned disposable Board: task and handoffs appear, other channels and secrets do not', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-test-'));
  const configHome = join(dir, 'config');
  const vb = fileURLToPath(new URL('../node_modules/@vercel/board/dist/cli.mjs', import.meta.url));
  const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache') };
  const child = spawn(process.execPath, [vb, 'serve', '--port', '0', '--dir', join(dir, 'db'), '--no-inspect', '--no-open'], { cwd: dir, env });
  const exited = once(child, 'close');
  const stop = async () => { child.kill(); await exited; };
  t.after(async () => { try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); } });
  let log = '';
  child.stdout.on('data', part => { log += part; });
  child.stderr.on('data', part => { log += part; });
  let endpoint;
  for (let i = 0; i < 80; i++) {
    endpoint = log.match(/http:\/\/127\.0\.0\.1:\d+\/api\/board/)?.[0];
    if (endpoint || child.exitCode !== null) break;
    await delay(50);
  }
  assert.ok(endpoint, `Disposable Board did not start: ${log}`);
  const command = async (...args) => (await exec(process.execPath, [vb, '--url', endpoint, ...args], { cwd: dir, env, timeout: 4000 })).stdout.trim();
  const channel = 'omp/viewer';
  await command('channels', 'create', channel);
  await command('channels', 'create', 'omp/other');
  await command('post', 'omp/other', 'other channel content', '--no-sync');
  const base = await start(t, boardReader({ channel, boardPort: new URL(endpoint).port, configHome }), { refreshMs: 0 });
  const read = () => fetch(base + '/api/live');
  assert.deepEqual((await (await read()).json()).messages, []);
  const id = await command('post', channel, 'handoff <script>not HTML</script>', '--no-sync');
  await command('post', id, 'review reply', '--no-sync');
  await command('tasks', 'create', channel, 'verify handoff', '--no-sync');
  const received = await read();
  const raw = await received.text();
  assert.equal(received.status, 200, raw);
  assert.doesNotMatch(raw, /other channel content|"token"|"attachments"|"claim"|"owner"/);
  const data = JSON.parse(raw);
  assert.deepEqual(data.messages.map(m => m.text), ['verify handoff', 'review reply', 'handoff <script>not HTML</script>']);
  assert.equal(data.messages[1].replyTo, id);
  assert.equal(data.tasks[0].state, 'ready');
  await stop();
  assert.equal((await read()).status, 503);
});

test('configuration requires an exact channel and a valid local port', () => {
  for (const channel of [undefined, '', 'omp/*', 'omp/', 'https://board.test', '../omp']) {
    assert.throws(() => boardReader({ channel }), /VIEWER_CHANNEL/);
  }
  assert.throws(() => boardReader({ channel: 'omp/viewer', boardPort: '4100/path' }), /port/);
});
