import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
  await command('channels', 'create', 'omp/second');
  await command('post', 'omp/second', 'second channel handoff', '--no-sync');
  const base = await start(t, boardReader({ channel: `${channel}, omp/second`, boardPort: new URL(endpoint).port, configHome }), { refreshMs: 0 });
  // The operator's list is the switcher: a listed channel is readable by name, an unlisted one is neither read nor named.
  const second = await (await fetch(base + '/api/live?channel=omp%2Fsecond')).json();
  assert.deepEqual([second.channel, second.channels, second.messages.map(m => m.text)],
    ['omp/second', [channel, 'omp/second'], ['second channel handoff']]);
  assert.equal((await fetch(base + '/live?channel=omp%2Fsecond')).status, 200);
  for (const path of ['/api/live?channel=omp%2Fother', '/live?channel=omp%2Fother', '/api/live?channel=omp%2Fsecond&x=1', '/live/app.js?channel=omp%2Fsecond']) {
    assert.equal((await fetch(base + path)).status, 404, path);
  }
  const read = () => fetch(base + '/api/live');
  assert.deepEqual((await (await read()).json()).messages, []);
  const id = await command('post', channel, 'handoff <script>not HTML</script>', '--no-sync');
  await command('post', id, 'review reply', '--no-sync');
  await command('tasks', 'create', channel, 'verify handoff', '--no-sync');
  const received = await read();
  const raw = await received.text();
  assert.equal(received.status, 200, raw);
  assert.doesNotMatch(raw, /other channel content|omp\/other|second channel handoff|"token"|"attachments"|"claim"|"owner"/);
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

  // What a person needs from the queue: the hold's question, what a waiting task waits on, and how work ended.
  const holder = ['--as', 'private-claim-holder'];
  await command(...holder, 'tasks', 'block', task.id, '--kind', 'needs_input', '--', 'Which region?');
  const waiting = await command('tasks', 'create', channel, 'ship after review', '--needs', task.id, '--label', 'step=ship', '--no-sync');
  const done = await command('tasks', 'create', channel, 'draft notes', '--no-sync');
  await command(...holder, 'tasks', 'claim', done);
  await command(...holder, 'tasks', 'complete', done, '--', 'notes drafted');
  const failed = await command('tasks', 'create', channel, 'flaky check', '--no-sync');
  await command(...holder, 'tasks', 'claim', failed);
  await command(...holder, 'tasks', 'fail', failed, '--', 'runner offline');
  const settledRaw = await (await read()).text();
  assert.doesNotMatch(settledRaw, /private-claim-holder|"token"|"claim"|"actor"|"owner"/);
  const queue = JSON.parse(settledRaw);
  const byId = Object.fromEntries(queue.tasks.map(entry => [entry.id, entry]));
  assert.deepEqual(byId[task.id].hold, { kind: 'needs_input', reason: 'Which region?' });
  assert.deepEqual(byId[waiting].needs, [{ id: task.id, state: 'blocked' }]);
  assert.deepEqual(byId[waiting].labels, ['step=ship']);
  assert.deepEqual(queue.settled.map(entry => [entry.id, entry.state, entry.outcome]),
    [[failed, 'failed', 'runner offline'], [done, 'completed', 'notes drafted']]);
  assert.ok(!queue.tasks.some(entry => entry.id === done || entry.id === failed));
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
  for (const channel of [undefined, '', 'omp/*', 'omp/', 'https://board.test', '../omp', 'omp/viewer,', 'omp/viewer,omp/*']) {
    assert.throws(() => boardReader({ channel }), /VIEWER_CHANNEL/);
  }
  assert.throws(() => boardReader({ channel: 'omp/viewer', boardPort: '4100/path' }), /port/);
});
