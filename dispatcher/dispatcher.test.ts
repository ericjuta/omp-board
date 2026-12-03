import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from '@effect/vitest';
import { endpoint, label, localBoard, type Claim } from './board.ts';
import { dispatchOnce } from './dispatch.ts';
import { prepareWorker } from './worker.ts';

const exec = promisify(execFile);
const signal = () => new AbortController().signal;
const queue = 'omp/dispatch-test';

function fake(overrides: Partial<Claim> = {}) {
  const events: string[] = [];
  const claim: Claim = {
    job: { id: '42', text: '$(not a command)' }, until: Date.now() + 60_000,
    async renew() { events.push('renew'); return Date.now() + 60_000; },
    async settle(action) { events.push(action); }, ...overrides,
  };
  return { events, claimNext: async () => claim };
}

test('no ready work does not launch; one claim makes one worker and one completion', async () => {
  assert.equal(await dispatchOnce({ claimNext: async () => null, run: async () => assert.fail(), shutdown: signal() }), 'idle');
  const { events, claimNext } = fake();
  assert.equal(await dispatchOnce({ claimNext, run: async (job, _stop, budget) => {
    events.push('run');
    assert.deepEqual(job, { id: '42', text: '$(not a command)' });
    assert.ok(budget <= 30_000);
    return 'ok';
  }, shutdown: signal() }), 'completed');
  assert.deepEqual(events, ['run', 'complete']);
});

test('failures and timeouts are terminal; stale and oversized claims cannot launch', async () => {
  for (const outcome of ['failed', 'timeout'] as const) {
    const { events, claimNext } = fake();
    assert.equal(await dispatchOnce({ claimNext, run: async () => outcome, shutdown: signal() }), 'failed');
    assert.deepEqual(events, ['fail']);
  }
  const stale = fake({ until: Date.now() + 100 });
  assert.equal(await dispatchOnce({ claimNext: stale.claimNext, run: async () => assert.fail(), shutdown: signal() }), 'released');
  const large = fake({ job: { id: '42', text: '☃'.repeat(3000) } });
  assert.equal(await dispatchOnce({ claimNext: large.claimNext, run: async () => assert.fail(), shutdown: signal() }), 'failed');
  assert.deepEqual(large.events, ['fail']);
});

test('renewal is serialized with settlement; loss aborts work without a stale write', async () => {
  let renewals = 0;
  const { events, claimNext } = fake({ async renew() {
    if (++renewals === 2) throw new Error('claim lost');
    return Date.now() + 60_000;
  } });
  assert.equal(await dispatchOnce({ claimNext, run: async (_job, stop) => {
    await once(stop, 'abort');
    events.push('stopped');
    return 'ok'; // even a worker that reports success cannot settle a lost claim
  }, shutdown: signal(), heartbeatMs: 5 }), 'lost');
  assert.equal(renewals, 2);
  assert.deepEqual(events, ['stopped']);
});

test('shutdown waits for worker stop before release; settlement errors are not retried', async () => {
  const stop = new AbortController();
  const { events, claimNext } = fake();
  assert.equal(await dispatchOnce({ claimNext, run: async (_job, workerSignal) => {
    stop.abort();
    assert.ok(workerSignal.aborted);
    await delay(5);
    events.push('exited');
    return 'stopped';
  }, shutdown: stop.signal }), 'released');
  assert.deepEqual(events, ['exited', 'release']);
  let attempts = 0;
  const uncertain = fake({ async settle() { attempts++; throw new Error('disconnected'); } });
  await assert.rejects(dispatchOnce({ claimNext: uncertain.claimNext, run: async () => 'ok', shutdown: signal() }), /disconnected/);
  assert.equal(attempts, 1);
});

test('scope, credential and claim proof stay on fixed non-redirecting Board calls', async () => {
  const calls: unknown[][] = [];
  const until = new Date(Date.now() + 60_000).toISOString();
  const board = localBoard(queue, 'fixture-token', async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:4100\/api\/board\/tasks\//);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-token');
    calls.push([url, JSON.parse(String(init?.body))]);
    return Response.json({ task: { id: '42', text: 'hello', labels: ['unused'] }, claim: { epoch: 5, token: 'private', until }, until });
  });
  assert.throws(() => localBoard('omp/test/', 'fixture-token'));
  const claim = await board(signal());
  assert.deepEqual(claim?.job, { id: '42', text: 'hello' });
  await claim!.renew();
  await claim!.settle('complete', 'done');
  assert.deepEqual(calls, [
    [endpoint + '/tasks/claim', { channel: queue, label, lease: 60 }],
    [endpoint + '/tasks/42/renew', { epoch: 5, token: 'private', lease: 60 }],
    [endpoint + '/tasks/42/complete', { epoch: 5, token: 'private', result: 'done' }],
  ]);
});

