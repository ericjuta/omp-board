import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test  } from '@effect/vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HistoryPage, ServeConfig, SnapshotSource } from './server.ts';
import { boardReader, deviceTagResolver, nodesByAddress, viewerServer } from './server.ts';
import { parseServeConfig } from './serve-socket.ts';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'vitest';

type Headers = Record<string, string | undefined>;
interface GetOptions { hostname?: string; port?: string | number; socketPath?: string }
type Json = any;
interface LiveMessage { id: string; text: string; replyTo?: string; labels?: string[]; labelsPartial?: boolean; hold?: { kind: string; reason: string }; [key: string]: Json }
interface LiveTask { id: string; text: string; state?: string; outcome?: string; verification?: { tier: string; how: string; at: string }; [key: string]: Json }
interface LiveThread { root: LiveMessage; replies: LiveMessage[]; goalTasks: LiveTask[]; partial?: true; [key: string]: Json }
interface LiveSnapshot {
  channel?: string;
  channels?: string[];
  messages: LiveMessage[];
  tasks: LiveTask[];
  [key: string]: Json;
}
interface HistoryDocument { id: string; thread: string; title: string; text: string; [key: string]: Json }
interface HistoryBody { documents: HistoryDocument[]; before: string | null; partial: boolean }

const host = '127.0.0.1';
const exec = promisify(execFile);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
async function noPrivateJson(response: Response): Promise<Json> {
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  const raw = await response.text();
  assert.doesNotMatch(raw, /private-claim-holder|"(?:token|attachments|claim|holder|owner|actor|principal|by|handle)"\s*:/);
  return JSON.parse(raw);
}
async function generic404(response: Response): Promise<void> {
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(response.headers.get('content-security-policy'), csp);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const html = await response.text();
  assert.match(html, /href="\/live">Back to Board<\/a>/);
  assert.doesNotMatch(html, /(?:omp\/other|omp\/second|sensitive-invalid-value|second channel handoff|<script)/);
}

async function start(t: TestContext, reader: SnapshotSource, options?: { refreshMs?: number; serve?: ServeConfig }) {
  const server = viewerServer(reader, options).listen(0, host);
  t.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  return `http://${host}:${(server.address() as AddressInfo).port}`;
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
    const response = await fetch(base + path, init as RequestInit);
    assert.equal(response.status, expected, `${path} ${JSON.stringify(init)}`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    await response.arrayBuffer();
  }
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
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

test('history reads one configured channel with a numeric cursor and sends no query', async t => {
  const calls: [string, string | undefined][] = [];
  const reader = async () => ({ messages: [], tasks: [] });
  const readHistory = async (channel: string, before?: string): Promise<HistoryPage> => {
    calls.push([channel, before]);
    return { documents: [{ id: '9', thread: '9', title: 'A thread', text: 'the text' }], before: '9', partial: true };
  };
  const base = await start(t, Object.assign(reader, { channels: ['omp/viewer'], readHistory }));
  assert.deepEqual(await noPrivateJson(await fetch(base + '/api/history')), {
    documents: [{ id: '9', thread: '9', title: 'A thread', text: 'the text' }], before: '9', partial: true,
  });
  assert.deepEqual(calls, [['omp/viewer', undefined]]);
  await noPrivateJson(await fetch(base + '/api/history?channel=omp%2Fviewer&before=9'));
  assert.deepEqual(calls.at(-1), ['omp/viewer', '9']);
  // A channel outside the operator's list, a cursor that is not a positive message ID,
  // and a field another route owns are all a generic miss, not a board read.
  for (const query of ['?channel=omp%2Fother', '?before=0', '?before=-1', '?before=1.5', '?before=abc',
    '?before=1&before=2', '?before=', '?thread=1', '?view=overview', '?x=1']) {
    await generic404(await fetch(base + '/api/history' + query));
  }
  assert.equal(calls.length, 2);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const refused = await fetch(base + '/api/history', { method });
    assert.equal(refused.status, 405, method);
    await refused.arrayBuffer();
  }
  assert.equal((await fetch(base + '/api/history', { headers: { Origin: 'https://elsewhere.example' } })).status, 403);
  assert.equal(calls.length, 2);
});

