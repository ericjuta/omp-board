import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { boardReader, viewerServer } from './server.mjs';
import { parseServeConfig } from './serve-socket.mjs';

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

const serveHost = 'viewer.example.ts.net';
const serveLogin = 'viewer@example.com';
function serveStatus(options, headers) {
  return new Promise((resolve, reject) => {
    httpGet({ ...options, path: '/api/live', headers, agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

for (const [label, port, suffix] of [['default', undefined, ':11443'], ['custom', '8443', ':8443'], ['standard HTTPS', '443', '']]) {
  test(`Tailscale Serve on the ${label} port checks login, authority and browser origin before reading`, async t => {
    const authority = serveHost + suffix;
    const serve = parseServeConfig({ VIEWER_AUTHORITY: authority, VIEWER_LOGIN: serveLogin, VIEWER_SERVE_PORT: port });
    const dir = await mkdtemp(join(tmpdir(), 'viewer-serve-'));
    const socketPath = join(dir, 'viewer.sock');
    let reads = 0;
    const reader = () => { reads++; return { messages: [], tasks: [] }; };
    const server = viewerServer(reader, { serve, refreshMs: 0 }).listen(socketPath);
    t.after(async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    });
    await once(server, 'listening');
    const request = headers => serveStatus({ socketPath }, headers);
    const headers = { Host: authority, Origin: `https://${authority}`, 'Sec-Fetch-Site': 'same-origin' };
    const authenticated = { ...headers, 'Tailscale-User-Login': serveLogin };
    const wrongAuthority = `${serveHost}:${port === '8443' ? 11443 : 8443}`;
    for (const [reason, invalid] of [
      ['wrong login', { ...authenticated, 'Tailscale-User-Login': 'Viewer@example.com' }],
      ['missing login', headers],
      ['missing login with proxy Host', { ...headers, Host: 'localhost' }],
      ['wrong port', { ...authenticated, Host: wrongAuthority }],
      ['non-tailnet host', { ...authenticated, Host: `viewer.example.com${suffix}` }],
      ['cross-site Origin', { ...authenticated, Origin: 'https://elsewhere.example' }],
      ['wrong Origin port', { ...authenticated, Origin: `https://${wrongAuthority}` }],
      ['cross-site Sec-Fetch-Site', { ...authenticated, 'Sec-Fetch-Site': 'cross-site' }],
      ['proxy Host is not an allowed Origin', { ...authenticated, Host: 'localhost', Origin: 'https://localhost' }],
    ]) {
      assert.equal(await request(invalid), 403, reason);
      assert.equal(reads, 0, reason);
    }
    assert.equal(await request(authenticated), 200);
    assert.equal(await request({ ...authenticated, Host: 'localhost' }), 200, 'Serve may rewrite Host for Unix sockets');
    assert.equal(reads, 2);
  });
}

test('Tailscale Serve identity headers are not trusted over TCP', async t => {
  let reads = 0;
  const serve = parseServeConfig({ VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: serveLogin });
  const base = await start(t, () => { reads++; }, { serve });
  const status = await serveStatus({ hostname: host, port: new URL(base).port }, {
    Host: serve.authority, Origin: `https://${serve.authority}`, 'Tailscale-User-Login': serveLogin,
  });
  assert.equal(status, 403);
  assert.equal(reads, 0);
});

test('Tailscale Serve configuration requires the exact HTTPS authority, valid port and login', () => {
  const env = { VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: serveLogin };
  assert.deepEqual(parseServeConfig(env), { authority: env.VIEWER_AUTHORITY, login: serveLogin });
  for (const port of ['1', '65535']) {
    const authority = `${serveHost}:${port}`;
    assert.deepEqual(parseServeConfig({ ...env, VIEWER_SERVE_PORT: port, VIEWER_AUTHORITY: authority }), { authority, login: serveLogin });
  }
  for (const port of ['', '0', '65536', '-1', '1.5', '1e3', ' 443']) {
    assert.throws(() => parseServeConfig({ ...env, VIEWER_SERVE_PORT: port }), /VIEWER_SERVE_PORT/);
  }
  for (const authority of [undefined, serveHost, `${serveHost}:8443`, 'ts.net:11443', 'viewer.example.com:11443',
    `https://${serveHost}:11443`, `${serveHost}:11443/path`, `user@${serveHost}:11443`]) {
    assert.throws(() => parseServeConfig({ ...env, VIEWER_AUTHORITY: authority }), /VIEWER_AUTHORITY/);
  }
  assert.throws(() => parseServeConfig({ ...env, VIEWER_SERVE_PORT: '443', VIEWER_AUTHORITY: `${serveHost}:443` }), /VIEWER_AUTHORITY/);
  assert.throws(() => parseServeConfig({ ...env, VIEWER_LOGIN: '' }), /VIEWER_LOGIN/);
});

test('browser logic groups tasks, renders text literally and keeps the last read on outage', async () => {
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
  const leaseUntil = '2030-01-02T03:04:05.000Z';
  snapshot.tasks = [
    { ...entry, state: 'blocked' }, { ...entry, state: 'ready', text: 'first ready' },
    { ...entry, state: 'waiting' }, { ...entry, state: 'claimed', leaseUntil },
    { ...entry, state: 'ready', text: 'second ready' },
  ];
  await timers.shift()();
  const headings = () => get('tasks').children.map(group => group.children[0].textContent);
  assert.deepEqual(headings(), ['ready (2)', 'claimed (1)', 'waiting (1)', 'blocked (1)']);
  const groups = get('tasks').children;
  assert.deepEqual(groups[0].children[1].children.map(item => item.children[1].textContent), ['first ready', 'second ready']);
  const [claimMeta, claimText] = groups[1].children[1].children[0].children;
  assert.ok(claimMeta.textContent.includes(`Lease expires: ${new Date(leaseUntil).toLocaleString()}`));
  assert.equal(claimText.textContent, markup);
  offline = true;
  await timers.shift()();
  assert.match(get('status').textContent, /showing last successful read/);
  assert.equal(get('activity').children[0].children[1], text);
  assert.equal(get('tasks').children, groups);
  offline = false;
  snapshot.messages = [];
  snapshot.tasks = snapshot.tasks.filter(task => task.state !== 'waiting');
  await timers.shift()();
  assert.match(get('status').textContent, /^Live/);
  assert.equal(get('activity').children[0].textContent, 'No messages yet.');
  assert.deepEqual(headings(), ['ready (2)', 'claimed (1)', 'blocked (1)']);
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
  assert.ok(!Object.hasOwn(data.tasks[0], 'leaseUntil'));

  const claimed = JSON.parse(await command('--json', '--as', 'private-claim-holder', 'tasks', 'claim', data.tasks[0].id, '--lease', '5m'));
  const claimedResponse = await read();
  const claimedRaw = await claimedResponse.text();
  assert.equal(claimedResponse.status, 200, claimedRaw);
  assert.doesNotMatch(claimedRaw, /other channel content|private-claim-holder|"token"|"attachments"|"claim"|"actor"|"owner"/);
  const [task] = JSON.parse(claimedRaw).tasks;
  assert.deepEqual(task, { ...data.tasks[0], state: 'claimed', leaseUntil: claimed.claim.until });
  await stop();
  assert.equal((await read()).status, 503);
});

test('entrypoints run when the checkout is reached through a symlink', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-link-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await symlink(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'viewer'));
  // With no configuration each entrypoint must reach its own validation and
  // fail loudly; exiting 0 would mean the main block was skipped.
  for (const [file, expected] of [['serve-socket.mjs', /VIEWER_/], ['server.mjs', /VIEWER_CHANNEL/]]) {
    const error = await promisify(execFile)(process.execPath, [join(dir, 'viewer', file)], { env: { PATH: process.env.PATH }, timeout: 10_000 })
      .then(() => undefined, failure => failure);
    assert(error, `${file} exited 0 without starting`);
    assert.match(error.stderr, expected);
  }
});

test('configuration requires an exact channel and a valid local port', () => {
  for (const channel of [undefined, '', 'omp/*', 'omp/', 'https://board.test', '../omp']) {
    assert.throws(() => boardReader({ channel }), /VIEWER_CHANNEL/);
  }
  assert.throws(() => boardReader({ channel: 'omp/viewer', boardPort: '4100/path' }), /port/);
});