test('real sandbox: credential canary, filesystem, socket denial, deadline, abort', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-worker-test-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'worker');
  const secret = join(dir, 'secret');
  const marker = `ompw-${dir.slice(-6)}`;
  async function liveWorkers() {
    const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
    const states = await Promise.all(pids.map(pid => readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')));
    return states.filter(state => state.includes(` (${marker}) `) && !state.includes(` (${marker}) Z `)).length;
  }
  await writeFile(secret, 'secret-canary');
  process.env.GITHUB_TOKEN = 'secret-canary';
  t.onTestFinished(() => { delete process.env.GITHUB_TOKEN; });
  await writeFile(path, `#!/usr/bin/python3
import ctypes, errno, json, os, socket, stat, sys, time
job = json.load(sys.stdin)
assert set(job) == {'id', 'text'}
assert 'GITHUB_TOKEN' not in os.environ
assert not os.path.exists(${JSON.stringify(secret)})
assert not os.path.exists('/run/user/${process.getuid!()}')
assert stat.S_ISREG(os.fstat(0).st_mode)
# The job is on its own regular file and the wrapper closes every descriptor it
# inherited beyond stdio. The interpreter may reopen its own runtime files
# (Python 3.14 keeps libffi open inside /usr/lib after importing ctypes), so
# assert that no descriptor reaches anything outside the sandbox mounts rather
# than pinning an fd number. Pipes and sockets are not in the allowlist: an
# inherited supervisor pipe or socket is exactly the leak this must catch.
allowed = ('/dev/null', 'anon_inode:', '/job', '/proc/', '/usr/', '/dev/')
assert os.readlink('/proc/self/fd/0').startswith('/job')
for name in os.listdir('/proc/self/fd'):
    if name in {'0', '1', '2'}:
        continue
    try:
        target = os.readlink('/proc/self/fd/' + name)
    except OSError:
        continue  # the directory handle listdir itself just opened
    assert target.startswith(allowed), (name, target)
for family in [socket.AF_INET, socket.AF_INET6, socket.AF_UNIX]:
    try:
        socket.socket(family)
        sys.exit(1)
    except OSError as exc:
        assert exc.errno == errno.EPERM
with open('/work/check', 'w') as f:
    f.write('scratch')
try:
    with open('/worker', 'w') as f:
        f.write('must not succeed')
    sys.exit(1)
except OSError as exc:
    assert exc.errno == errno.EROFS
if job['text'] == 'hang':
    assert ctypes.CDLL(None).prctl(15, b'${marker}', 0, 0, 0) == 0
    if os.fork() == 0:
        os.setsid()
        time.sleep(60)
    time.sleep(60)
assert job['text'] == 'literal $()'
`, { mode: 0o700 });
  const reports: string[] = [];
  const run = await prepareWorker(path, signal(), (source, detail) => reports.push(`${source}: ${detail}`))
    .catch(error => assert.fail(`${error}\n${reports.join('\n')}`));
  assert.equal(await run({ id: '42', text: 'literal $()' }, signal()), 'ok', reports.join('\n'));
  assert.equal(await run({ id: '42', text: 'hang' }, signal(), 250), 'timeout');
  const stop = new AbortController();
  const result = run({ id: '42', text: 'hang' }, stop.signal);
  let live = 0;
  for (let i = 0; i < 50 && live !== 2; i++) { await delay(20); live = await liveWorkers(); }
  stop.abort();
  assert.equal(await result, 'stopped');
  assert.equal(live, 2, 'worker and detached descendant had started');
  for (let i = 0; i < 50 && (live = await liveWorkers()) !== 0; i++) await delay(20);
  assert.equal(live, 0, 'no live descendant remains after cancellation');
  assert.equal(await readFile(secret, 'utf8'), 'secret-canary');
});