const serveHost = 'viewer.example.ts.net';
const serveLogin = 'viewer@example.com';
function serveStatus(options: GetOptions, headers: Headers) {
  return new Promise<number | undefined>((resolve, reject) => {
    httpGet({ ...options, path: '/api/live', headers, agent: false }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

for (const [label, port, suffix] of [['default', undefined, ':11443'], ['custom', '8443', ':8443'], ['standard HTTPS', '443', '']] as const) {
  test(`Tailscale Serve on the ${label} port checks login, authority and browser origin before reading`, async t => {
    const authority = serveHost + suffix;
    const serve = parseServeConfig({ VIEWER_AUTHORITY: authority, VIEWER_LOGIN: serveLogin, VIEWER_SERVE_PORT: port });
    const dir = await mkdtemp(join(tmpdir(), 'viewer-serve-'));
    const socketPath = join(dir, 'viewer.sock');
    let reads = 0;
    const reader = () => { reads++; return { messages: [], tasks: [] }; };
    const server = viewerServer(reader, { serve, refreshMs: 0 }).listen(socketPath);
    t.onTestFinished(async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    });
    await once(server, 'listening');
    const request = (headers: Headers) => serveStatus({ socketPath }, headers);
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
    ] as [string, Headers][]) {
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
  const base = await start(t, () => { reads++; return { messages: [], tasks: [] }; }, { serve });
  const status = await serveStatus({ hostname: host, port: new URL(base).port }, {
    Host: serve.authority, Origin: `https://${serve.authority}`, 'Tailscale-User-Login': serveLogin,
  });
  assert.equal(status, 403);
  assert.equal(reads, 0);
});

test('Tailscale Serve configuration requires the exact HTTPS authority, valid port and login', () => {
  const env = { VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: serveLogin };
  assert.deepEqual(parseServeConfig(env), { authority: env.VIEWER_AUTHORITY, login: serveLogin, tags: [] });
  for (const port of ['1', '65535']) {
    const authority = `${serveHost}:${port}`;
    assert.deepEqual(parseServeConfig({ ...env, VIEWER_SERVE_PORT: port, VIEWER_AUTHORITY: authority }), { authority, login: serveLogin, tags: [] });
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

test('Tailscale Serve configuration accepts a tagged-device allowlist, with or without a login', () => {
  const env = { VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: serveLogin };
  assert.deepEqual(parseServeConfig({ ...env, VIEWER_DEVICE_TAGS: 'tag:eric-macbook, tag:fold-eric' }),
    { authority: env.VIEWER_AUTHORITY, login: serveLogin, tags: ['tag:eric-macbook', 'tag:fold-eric'] });
  assert.deepEqual(parseServeConfig({ ...env, VIEWER_DEVICE_TAGS: 'tag:eric-macbook,tag:eric-macbook' }),
    { authority: env.VIEWER_AUTHORITY, login: serveLogin, tags: ['tag:eric-macbook'] });
  assert.deepEqual(parseServeConfig({ ...env, VIEWER_LOGIN: '', VIEWER_DEVICE_TAGS: 'tag:eric-macbook' }),
    { authority: env.VIEWER_AUTHORITY, login: '', tags: ['tag:eric-macbook'] });
  for (const tags of ['eric-macbook', 'tag:', 'tag:Erics-MacBook', 'tag:eric macbook', 'tag:eric-macbook,']) {
    assert.throws(() => parseServeConfig({ ...env, VIEWER_DEVICE_TAGS: tags }), /VIEWER_DEVICE_TAGS/);
  }
  assert.throws(() => parseServeConfig({ ...env, VIEWER_LOGIN: '' }), /VIEWER_LOGIN/);
});

test('a tagged device is admitted only by the address Serve reports for a named tag', async t => {
  const serve = parseServeConfig({ VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: '', VIEWER_DEVICE_TAGS: 'tag:eric-macbook' });
  const dir = await mkdtemp(join(tmpdir(), 'viewer-tags-'));
  const socketPath = join(dir, 'viewer.sock');
  const seen: string[] = [];
  const deviceTags = async (address: string): Promise<readonly string[] | undefined> => {
    seen.push(address);
    return address === '100.101.102.103' ? ['tag:eric-macbook'] : address === '100.101.102.104' ? ['tag:other'] : undefined;
  };
  let reads = 0;
  const server = viewerServer(() => { reads++; return { messages: [], tasks: [] }; }, { serve, deviceTags, refreshMs: 0 }).listen(socketPath);
  t.onTestFinished(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const request = (extra: Headers) => serveStatus({ socketPath }, {
    Host: serve.authority, Origin: `https://${serve.authority}`, 'Sec-Fetch-Site': 'same-origin', ...extra,
  });
  for (const [reason, extra] of [
    ['no address', {}],
    ['unlisted tag', { 'X-Forwarded-For': '100.101.102.104' }],
    ['unknown device', { 'X-Forwarded-For': '100.101.102.105' }],
    ['address list', { 'X-Forwarded-For': '100.101.102.103, 10.0.0.1' }],
    ['not an address', { 'X-Forwarded-For': 'tag:eric-macbook' }],
    ['a login alone is not enough when the login is unset', { 'Tailscale-User-Login': serveLogin }],
  ] as [string, Headers][]) {
    assert.equal(await request(extra), 403, reason);
  }
  assert.equal(reads, 0);
  assert.equal(await request({ 'X-Forwarded-For': '100.101.102.103' }), 200);
  assert.equal(reads, 1);
  assert.deepEqual(seen, ['100.101.102.104', '100.101.102.105', '100.101.102.103']);
});

test('node addresses come from Self and every peer, with tags or none', () => {
  const nodes = nodesByAddress({
    Self: { TailscaleIPs: ['100.64.0.1', 'fd7a::1'], Tags: ['tag:server'] },
    Peer: {
      a: { TailscaleIPs: ['100.64.0.2'], Tags: ['tag:eric-macbook'] },
      b: { TailscaleIPs: ['100.64.0.3'], Tags: null },
      c: { TailscaleIPs: ['100.64.0.4'] },
      d: { HostName: 'no addresses' },
    },
  });
  assert.deepEqual(nodes.get('100.64.0.1'), ['tag:server']);
  assert.deepEqual(nodes.get('fd7a::1'), ['tag:server']);
  assert.deepEqual(nodes.get('100.64.0.2'), ['tag:eric-macbook']);
  assert.deepEqual(nodes.get('100.64.0.3'), []);
  assert.deepEqual(nodes.get('100.64.0.4'), []);
  assert.equal(nodes.size, 5);
  assert.equal(nodesByAddress({}).size, 0);
});

test('the first device lookup reads the tailnet, then reuses it until it expires', async () => {
  let calls = 0;
  const status = { Self: { TailscaleIPs: ['100.64.0.1'], Tags: ['tag:server'] }, Peer: {} };
  const resolve = deviceTagResolver({ refreshMs: 60_000, read: async () => { calls++; return status; } });
  assert.deepEqual(await resolve('100.64.0.1'), ['tag:server']);
  assert.deepEqual(await resolve('100.64.0.1'), ['tag:server']);
  assert.equal(calls, 1);
  assert.equal(await resolve('100.64.0.9'), undefined);
  const always = deviceTagResolver({ refreshMs: 0, read: async () => { calls++; return status; } });
  await always('100.64.0.1');
  await always('100.64.0.1');
  assert.equal(calls, 3);
});

test('a failing device lookup denies rather than admits', async t => {
  const serve = parseServeConfig({ VIEWER_AUTHORITY: `${serveHost}:11443`, VIEWER_LOGIN: '', VIEWER_DEVICE_TAGS: 'tag:eric-macbook' });
  const dir = await mkdtemp(join(tmpdir(), 'viewer-tags-fail-'));
  const socketPath = join(dir, 'viewer.sock');
  let reads = 0;
  const server = viewerServer(() => { reads++; return { messages: [], tasks: [] }; }, {
    serve, refreshMs: 0, deviceTags: async () => { throw new Error('tailscale unavailable'); },
  }).listen(socketPath);
  t.onTestFinished(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const status = await serveStatus({ socketPath }, {
    Host: serve.authority, Origin: `https://${serve.authority}`, 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-For': '100.101.102.103',
  });
  assert.equal(status, 403);
  assert.equal(reads, 0);
});

test('pinned disposable Board: task and handoffs appear, other channels and secrets do not', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-test-'));
  const configHome = join(dir, 'config');
  const vb = fileURLToPath(new URL('../node_modules/@vercel/board/dist/cli.mjs', import.meta.url));
  const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache') } as NodeJS.ProcessEnv;
  const child = spawn(process.execPath, [vb, 'serve', '--port', '0', '--dir', join(dir, 'db'), '--no-inspect', '--no-open'], { cwd: dir, env });
  const exited = once(child, 'close');
  const stop = async () => { child.kill(); await exited; };
  t.onTestFinished(async () => { try { await stop(); } finally { await rm(dir, { recursive: true, force: true }); } });
  let log = '';
  child.stdout.on('data', part => { log += part; });
  child.stderr.on('data', part => { log += part; });
  let endpoint: string | undefined;
  for (let i = 0; i < 80; i++) {
    endpoint = log.match(/http:\/\/127\.0\.0\.1:\d+\/api\/board/)?.[0] as string | undefined;
    if (endpoint || child.exitCode !== null) break;
    await delay(50);
  }
  assert.ok(endpoint, `Disposable Board did not start: ${log}`);
  const url = endpoint as string;
  const command = async (...args: string[]) => (await exec(process.execPath, [vb, '--url', url, ...args], { cwd: dir, env, timeout: 4000 })).stdout.trim();
  const channel = 'omp/viewer';
  await command('channels', 'create', channel);
  await command('channels', 'create', 'omp/other');
  await command('post', 'omp/other', 'other channel content', '--no-sync');
  await command('channels', 'create', 'omp/second');
  const foreign = await command('post', 'omp/second', 'second channel handoff', '--no-sync');
  const foreignReply = await command('post', foreign, 'second channel reply', '--no-sync');
  const base = await start(t, boardReader({ channel: `${channel}, omp/second`, boardPort: new URL(endpoint).port, configHome }), { refreshMs: 0 });
  const projects = await start(t, boardReader({ channel, repoOwner: 'acme', boardPort: new URL(endpoint).port, configHome }));
  await command('channels', 'create', 'acme/new');
  await command('channels', 'create', 'acme/new/private');
  const discovered = await noPrivateJson(await fetch(projects + '/api/live?channel=acme%2Fnew'));
  assert.deepEqual(discovered.channels, [channel, 'acme/new']);
  assert.equal(discovered.channel, 'acme/new');
  assert.equal((await fetch(projects + '/api/history?channel=acme%2Fnew')).status, 200);
  for (const hidden of ['acme/new/private', 'acme/missing', 'omp/other']) {
    for (const path of ['/live', '/api/live', '/api/history']) {
      await generic404(await fetch(`${projects}${path}?channel=${encodeURIComponent(hidden)}`));
    }
  }
  const degraded = await start(t, boardReader({
    channel, repoOwner: 'acme', boardPort: new URL(endpoint).port, configHome,
    transport: (input, init) => String(input).includes('/channels?')
      ? Promise.resolve(new Response('offline', { status: 503 })) : fetch(input, init),
  }));
  assert.deepEqual((await noPrivateJson(await fetch(degraded + '/api/live'))).channels, [channel]);
  await generic404(await fetch(degraded + '/api/live?channel=acme%2Fnew'));
  // The operator's list is the switcher: a listed channel is readable by name, an unlisted one is neither read nor named.
  const second: LiveSnapshot = await noPrivateJson(await fetch(base + '/api/live?channel=omp%2Fsecond'));
  assert.deepEqual([second.channel, second.channels, second.messages.map(m => m.text)],
    ['omp/second', [channel, 'omp/second'], ['second channel reply', 'second channel handoff']]);
  for (const path of ['/live', '/live?channel=omp%2Fsecond', '/live?thread=123',
    ...['overview', 'queue', 'settled', 'activity', 'stories'].map(view => `/live?view=${view}`),
    `/live?thread=${foreign}&channel=omp%2Fsecond&view=activity`]) {
    assert.equal((await fetch(base + path)).status, 200, path);
  }
  for (const route of ['/live', '/api/live']) {
    for (const query of ['?', '?channel=', '?channel=omp%2Fother', '?channel=OMP%2Fviewer', '?channel=omp%2Fviewer&channel=omp%2Fviewer',
      '?thread=', '?thread=-1', '?thread=%2B1', '?thread=1.5', '?thread=1e3', '?thread=12%2F3', '?thread=1%20', '?thread=１',
      `?thread=${'1'.repeat(129)}`, '?thread=1&thread=2', '?thread=1&%74hread=2', '?thread=1&&channel=omp%2Fviewer',
      '?thread=1&', '?view=', '?view=Overview', '?view=holds', '?view=queue&view=activity', '?x=sensitive-invalid-value']) {
      await generic404(await fetch(base + route + query));
    }
  }
  for (const path of ['/api/live?view=overview', '/live/app.js?channel=omp%2Fsecond', '/sensitive-invalid-value',
    `/api/live?thread=${foreign}`, `/api/live?channel=omp%2Fviewer&thread=${foreignReply}`, '/api/live?thread=999999999']) {
    await generic404(await fetch(base + path));
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const refused = await fetch(`${base}/api/live?thread=${foreign}`, { method });
    assert.equal(refused.status, 405, method);
    assert.equal(refused.headers.get('allow'), 'GET');
    await refused.arrayBuffer();
  }
  const allowedThread: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?channel=omp%2Fsecond&thread=${foreignReply}`));
  assert.equal(allowedThread.thread.root.id, foreign);
  // History is newest first, names each message's thread root, and shares the root's title.
  const history: HistoryBody = await noPrivateJson(await fetch(`${base}/api/history?channel=omp%2Fsecond`));
  assert.deepEqual(history.documents, [
    { id: foreignReply, thread: foreign, title: 'second channel handoff', text: 'second channel reply' },
    { id: foreign, thread: foreign, title: 'second channel handoff', text: 'second channel handoff' },
  ]);
  assert.equal(history.before, null);
  assert.equal(history.partial, false);
  const beforeRoot: HistoryBody = await noPrivateJson(await fetch(`${base}/api/history?channel=omp%2Fsecond&before=${foreignReply}`));
  assert.deepEqual(beforeRoot.documents.map(item => item.id), [foreign]);
  assert.equal(beforeRoot.before, null);
  assert.equal(beforeRoot.partial, false);
  const exhausted: HistoryBody = await noPrivateJson(await fetch(`${base}/api/history?channel=omp%2Fsecond&before=${foreign}`));
  assert.deepEqual(exhausted, { documents: [], before: null, partial: false });
  await generic404(await fetch(`${base}/api/history?channel=omp%2Fother`));
  const read = () => fetch(base + '/api/live');
  assert.deepEqual((await noPrivateJson(await read())).messages, []);
  const id = await command('post', channel, 'handoff <script>not HTML</script>', '--no-sync');
  const reply = await command('post', id, 'review reply', '--no-sync');
  await command('tasks', 'create', channel, 'verify handoff', '--label', `goal=${id}`, '--no-sync');
  for (const target of [id, reply]) {
    const response = await fetch(base + '/api/live?thread=' + target);
    assert.equal(response.status, 200);
    const { thread }: { thread: LiveThread } = await noPrivateJson(response);
    assert.equal(thread.root.id, id);
    assert.equal(thread.root.text, 'handoff <script>not HTML</script>');
    assert.deepEqual(thread.replies.map(r => [r.id, r.rootId]), [[reply, id]]);
    assert.equal(thread.partial, undefined);
    assert.deepEqual(thread.goalTasks.map(t => t.text), ['verify handoff']);
  }
  const received = await read();
  const raw = await received.text();
  assert.equal(received.status, 200, raw);
  assert.doesNotMatch(raw, /other channel content|omp\/other|second channel handoff|"token"|"attachments"|"claim"|"owner"/);
  const data: LiveSnapshot = JSON.parse(raw);
  assert.deepEqual(data.messages.map(m => m.text), ['verify handoff', 'review reply', 'handoff <script>not HTML</script>']);
  assert.equal(data.messages[1].replyTo, id);
  assert.equal(data.tasks[0].state, 'ready');
  assert.ok(!Object.hasOwn(data.tasks[0], 'leaseUntil'));

  const claimed: { claim: { until: string } } = JSON.parse(await command('--json', '--as', 'private-claim-holder', 'tasks', 'claim', data.tasks[0].id, '--lease', '5m'));
  const claimedResponse = await read();
  const claimedRaw = await claimedResponse.text();
  assert.equal(claimedResponse.status, 200, claimedRaw);
  assert.doesNotMatch(claimedRaw, /other channel content|private-claim-holder|"token"|"attachments"|"claim"|"actor"|"owner"|"holder"|"principal"/);
  const [task]: LiveTask[] = JSON.parse(claimedRaw).tasks;
  assert.deepEqual(task, { ...data.tasks[0], state: 'claimed', leaseUntil: claimed.claim.until });

  // What a person needs from the queue: the hold's question, what a waiting task waits on, and how work ended.
  const holder: string[] = ['--as', 'private-claim-holder'];
  await command(...holder, 'tasks', 'block', task.id, '--kind', 'needs_input', '--', 'Which region?');
  const waiting = await command('tasks', 'create', channel, 'ship after review', '--needs', task.id, '--label', 'step=ship', '--no-sync');
  const done = await command('tasks', 'create', channel, 'draft notes', '--no-sync');
  await command(...holder, 'tasks', 'claim', done);
  const longHow = `vb tasks complete ${'x'.repeat(150)}`;
  await command(...holder, 'tasks', 'complete', done, '--', `notes drafted [verification: process | ${longHow} | 2026-11-28T14:00Z]`);
  const failed = await command('tasks', 'create', channel, 'flaky check', '--no-sync');
  await command(...holder, 'tasks', 'claim', failed);
  await command(...holder, 'tasks', 'fail', failed, '--', 'runner offline');
  const settledRaw = await (await read()).text();
  assert.doesNotMatch(settledRaw, /private-claim-holder|"token"|"claim"|"actor"|"owner"|"holder"|"principal"/);
  const queue: { tasks: LiveTask[]; settled: LiveTask[] } = JSON.parse(settledRaw);
  const byId: Record<string, LiveTask> = Object.fromEntries(queue.tasks.map(entry => [entry.id, entry]));
  assert.deepEqual(byId[task.id].hold, { kind: 'needs_input', reason: 'Which region?' });
  assert.deepEqual(byId[waiting].needs, [{ id: task.id, state: 'blocked' }]);
  assert.deepEqual(byId[waiting].labels, ['step=ship']);
  assert.equal(byId[waiting].labelsPartial, undefined);
  assert.deepEqual(queue.settled.map(entry => [entry.id, entry.state, entry.outcome]),
    [[failed, 'failed', 'runner offline'], [done, 'completed', 'notes drafted']]);
  assert.deepEqual(queue.settled.find(entry => entry.id === done)?.verification,
    { tier: 'process', how: longHow, at: '2026-11-28T14:00Z' },
    'a completion result carries its verification trailer parsed, not in the outcome text');
  assert.equal(queue.settled.find(entry => entry.id === failed)?.verification, undefined,
    'a failure reason has no verification');
  assert.ok(!queue.tasks.some(entry => entry.id === done || entry.id === failed));
  const claimedThread: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?thread=${task.id}`));
  assert.equal(claimedThread.thread.root.hold?.reason, 'Which region?');

  // Seed large discussions over HTTP on this disposable Board, not through the viewer.
  const hash = createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
  const { token }: { token: string } = JSON.parse(await readFile(join(configHome, 'board', 'local', `${hash}.json`), 'utf8'));
  const post = async (body: Record<string, unknown>) => {
    const response = await fetch(`${endpoint}/messages`, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, noSync: true }) });
    assert.ok(response.ok, `Disposable Board post: HTTP ${response.status}`);
    return (await response.json()).message.id;
  };
  const withLabels = await post({ channel, text: 'Long routing labels',
    labels: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`route${i}`, 'x'.repeat(125)])) });
  const { thread: labeled }: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?thread=${withLabels}`));
  assert.equal(labeled.root.labels?.length, 10);
  assert.equal(labeled.root.labels?.[0].length, 120);
  assert.equal(labeled.root.labelsPartial, true);
  const many = await post({ channel, text: 'Reply cap' });
  for (let i = 0; i < 200; i++) await post({ re: many, text: `Reply ${i + 1}` });
  const { thread: exact }: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?thread=${many}`));
  assert.equal(exact.replies.length, 200);
  assert.equal(exact.partial, undefined);
  const last = await post({ re: many, text: 'Reply 201' });
  const { thread: capped, parents }: { thread: LiveThread; parents: LiveMessage[] } = await noPrivateJson(await fetch(`${base}/api/live?thread=${many}`));
  assert.equal(capped.partial, true);
  assert.equal(capped.replies.length, 200);
  assert.equal(capped.replies[0].text, 'Reply 1');
  assert.equal(capped.replies.at(-1)?.text, 'Reply 200');
  assert.equal(parents.find(p => p.id === many)?.text, 'Reply cap', 'an activity reply can link to an older root preview');
  const { thread: anchored }: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?thread=${last}`));
  assert.equal(anchored.partial, true);
  assert.equal(anchored.replies.length, 200);
  assert.equal(anchored.replies.at(-1)?.id, last);

  const large = await post({ channel, text: 'Byte cap' });
  const text = '\u754c'.repeat(9_000);
  for (let i = 0; i < 22; i++) await post({ re: large, text });
  const { thread: bounded }: { thread: LiveThread } = await noPrivateJson(await fetch(`${base}/api/live?thread=${large}`));
  assert.equal(bounded.partial, true);
  assert.ok(bounded.replies.length < 22 && bounded.replies.length > 0);
  assert.equal(bounded.replies[0].text, text, 'included thread messages are not truncated');
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 512 * 1024);

  // A large channel pages backward without overlap: newest first, a numeric cursor,
  // and thread roots whose titles are the root's first line even when the root is older.
  const newestPage: HistoryBody = await noPrivateJson(await fetch(`${base}/api/history?channel=omp%2Fviewer`));
  assert.ok(newestPage.documents.length > 0 && newestPage.documents.length <= 200);
  assert.equal(newestPage.partial, true);
  assert.match(newestPage.before ?? '', /^[1-9]\d{0,127}$/);
  const ids: string[] = newestPage.documents.map(item => item.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => BigInt(b) > BigInt(a) ? 1 : -1));
  for (const item of newestPage.documents) {
    assert.ok(item.thread === item.id || BigInt(item.thread) < BigInt(item.id), item.id);
    assert.equal(typeof item.title, 'string');
    if (item.thread === many) assert.equal(item.title, 'Reply cap');
    if (item.thread === large) assert.equal(item.title, 'Byte cap');
  }
  const olderPage: HistoryBody = await noPrivateJson(await fetch(`${base}/api/history?channel=omp%2Fviewer&before=${newestPage.before}`));
  assert.ok(olderPage.documents.length > 0);
  assert.ok(olderPage.documents.every(item => BigInt(item.id) < BigInt(newestPage.before ?? '')));
  const seen = new Set(newestPage.documents.map(item => item.id));
  assert.ok(olderPage.documents.every(item => !seen.has(item.id)), 'pages do not overlap');
  await stop();
  const unavailable = await read();
  assert.equal(unavailable.status, 503);
  await noPrivateJson(unavailable);
});

test('entrypoints run when the checkout is reached through a symlink', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-link-'));
  t.onTestFinished(() => rm(dir, { force: true, recursive: true }));
  await symlink(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'viewer'));
  // With no configuration each entrypoint must reach its own validation and
  // fail loudly; exiting 0 would mean the main block was skipped.
  for (const [file, expected] of [['serve-socket.ts', /VIEWER_/], ['server.ts', /VIEWER_CHANNEL/]] as [string, RegExp][]) {
    const error = await promisify(execFile)(process.execPath, [join(dir, 'viewer', file)], { env: { PATH: process.env.PATH }, timeout: 10_000 })
      .then(() => undefined, failure => failure);
    assert(error, `${file} exited 0 without starting`);
    assert.match((error as { stderr: string }).stderr, expected);
  }
});

test('configuration requires an exact channel and a valid local port', () => {
  for (const repoOwner of ['', '*', 'acme/', 'acme,other', '../acme']) {
    assert.throws(() => boardReader({ channel: 'omp/viewer', repoOwner }), /VIEWER_REPO_OWNER/);
  }
  for (const channel of [undefined, '', 'omp/*', 'omp/', 'https://board.test', '../omp', 'omp/viewer,', 'omp/viewer,omp/*']) {
    assert.throws(() => boardReader({ channel }), /VIEWER_CHANNEL/);
  }
  assert.throws(() => boardReader({ channel: 'omp/viewer', boardPort: '4100/path' }), /port/);
});

test('presence heartbeats project latest status and model per author without polluting activity or history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-presence-'));
  t.onTestFinished(() => rm(dir, { force: true, recursive: true }));
  const endpoint = 'http://127.0.0.1:4100/api/board';
  const hash = createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
  await mkdir(join(dir, 'board', 'local'), { recursive: true });
  await writeFile(join(dir, 'board', 'local', `${hash}.json`), JSON.stringify({ url: endpoint, token: 'test-token' }));
  const channel = 'omp/presence';
  const messages = [
    {
      id: '10', channel, text: '# Rollout walkthrough\n\nStep 1\n\n---\n\nStep 2',
      author: { name: 'codex-1' }, createdAt: '2026-12-03T10:00:00Z',
      labels: { kind: 'explainer' },
    },
    {
      id: '11', channel, text: 'Presence: idle (claude-sonnet-4-5)',
      author: { name: 'claude-a' }, createdAt: '2026-12-03T10:01:00Z',
      labels: { kind: 'presence', status: 'idle', model: 'claude-sonnet-4-5' },
    },
    {
      id: '12', channel, text: 'Checking payment webhook retries',
      author: { name: 'claude-a' }, createdAt: '2026-12-03T10:05:00Z',
      labels: { kind: 'presence', status: 'working', model: 'claude-sonnet-4-5' },
    },
    {
      id: '13', channel, text: 'Presence: working (--bad-model)',
      author: { name: 'bad-model-bot' }, createdAt: '2026-12-03T10:06:00Z',
      labels: { kind: 'presence', status: 'working', model: '--bad-model' },
    },
    {
      id: '14', channel, text: 'Invalid status ignored',
      author: { name: 'bogus-bot' }, createdAt: '2026-12-03T10:07:00Z',
      labels: { kind: 'presence', status: 'flying', model: 'gpt-5' },
    },
  ];
  const reader = boardReader({
    channel,
    configHome: dir,
    transport: async url => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/api/board/messages') {
        return new Response(JSON.stringify({ messages }), { headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ tasks: [] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  const snapshot = await reader();
  assert.deepEqual(snapshot.messages?.map(m => [m.id, m.labels]), [['10', ['kind=explainer']]],
    'explainer stays in messages while presence heartbeats stay out of the activity feed');
  assert.deepEqual(snapshot.presence, [
    { author: 'bad-model-bot', status: 'working', at: '2026-12-03T10:06:00.000Z' },
    { author: 'claude-a', status: 'working', at: '2026-12-03T10:05:00.000Z', model: 'claude-sonnet-4-5', note: 'Checking payment webhook retries' },
  ]);
  const history = await reader.readHistory?.(channel);
  assert.deepEqual(history?.documents.map(doc => doc.id), ['10'], 'presence heartbeats do not clutter search history');
});

test('without XDG_CONFIG_HOME the local credential is read from $HOME/.config', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-viewer-home-'));
  t.onTestFinished(() => rm(dir, { force: true, recursive: true }));
  const endpoint = 'http://127.0.0.1:4100/api/board';
  const hash = createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
  const credentialFile = join(dir, '.config', 'board', 'local', `${hash}.json`);
  await mkdir(join(dir, '.config', 'board', 'local'), { recursive: true });
  const token = 'probe-token';
  await writeFile(credentialFile, JSON.stringify({ url: endpoint, token }));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = dir;
  delete process.env.XDG_CONFIG_HOME;
  t.onTestFinished(() => {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
  });
  const seen: (string | undefined)[] = [];
  const reader = boardReader({ channel: 'omp/viewer', transport: async (_url, init) => {
    seen.push((init?.headers as Record<string, string> | undefined)?.Authorization);
    return new Response(JSON.stringify({ messages: [], tasks: [] }), { headers: { 'content-type': 'application/json' } });
  } });
  await reader();
  assert.equal(seen[0], `Bearer ${token}`, 'the credential from $HOME/.config authorizes the read');
});