test('real sandbox: a failed worker reports a bounded, printable stderr tail', { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-worker-test-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'worker');
  // 5,000 filler bytes, then 21 bytes holding a terminal escape and a two-byte character.
  await writeFile(path, `#!/bin/sh
IFS= read -r job
case "$job" in *quiet*) exit 0 ;; *slow*) echo started >&2; exec sleep 20 ;; esac
head -c 5000 /dev/zero | tr '\\0' x >&2
printf '\\033[31mcaf\\303\\251 last-line\\n' >&2
exit 3
`, { mode: 0o700 });
  const reports: [string, string][] = [];
  const run = await prepareWorker(path, signal(), (source, detail) => reports.push([source, detail]));
  assert.equal(await run({ id: '42', text: 'quiet' }, signal()), 'ok');
  assert.deepEqual(reports, []);
  assert.equal(await run({ id: '42', text: 'loud' }, signal()), 'failed');
  assert.deepEqual(reports, [['worker', 'exit 3\n' + 'x'.repeat(2048 - 21) + '?[31mcaf?? last-line']]);
  // A dispatch whose budget runs out stops the launch through its signal; the report must survive that.
  reports.length = 0;
  const { events, claimNext } = fake({ job: { id: '42', text: 'slow' }, until: Date.now() + 6500 });
  assert.equal(await dispatchOnce({ claimNext, run, shutdown: signal() }), 'failed');
  assert.deepEqual(events, ['fail']);
  assert.deepEqual(reports, [['worker', 'killed by SIGKILL\nstarted']]);
});

test('entrypoint is opt-in and honors an already-held host lock', async t => {
  const run = fileURLToPath(new URL('./run', import.meta.url));
  await assert.rejects(exec(run, []), { code: 2 });
  const dir = `/run/user/${process.getuid!()}`;
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o700) {
    t.skip('no systemd user runtime directory');
  }
  const locker = spawn('/usr/bin/flock', [dir + '/omp-board-dispatcher.lock', '/bin/sh', '-c', 'echo locked; exec sleep 10'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  t.onTestFinished(async () => { if (locker.exitCode === null && locker.signalCode === null && locker.pid) {
    const closed = once(locker, 'close'); process.kill(-locker.pid, 'SIGTERM'); await closed;
  } });
  await once(locker.stdout, 'data');
  await assert.rejects(exec(run, ['--once', queue, '/not-executed']), { code: 75 });
});

test('real disposable Board: opt-in label, atomic claim, renewal, completion and dedup', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omp-board-test-'));
  const cli = fileURLToPath(new URL('../node_modules/@vercel/board/dist/cli.mjs', import.meta.url));
  const env = { PATH: '/usr/bin', HOME: dir, XDG_CONFIG_HOME: dir };
  const server = spawn(process.execPath, [cli, 'serve', '--port', '0', '--dir', join(dir, 'db'), '--no-inspect', '--no-open'], { env, cwd: dir });
  const closed = once(server, 'close');
  t.onTestFinished(async () => { server.kill(); await closed; await rm(dir, { recursive: true, force: true }); });
  server.stderr.resume();
  let output = '';
  server.stdout.on('data', chunk => { output += chunk; });
  let url: string | undefined;
  for (let i = 0; i < 100 && !url && server.exitCode === null; i++) {
    await delay(50);
    url = output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board/)?.[0];
  }
  assert.ok(url, 'disposable Board did not start');
  const key = createHash('sha256').update(url).digest('hex').slice(0, 32);
  const { token } = JSON.parse(await readFile(join(dir, 'board', 'local', key + '.json'), 'utf8'));
  const vb = (...args: string[]) => exec(process.execPath, [cli, '--url', url!, ...args], { env, timeout: 5000 });
  await vb('channels', 'create', queue);
  await vb('tasks', 'create', queue, 'ignored without opt-in');
  const next = localBoard(queue, token, (input, init) => fetch(url + String(input).slice(endpoint.length), init));
  assert.equal(await next(signal()), null);
  await vb('tasks', 'create', queue, 'eligible', '--label', 'omp.dispatch=offline-v1');
  const claims = await Promise.all([next(signal()), next(signal())]);
  assert.equal(claims.filter(Boolean).length, 1);
  const claim = claims.find(x => x)!;
  assert.equal(claim.job.text, 'eligible');
  await claim.renew();
  assert.equal(await dispatchOnce({ claimNext: async () => claim, run: async () => 'ok', shutdown: signal() }), 'completed');
  assert.equal(await next(signal()), null);
  await assert.rejects(claim.settle('release'), /409/);

  await vb('tasks', 'create', queue, 'releasable', '--label', 'omp.dispatch=offline-v1');
  const first = (await next(signal()))!;
  await first.settle('release');
  const second = (await next(signal()))!;
  assert.equal(second.job.id, first.job.id);
  await assert.rejects(first.settle('complete', 'stale'), /409/);
  await vb('tasks', 'cancel', second.job.id, 'operator canceled');
  await assert.rejects(second.renew(), /409/);
  assert.equal(await next(signal()), null);
});
