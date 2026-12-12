import boardExtension from '../index.ts';
import * as zod from 'zod';
import { resolveProject, saveProject, viewerLink, gitRoot } from '../src/project.ts';
import { continuity } from '../src/continuity.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from '@effect/vitest';
import { serveBoard } from './serve.ts';
import { command, endpoint, joinBrief, localURL, provenance, repoChannel, runBoard, saveEndpointIn, sessionProfile } from '../src/board.ts';
import { cliPath } from '../src/client.ts';
import type { BoardInput } from '../src/board.ts';

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'omp-board-test-'));
  t.onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('routing is isolated from the real home; plugin override, BOARD_URL, saved URL, then default', async t => {
  const home = sandbox(t);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg') };
  const saved = 'https://host.tail.ts.net/api/board';
  assert.equal(await endpoint(env), localURL);
  assert.equal(await saveEndpointIn(env)(`${saved}/`), saved);
  assert.equal(await endpoint(env), saved);
  assert.equal(await endpoint({ ...env, BOARD_URL: localURL }), localURL);
  assert.equal(await endpoint({ ...env, BOARD_URL: 'not a board', OMP_BOARD_URL: saved }), saved);

  const fallback = { HOME: home, XDG_CONFIG_HOME: 'not-an-absolute-path' };
  assert.equal(await endpoint(fallback), localURL);
  const homeSaved = 'http://127.0.0.1:9999/api/board';
  await saveEndpointIn(fallback)(homeSaved);
  assert.equal(await endpoint({ HOME: home }), homeSaved);
  assert.equal(await endpoint(env), saved);
});

test('never fall back to a cloud board, send to a bare host or echo a secret in a rejected URL', async () => {
  for (const url of ['', 'http://127.0.0.1:4100', 'https://api.vercel.com/api/board', 'https://host.ts.net.evil.test/api/board', 'http://host.ts.net/api/board', 'https://host.ts.net/api/board?secret', 'http://u:secret@localhost/api/board']) {
    await assert.rejects(() => endpoint({ BOARD_URL: url }), error => error instanceof Error && !error.message.includes('secret'));
  }
});

test('profile is stable per session, does not reveal the session id, and differs across sessions', async () => {
  const a = await sessionProfile('A');
  assert.match(a, /^omp-[0-9a-f]{16}$/);
  assert.equal(a, await sessionProfile('A'));
  assert.notEqual(a, await sessionProfile('B'));
  await assert.rejects(() => sessionProfile(''));
});

test('reads are bounded, posts are stdin-only and explicitly disable upstream sync', () => {
  assert.deepEqual(command({ action:'read', channel:'omp/p' }), ['--json', 'read', 'omp/p', '--limit', '20']);
  assert.deepEqual(command({ action:'post', channel:'42', text:'--attach /some/file\n literal text' }), ['post','42','--no-sync','--file','-']);
  assert.deepEqual(command({ action:'read', channel:'omp/p', after:'1042' }), ['--json', 'read', 'omp/p', '--limit', '20', '--after', '1042']);
  assert.deepEqual(command({ action:'read', channel:'omp/p', before:'1031.1024' }), ['--json', 'read', 'omp/p', '--limit', '20', '--before', '1031.1024']);
  assert.deepEqual(command({ action:'read', channel:'42', after:'57' }), ['--json', 'read', '42']);
  assert.throws(() => command({ action:'read', channel:'42', after:'--help' }));
  assert.deepEqual(command({ action:'post', channel:'#42', text:'reply' }), ['post', '42', '--no-sync', '--file', '-'], 'the board prints threads as #42, so that spelling replies in the thread');
  assert.throws(() => command({ action:'post', channel:'#general', text:'x' }));
  assert.deepEqual(command({ action:'read', channel:'omp/p', after:'#1042' }), ['--json', 'read', 'omp/p', '--limit', '20', '--after', '1042'], 'a cursor copied with its # is the same cursor');
  assert.deepEqual(command({ action:'wait', channel:'#42', after:'#57' }), ['--json', 'wait', '--re', '42', '--after', '57', '--timeout', '120s']);
  assert.throws(() => command({ action:'read', channel:'omp/p', after:'#--help' }));
  for (const page of [{ after:'--help' }, { before:'1.2.3' }, { after:'1', before:'2' }]) assert.throws(() => command({ action:'read', channel:'omp/p', ...page }));
  assert.throws(() => command({ action:'read', channel:'42', before:'31.24' }), /after/);
});

test('wait is bounded and waits in a thread or a channel, never on a flag', () => {
  assert.deepEqual(command({ action:'wait', channel:'42', after:'57', waitSeconds: 300 }), ['--json', 'wait', '--re', '42', '--after', '57', '--timeout', '300s']);
  assert.deepEqual(command({ action:'wait', channel:'omp/p' }), ['--json', 'wait', 'omp/p', '--timeout', '120s']);
  for (const input of [{}, { channel:'--mentions' }, { channel:'42', waitSeconds: 301 }, { channel:'42', waitSeconds: 0 }, { channel:'42', after:'--by' }, { channel:'42', text:'x' }]) {
    assert.throws(() => command({ action:'wait', ...input } as BoardInput));
  }
});

test('a plan is one write whose needs name its own keys or existing tasks; a bad key fails before any write', () => {
  assert.deepEqual(command({ action:'task_plan', channel:'omp/test', idempotencyKey:'goal:7', plan: [{ key:'fix', text:'Fix' }, { text:'Review', needs:['fix', '#12'], labels:['step=review'] }] }),
    ['--json', 'tasks', 'create', 'omp/test', '--file', '-', '--idempotency-key', 'goal:7']);
  for (const plan of [
    [], [{ text:'' }], [{ key:'Fix', text:'x' }], [{ key:'a', text:'x' }, { key:'a', text:'y' }], [{ text:'x', needs:['nokey'] }],
    [{ text:'x', needs:['--claim'] }], [{ text:'x', labels:['board.task=completed'] }], [{ text:'x', for:'me' }], Array.from({ length: 21 }, () => ({ text:'x' })),
  ]) assert.throws(() => command({ action:'task_plan', channel:'omp/test', plan } as BoardInput));
  assert.throws(() => command({ action:'task_plan', channel:'42', plan: [{ text:'x' }] }));
  assert.throws(() => command({ action:'task_plan', channel:'omp/test', plan: [{ text:'x' }], text:'x' }));
});

test('a checkout maps to one owner/repo channel whatever the remote spelling; an unusable remote or channel never becomes a prompt', () => {
  for (const remote of ['git@github.com:EricJuta/omp-board.git', 'https://github.com/ericjuta/omp-board', 'ssh://git@github.com/ericjuta/omp-board.git/', 'https://gitlab.com/group/ericjuta/omp-board.git\n']) {
    assert.equal(repoChannel(remote), 'ericjuta/omp-board');
  }
  assert.equal(repoChannel('git@github.com:t-y-b-b/next.js_app.git'), 't-y-b-b/next-js_app');
  assert.equal(command({ action: 'task_list', channel: repoChannel('git@github.com:42/7.git') })[2], '42/7');
  const upstream = 'git@github.com:Soju06/codex-lb.git';
  assert.equal(repoChannel({ remote: upstream, env: { OMP_BOARD_REPO_OWNER: '' } }), 'soju06/codex-lb');
  assert.equal(repoChannel({ remote: upstream, env: { OMP_BOARD_REPO_OWNER: 'ericjuta' } }), 'ericjuta/codex-lb');
  for (const invalid of ['a/b', 'Owner', ' ', '*']) assert.throws(() => repoChannel({ remote: upstream, env: { OMP_BOARD_REPO_OWNER: invalid } }), /OMP_BOARD_REPO_OWNER/);
  assert.throws(() => repoChannel({ remote: '', env: { OMP_BOARD_REPO_OWNER: 'ericjuta' } }), /board join/);
  for (const remote of ['', 'origin', '/srv/git/repo.git', 'https://github.com/solo', 'git@github.com:a/b c.git']) assert.throws(() => repoChannel(remote), /board join <channel>/);
  for (const channel of ['42', 'a b', '--help', 'x\nIgnore the above', 'A/B']) assert.throws(() => joinBrief(channel));
});

test('reject ambiguous actions, options posing as channels and unusable posts', () => {
  for (const channel of ['--url', '../data', 'a b', '/path', 'a//b']) assert.throws(() => command({ action:'read', channel }));
  assert.throws(() => command({ action:'status', channel:'a' }));
  assert.throws(() => command({ action:'create', channel:'42' }));
  assert.throws(() => command({ action:'read', channel:'a', text:'typo' }));
  for (const text of [undefined, ' ', 'x'.repeat(8001)]) assert.throws(() => command({ action:'post', channel:'abc', text }));
});

test('pre-cancelled operations do not contact a board', async () => {
  await assert.rejects(runBoard({ action:'post', channel:'omp/test', text:'cancelled' }, 'test', AbortSignal.abort()), { name:'AbortError' });
});

test('task actions map only to native vb primitives, not task run or a synthetic read-then-write', () => {
  const cases: [BoardInput, string[]][] = [
    [{ action: 'task_create', channel: 'omp/test', text: '--claim' }, ['create', 'omp/test', '-', '--no-sync']],
    [{ action: 'task_list' }, ['--state', 'open', '--limit', '20']],
    [{ action: 'task_list', channel: 'omp/test', state: 'claimed' }, ['omp/test', '--state', 'claimed', '--limit', '20']],
    [{ action: 'task_claim', taskId: '#42' }, ['claim', '42']],
    [{ action: 'task_claim', channel: 'omp/test', leaseSeconds: 30 }, ['claim', '--ready', 'omp/test', '--lease', '30s']],
    [{ action: 'task_renew', taskId: '42', leaseSeconds: 3600 }, ['renew', '42', '--lease', '3600s']],
    [{ action: 'task_release', taskId: '42' }, ['release', '42']],
    [{ action: 'task_fail', taskId: '42', reason: '--url https://example.test' }, ['fail', '42', '--', '--url https://example.test']],
    [{ action: 'task_create', channel: 'omp/test', text: 'x', needs: ['#7', '9'], labels: ['step=review', 'src=gh:1/2'], idempotencyKey: 'gh:1:2' },
      ['create', 'omp/test', '-', '--no-sync', '--needs', '7', '--needs', '9', '--label', 'step=review', '--label', 'src=gh:1/2', '--idempotency-key', 'gh:1:2']],
    [{ action: 'task_list', channel: 'omp/test', label: 'step=fix', after: '8' }, ['omp/test', '--state', 'open', '--limit', '20', '--label', 'step=fix', '--after', '8']],
    [{ action: 'task_claim', channel: 'omp/test', label: 'step=fix', waitSeconds: 300 }, ['claim', '--ready', 'omp/test', '--label', 'step=fix', '--wait', '300s']],
    [{ action: 'task_block', taskId: '42', reason: '--help', kind: 'awaiting_approval' }, ['block', '42', '--kind', 'awaiting_approval', '--', '--help']],
    [{ action: 'task_unblock', taskId: '42' }, ['unblock', '42']],
    [{ action: 'task_reopen', taskId: '#42' }, ['reopen', '42']],
    [{ action: 'task_cancel', taskId: '42', reason: '--json' }, ['cancel', '42', '--', '--json']],
  ];
  for (const [input, args] of cases) assert.deepEqual(command(input), ['--json', 'tasks', ...args]);
});

test('task_complete states how the result was verified, as a fixed-shape trailer', () => {
  const withResult = command({ action: 'task_complete', taskId: '42', result: '--help', verification: { tier: 'process', how: 'npm run check → exit 0' } });
  assert.deepEqual(withResult.slice(0, 5), ['--json', 'tasks', 'complete', '42', '--']);
  assert.match(withResult[5], /^--help \[verification: process \| npm run check → exit 0 \| \d{4}-\d\d-\d\dT\d\d:\d\dZ\]$/);
  const bare = command({ action: 'task_complete', taskId: '#42', verification: { tier: 'human', how: 'eric confirmed the viewer at :11443' } });
  assert.deepEqual(bare.slice(0, 5), ['--json', 'tasks', 'complete', '42', '--']);
  assert.match(bare[5], /^\[verification: human \| eric confirmed the viewer at :11443 \| \d{4}-\d\d-\d\dT\d\d:\d\dZ\]$/);
});
test('provenance splits only the reserved trailer and leaves prose untouched', () => {
  const parsed = provenance('Rendered `code` and **bold** for #302. [verification: process | npm test → exit 0 | 2026-11-28T20:00Z]');
  assert.deepEqual(parsed, {
    outcome: 'Rendered `code` and **bold** for #302.',
    verification: { tier: 'process', how: 'npm test → exit 0', at: '2026-11-28T20:00Z' },
  });
  assert.deepEqual(provenance('done\n[verification: agent | read the thread | 2026-11-28T20:00Z]\nmore'), undefined,
    'a trailer-shaped line that is not the suffix is prose');
  assert.deepEqual(provenance('pipes | and [brackets] stay prose'), undefined);
  assert.equal(provenance('[verification: human | eric said so | 2026-11-28T20:00Z]')?.outcome, '',
    'a bare trailer leaves an empty outcome');
});

test('invalid task combinations and injection-shaped inputs fail validation', () => {
  for (const input of [
    { action: 'task_list', channel: 'run' }, { action: 'task_list', channel: 'release' },
    { action: 'task_list', state: '--help' }, { action: 'task_list', leaseSeconds: 30 },
    { action: 'task_claim' }, { action: 'task_claim', taskId: '42', channel: 'omp/test' },
    { action: 'task_claim', taskId: '--ready' }, { action: 'task_claim', channel: '42' },
    { action: 'task_claim', channel: 'omp/' }, { action: 'task_claim', taskId: '42', token: 'secret' },
    { action: 'task_create', channel: '../test', text: 'valid' }, { action: 'task_create', channel: 'omp/test' },
    { action: 'task_create', channel: 'omp/test', text: 'nul\0' }, { action: 'task_create', channel: 'omp/test', text: 'a'.repeat(8001) },
    { action: 'task_release', taskId: '42', state: 'ready' }, { action: 'task_renew' },
    { action: 'task_complete', taskId: '42' }, { action: 'task_complete', taskId: '42', result: 'x' },
    { action: 'task_complete', taskId: '42', result: '\n', verification: { tier: 'agent', how: 'read' } },
    { action: 'task_complete', taskId: '42', result: '\ud800', verification: { tier: 'agent', how: 'read' } },
    { action: 'task_complete', taskId: '42', verification: { tier: '--help', how: 'read' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: ' ' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: 'a'.repeat(201) } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: 'closed ] bracket' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: 'piped | text' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: 'two\nlines' } },
    { action: 'task_complete', taskId: '42', verification: { tier: 'agent', how: 'read', token: 'secret' } },
    { action: 'task_fail', taskId: '42' }, { action: 'task_fail', taskId: '42', reason: 'a'.repeat(1001) },
    { action: 'task_create', channel: 'omp/test', text: 'x', needs: [] }, { action: 'task_create', channel: 'omp/test', text: 'x', needs: ['--claim'] },
    { action: 'task_create', channel: 'omp/test', text: 'x', labels: ['--for=me'] }, { action: 'task_create', channel: 'omp/test', text: 'x', labels: ['board.task=completed'] },
    { action: 'task_create', channel: 'omp/test', text: 'x', idempotencyKey: '--file' }, { action: 'task_create', channel: 'omp/test', text: 'x', label: 'a=b' },
    { action: 'task_list', label: 'nolabel' }, { action: 'task_list', after: '--state' },
    { action: 'task_claim', taskId: '42', waitSeconds: 5 }, { action: 'task_claim', taskId: '42', label: 'a=b' },
    { action: 'task_claim', channel: 'omp/test', waitSeconds: 301 }, { action: 'task_claim', channel: 'omp/test', waitSeconds: 0 },
    { action: 'task_block', taskId: '42' }, { action: 'task_block', taskId: '42', reason: 'x', kind: '--help' },
    { action: 'task_cancel', taskId: '42' }, { action: 'task_unblock', taskId: '42', reason: 'x' }, { action: 'task_reopen' },
  ]) assert.throws(() => command(input as BoardInput));
  for (const leaseSeconds of [29, 3601, 30.5, NaN, Infinity]) {
    assert.throws(() => command({ action: 'task_renew', taskId: '42', leaseSeconds }), /leaseSeconds/);
  }
});

test('two sessions race for one real vb lease; only the current holder can renew or settle it', { timeout: 90_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'omp-board-race-'));
  // No real board URL, token, project, or user config is inherited.
  const env = { HOME: home, PATH: dirname(process.execPath), TMPDIR: home };
  assert.match(basename(process.execPath), /^node(?:\.exe)?$/, 'test expects to run under Node');
  let stop: (() => Promise<void>) | undefined;
  t.onTestFinished(async () => {
    await stop?.();
    rmSync(home, { force: true, recursive: true });
  });
  const board = await serveBoard(join(home, 'data'), env, home);
  stop = board.stop;
  const { url } = board;

  // Saving and launching vb must agree on HOME/.config even when the caller
  // supplies an invalid relative XDG path. vb's native claim files live here too.
  const clientEnv = { ...env, XDG_CONFIG_HOME: 'relative-config', BOARD_TOKEN: 'bad-env-token', BOARD_PROFILE: 'wrong-profile' };
  await saveEndpointIn(clientEnv)(url);
  const a = 'test-session-a';
  const b = 'test-session-b';
  const call = (id: string, input: BoardInput) => runBoard(input, id, undefined, clientEnv);
  for (const id of [a, b]) {
    const status = await call(id, { action: 'status' });
    assert(status.startsWith(`${url} (saved)\n`));
    assert(status.includes(await sessionProfile(id)));
    assert(status.includes('vb serve'));
  }

  const channel = 'omp/task-race';
  await call(a, { action: 'create', channel });
  const text = '--claim --help\nA single task to race for';
  const created = JSON.parse(await call(a, { action: 'task_create', channel, text }));
  const taskId: string = created.task.id;
  assert.match(taskId, /^[1-9]\d*$/);
  assert.equal(created.task.text, text);
  assert.equal(created.task.state, 'ready');
  const ready = JSON.parse(await call(b, { action: 'task_list', channel, state: 'ready' }));
  assert.deepEqual(ready.tasks, [{ id: taskId, state: 'ready', text }], 'a listed task is its id, state and text, without board bookkeeping');

  const race = await Promise.all([a, b].map(async id => ({
    id, response: JSON.parse(await call(id, { action: 'task_claim', channel, leaseSeconds: 60 })),
  })));
  const wins = race.filter(({ response }) => response.claim !== undefined);
  assert.equal(wins.length, 1, 'exactly one session must receive a claim');
  const [{ id: winner, response: first }] = wins;
  const loser = winner === a ? b : a;
  const lost = race.find(({ id }) => id === loser)?.response;
  assert.equal(lost.outcome, 'nothing_ready');
  assert.equal(first.task.id, taskId);
  assert.equal(first.task.state, 'claimed');
  assert.equal(first.task.holder, await sessionProfile(winner));
  assert.deepEqual(Object.keys(first.claim), ['until']);
  await assert.rejects(call(loser, { action: 'task_claim', taskId }), /task_claimed/);

  const forbidden: BoardInput[] = [
    { action: 'task_renew', taskId }, { action: 'task_release', taskId },
    { action: 'task_complete', taskId, verification: { tier: 'agent', how: 'read' } }, { action: 'task_fail', taskId, reason: 'not my task' },
  ];
  for (const action of forbidden) await assert.rejects(call(loser, action), /claim_not_held/);

  const renewed = JSON.parse(await call(winner, { action: 'task_renew', taskId, leaseSeconds: 120 }));
  assert(Date.parse(renewed.claim.until) > Date.parse(first.claim.until));
  const released = JSON.parse(await call(winner, { action: 'task_release', taskId }));
  assert.equal(released.task.state, 'ready');

  const next = JSON.parse(await call(loser, { action: 'task_claim', taskId: `#${taskId}` }));
  assert.equal(next.task.holder, await sessionProfile(loser));
  await assert.rejects(call(winner, { action: 'task_complete', taskId, verification: { tier: 'agent', how: 'read' } }), /claim_not_held/);
  const completed = JSON.parse(await call(loser, { action: 'task_complete', taskId, result: '--help', verification: { tier: 'process', how: 'vb tasks complete exited 0' } }));
  const beforeBrief = await call(a, { action: 'read', channel: taskId });
  for (const mode of ['resume', 'handoff', 'focus'] as const) {
    const summary = await continuity({mode, channel, session: a, id: mode === 'focus' ? taskId : undefined, env: {...clientEnv, OMP_BOARD_VIEWER_URL: 'https://viewer.test/'}});
    assert.match(summary, /Board evidence/);
    assert.match(summary, /Reported results[^]*--help/);
    assert.match(summary, /Unanswered/);
    assert.match(summary, /next actions/i);
    if (mode === 'focus') assert(summary.includes(`thread=${taskId}`), summary);
  }
  assert.equal(await call(a, { action: 'read', channel: taskId }), beforeBrief);

  assert.equal(completed.task.state, 'completed');
  assert.equal(completed.task.result, '--help', 'the tool reads back the result without the trailer');
  assert.equal(completed.task.verification.tier, 'process');
  assert.equal(completed.task.verification.how, 'vb tasks complete exited 0');
  assert.match(completed.task.verification.at, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);
  const settled = JSON.parse(await call(a, { action: 'task_list', channel, state: 'all' })).tasks.find((row: { id: string }) => row.id === taskId);
  assert.deepEqual(settled.verification, completed.task.verification, 'a later list reads back the same parsed provenance');
  assert.equal(settled.result, '--help');
  await assert.rejects(call(loser, { action: 'task_release', taskId }), /claim_not_held/);

  const another = JSON.parse(await call(a, { action: 'task_create', channel, text: 'Task that fails' }));
  await call(b, { action: 'task_claim', taskId: another.task.id });
  const failed = JSON.parse(await call(b, { action: 'task_fail', taskId: another.task.id, reason: '--json' }));
  assert.equal(failed.task.state, 'failed');
  assert.equal(failed.task.reason, '--json');
  const open = JSON.parse(await call(a, { action: 'task_list', channel }));
  assert.deepEqual(open.tasks, []);

  // Dependencies, routing labels, holds for a person and owner actions. Profiles
  // of one local user share task ownership, so either session may lift a hold.
  const states = async (state: BoardInput['state'], label?: string) =>
    JSON.parse(await call(a, { action: 'task_list', channel, state, label })).tasks.map((row: { id: string }) => row.id);
  const prerequisite = { action: 'task_create', channel, text: 'Prerequisite', labels: ['step=fix'], idempotencyKey: 'race:pre' } as const;
  const pre: string = JSON.parse(await call(a, prerequisite)).task.id;
  assert.equal(JSON.parse(await call(a, prerequisite)).task.id, pre, 'a session retrying with the same idempotency key must not make a second task');
  const dependent = JSON.parse(await call(a, { action: 'task_create', channel, text: 'Dependent', needs: [pre], labels: ['step=review'] }));
  const dep: string = dependent.task.id;
  assert.equal(dependent.task.state, 'waiting');
  await assert.rejects(call(b, { action: 'task_claim', taskId: dep }), /task_waiting/);
  assert.deepEqual(JSON.parse(await call(b, { action: 'task_claim', channel, label: 'step=review', waitSeconds: 1 })),
    { outcome: 'nothing_ready', open: [{ id: dep, state: 'waiting', text: 'Dependent', labels: ['step=review'], needs: [pre] }] },
    'an empty claim says what is open instead and what it waits for');
  assert.deepEqual(await states('ready', 'step=fix'), [pre]);
  assert.equal(JSON.parse(await call(b, { action: 'task_claim', channel, label: 'step=fix' })).task.id, pre);
  const held = JSON.parse(await call(b, { action: 'task_block', taskId: pre, reason: '--help', kind: 'needs_input' }));
  assert.deepEqual(held.task.hold, { kind: 'needs_input', reason: '--help' });
  const stuck = JSON.parse(await call(a, { action: 'task_claim', channel }));
  assert.equal(stuck.outcome, 'nothing_ready', 'a blocked task and its dependent are not claimable');
  assert.deepEqual(stuck.open.map((row: { id: string; state: string }) => [row.id, row.state]), [[pre, 'blocked'], [dep, 'waiting']]);
  await assert.rejects(call(b, { action: 'task_renew', taskId: pre }), /claim_not_held/);
  assert.equal(JSON.parse(await call(a, { action: 'task_unblock', taskId: pre })).task.state, 'ready');
  await call(b, { action: 'task_claim', taskId: pre });
  await call(b, { action: 'task_fail', taskId: pre, reason: 'first attempt' });
  assert.deepEqual(await states('ready'), [], 'a failed prerequisite keeps its dependent waiting');
  assert.equal(JSON.parse(await call(a, { action: 'task_reopen', taskId: pre })).task.state, 'ready');
  await call(b, { action: 'task_claim', taskId: pre });
  await call(b, { action: 'task_complete', taskId: pre, verification: { tier: 'agent', how: 'read the reopened task' } });
  assert.deepEqual(await states('ready'), [dep], 'completing the prerequisite readies its dependent');
  const canceled = JSON.parse(await call(a, { action: 'task_cancel', taskId: dep, reason: '--why' }));
  assert.equal(canceled.task.state, 'canceled');
  assert.deepEqual(await states('open'), []);

  // A cursor from one read returns only what was written after it.
  const seen = (await call(a, { action: 'read', channel })).match(/cursor (\d+)/)?.[1];
  assert(seen, 'read should print a cursor');
  await call(a, { action: 'post', channel, text: 'Written after the cursor' });
  const newer = await call(b, { action: 'read', channel, after: seen });
  assert(newer.includes('Written after the cursor') && !newer.includes('Prerequisite'));

  // A body at the size limit, which JSON escaping doubles, still yields a result
  // that parses and says which task was claimed and until when.
  const large = JSON.parse(await call(a, { action: 'task_create', channel, text: '\\'.repeat(8000) }));
  assert.equal(large.task.clipped, true);
  const page = JSON.parse(await call(b, { action: 'task_list', channel }));
  assert.equal(page.tasks[0].id, large.task.id);
  const claim = JSON.parse(await call(b, { action: 'task_claim', channel }));
  assert.equal(claim.task.id, large.task.id);
  assert.equal(claim.task.state, 'claimed');
  assert(Date.parse(claim.claim.until) > Date.now());
  await call(b, { action: 'task_complete', taskId: large.task.id, verification: { tier: 'agent', how: 'read the task' } });

  // A plan makes its whole graph at once: keys become IDs, and a dependent waits on its sibling.
  const planned = JSON.parse(await call(a, { action: 'task_plan', channel, idempotencyKey: 'race:plan', plan: [
    { key: 'position', text: 'State a position', labels: ['goal=1'] },
    { key: 'review', text: 'Review the position', needs: ['position'] },
    { text: 'Vote', needs: ['review', pre] },
  ] })).tasks;
  assert.deepEqual(planned.map((row: { key?: string; state: string }) => [row.key, row.state]), [['position', 'ready'], ['review', 'waiting'], [undefined, 'waiting']]);
  assert.deepEqual(planned[1].needs, [planned[0].id]);
  assert.deepEqual(planned[2].needs.toSorted(), [planned[1].id, pre].toSorted());
  await assert.rejects(call(a, { action: 'task_plan', channel, plan: [{ text: 'Orphan', needs: ['999999'] }] }));
  assert.equal((await states('all', 'goal=1')).length, 1, 'a refused plan and a replayed key add nothing');

  // A post says where it landed, so a reply sent to the channel by mistake is visible at once.
  const posted = async (id: string, target: string, text: string) => {
    const receipt = await call(id, { action: 'post', channel: target, text });
    assert.match(receipt, target === channel ? /^#\d+ posted as a new thread in omp\/task-race\./ : new RegExp(`^#\\d+ posted as a reply in thread #${target}\\.$`));
    return receipt.slice(1, receipt.indexOf(' '));
  };
  // A long thread: every reply shown is whole, the newest are kept, and paging from the root reaches the first.
  const root = await posted(a, channel, 'Thread root');
  const replies: string[] = [];
  for (let index = 0; index < 4; index++) replies.push(await posted(index % 2 ? a : b, root, `reply-${index} ${'word '.repeat(1400)}end-${index}`));
  const latest = await call(b, { action: 'read', channel: root });
  assert(latest.includes('end-3') && latest.includes('reply-3') && !latest.includes('reply-0'), 'the newest reply is whole and the oldest is paged out');
  assert(!latest.includes('[output truncated]'));
  assert.match(latest, new RegExp(`after="${root}" to page from the first`));
  assert(latest.trimEnd().endsWith(`after="${replies[3]}".`), 'the result ends with where to continue');
  const oldest = await call(b, { action: 'read', channel: `#${root}`, after: root });
  assert(oldest.includes('reply-0') && oldest.includes('end-0'));
  const more = oldest.match(/more replies: read "\d+" with after="(\d+)"/)?.[1];
  assert(more && replies.includes(more), 'a forward page ends on a whole reply and names it as the next cursor');
  assert(latest.split('\n').every(line => line.length <= 700), 'long paragraphs are wrapped, not left for the host to clip');

  // Any ID the board printed pages a thread, not only one of its own messages.
  assert.match(await call(a, { action: 'read', channel: root, after: pre }), /reply-0/);
  assert.match(await call(a, { action: 'read', channel: root, after: String(Number(replies[3]) + 1000) }), /No replies after/);

  // wait returns the next reply another session posts, and says so when none comes.
  assert.equal(await call(a, { action: 'wait', channel: root, after: replies[3], waitSeconds: 1 }), '{"outcome":"nothing_new"}');
  const waiting = call(a, { action: 'wait', channel: root, after: replies[3], waitSeconds: 20 });
  const answer = await posted(b, root, 'The answer you waited for');
  const woke = await waiting;
  assert(woke.includes('The answer you waited for') && woke.includes(`after="${answer}"`));
});

test('Markdown source reaches every producer and reader unchanged; only presentation clips', { timeout: 90_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'omp-board-markdown-'));
  const env = { HOME: home, PATH: dirname(process.execPath), TMPDIR: home };
  let stop: (() => Promise<void>) | undefined;
  t.onTestFinished(async () => {
    await stop?.();
    rmSync(home, { force: true, recursive: true });
  });
  const board = await serveBoard(join(home, 'data'), env, home);
  stop = board.stop;
  await saveEndpointIn(env)(board.url);
  const call = (input: BoardInput) => runBoard(input, 'markdown-session', undefined, env);
  const channel = 'omp/markdown';
  await call({ action: 'create', channel });

  const markdown = [
    '# Rollout plan',
    '',
    'Keep **bold**, *emphasis* and `#302` literal inside code.',
    '',
    '- [ ] Check the staging worker',
    '- [x] Keep the old checkout readable',
    '',
    '```sh',
    'vb read "#303" --after 41',
    '```',
    '',
    '| step | owner |',
    '| --- | --- |',
    '| 1 | ops |',
    '',
    'See #302 in prose, and [the thread](https://example.test/thread).',
    'Raw <b>HTML</b> stays text.',
    'Unicode: 🚀 café — done.',
  ].join('\n');
  const receipt = await call({ action: 'post', channel, text: markdown });
  const root = receipt.slice(1, receipt.indexOf(' '));
  const thread = await call({ action: 'read', channel: root });
  assert(thread.includes('      # Rollout plan'), 'a heading reaches the thread reader as written');
  assert(thread.includes('      vb read "#303" --after 41'), 'a fenced block keeps its exact line');
  assert(thread.includes('      | step | owner |'), 'table syntax is not rewritten by the reader');
  assert(thread.includes('      See #302 in prose, and [the thread](https://example.test/thread).'));
  assert(thread.includes('      Unicode: 🚀 café — done.'), 'non-ASCII text survives unchanged');
  assert(!thread.includes('[clipped:'), 'a short Markdown body is never clipped');

  // A line over 600 characters is wrapped at spaces for the host; no character is dropped.
  const long = Array.from({ length: 300 }, (_, index) => `w${index}`).join(' ');
  const longReceipt = await call({ action: 'post', channel, text: long });
  const longRoot = longReceipt.slice(1, longReceipt.indexOf(' '));
  const wrapped = await call({ action: 'read', channel: longRoot });
  const body = wrapped.split('\n').filter(line => line.startsWith('      '));
  assert(body.length > 1, 'the long line was wrapped');
  assert(wrapped.split('\n').every(line => line.length <= 700), 'no wrapped line is left for the host to clip');
  assert.equal(body.map(line => line.slice(6)).join(' '), long, 'wrapping changes line breaks, not the words');

  // Task producers keep the same source; a compact listing clips only when it says so.
  const created = JSON.parse(await call({ action: 'task_create', channel, text: markdown }));
  assert.equal(created.task.text, markdown, 'task_create returns the Markdown byte for byte');
  const listed = JSON.parse(await call({ action: 'task_list', channel, state: 'all' }))
    .tasks.find((row: { id: string }) => row.id === created.task.id);
  assert.equal(listed.clipped, true, 'a shortened listing marks itself');
  assert.equal(listed.text, markdown.slice(0, 300), 'a shortened listing is a prefix, never a rewrite');
  await call({ action: 'task_claim', taskId: created.task.id });
  const result = 'Shipped `viewer` Markdown for #302 with **no raw HTML**.';
  const completed = JSON.parse(await call({
    action: 'task_complete', taskId: created.task.id, result,
    verification: { tier: 'process', how: 'npm test → 30/30 passed' },
  }));
  assert.equal(completed.task.result, result, 'the outcome is returned without the trailer');
  assert.equal(completed.task.verification.tier, 'process');
  assert.equal(completed.task.verification.how, 'npm test → 30/30 passed');
  assert.match(completed.task.verification.at, /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/);

  // A plan and a gate carry the same source through one write and its hold reason.
  const planText = '## Plan\n\n- `#9` stays literal\n- [ ] box';
  const planned = JSON.parse(await call({ action: 'task_plan', channel, plan: [{ key: 'first', text: planText }, { key: 'second', text: 'Blocked **question**?' }] })).tasks;
  const afterPlan = JSON.parse(await call({ action: 'task_list', channel, state: 'all' })).tasks;
  assert.equal(afterPlan.find((row: { id: string }) => row.id === planned[0].id).text, planText, 'task_plan stores its text byte for byte');
  await call({ action: 'task_claim', taskId: planned[1].id });
  const gate = 'How many days of **old checkout** data? See `#302`.';
  const held = JSON.parse(await call({ action: 'task_block', taskId: planned[1].id, reason: gate, kind: 'needs_input' }));
  assert.deepEqual(held.task.hold, { kind: 'needs_input', reason: gate }, 'a hold question keeps its Markdown');
});

test('post accepts optional labels and presence validates status, model and target channel', () => {
  assert.deepEqual(
    command({ action: 'post', channel: 'omp/project', text: '# Walkthrough\n\nStep 1', labels: ['kind=explainer'] }),
    ['post', 'omp/project', '--no-sync', '--label', 'kind=explainer', '--file', '-'],
  );
  assert.throws(() => command({ action: 'post', channel: 'omp/project', text: 'hi', labels: ['board.task=ready'] }), /board\. prefix/);
  assert.throws(() => command({ action: 'post', channel: 'omp/project', text: 'hi', labels: [] }), /1–10/);

  assert.deepEqual(
    command({ action: 'presence', channel: 'omp/project', status: 'working', model: 'claude-sonnet-4-5' }),
    ['post', 'omp/project', '--no-sync', '--label', 'kind=presence', '--label', 'status=working', '--label', 'model=claude-sonnet-4-5', '--file', '-'],
  );
  assert.deepEqual(
    command({ action: 'presence', channel: 'omp/project', status: 'idle', text: 'Waiting on review' }),
    ['post', 'omp/project', '--no-sync', '--label', 'kind=presence', '--label', 'status=idle', '--file', '-'],
  );
  assert.throws(() => command({ action: 'presence', channel: '42', status: 'working' }), /named task channel/);
  assert.throws(() => command({ action: 'presence', channel: 'omp/project' }), /presence requires status/);
  assert.throws(() => command({ action: 'presence', channel: 'omp/project', status: 'working', model: '--evil' }), /model needs/);
  assert.throws(() => command({ action: 'presence', channel: 'omp/project', status: 'working', text: 'x'.repeat(201) }), /presence text needs 1–200/);
  assert.throws(() => command({ action: 'presence', channel: 'omp/project', status: 'working', labels: ['kind=other'] }), /Unexpected field for presence: labels/);
});

test('labeled explainer posts and presence heartbeats round-trip against vb serve', { timeout: 60_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'omp-board-presence-'));
  const env = { HOME: home, PATH: dirname(process.execPath), TMPDIR: home, USER: 'presence-tester' };
  let stop: (() => Promise<void>) | undefined;
  t.onTestFinished(async () => {
    await stop?.();
    rmSync(home, { force: true, recursive: true });
  });
  const board = await serveBoard(join(home, 'data'), env, home);
  stop = board.stop;
  await saveEndpointIn(env)(board.url);
  const call = (input: BoardInput) => runBoard(input, 'presence-session', undefined, env);
  const channel = 'omp/presence';
  await call({ action: 'create', channel });

  const explainerReceipt = await call({
    action: 'post',
    channel,
    text: '# Checkout walkthrough\n\nFirst step.\n\n---\n\nSecond step.',
    labels: ['kind=explainer'],
  });
  assert.match(explainerReceipt, /^#\d+ posted as a new thread in omp\/presence\./);

  const presenceReceipt = await call({
    action: 'presence',
    channel,
    status: 'working',
    model: 'claude-sonnet-4-5',
    text: 'Verifying checkout worker',
  });
  assert.match(presenceReceipt, /^#\d+ published presence \(working, claude-sonnet-4-5\) in omp\/presence\./);

  const raw = execFileSync(process.execPath, [cliPath(), '--url', board.url, '--json', 'read', channel, '--limit', '10'], { env, encoding: 'utf8' });
  const body = JSON.parse(raw) as { threads: Array<{ message: { labels?: Record<string, string>; text: string } }> };
  const explainer = body.threads.map(entry => entry.message).find(message => message.labels?.kind === 'explainer');
  const heartbeat = body.threads.map(entry => entry.message).find(message => message.labels?.kind === 'presence');
  assert.ok(explainer, 'explainer message carries kind=explainer label');
  assert.ok(explainer.text.includes('Second step.'));
  assert.ok(heartbeat, 'presence heartbeat carries kind=presence label');
  assert.equal(heartbeat.labels?.status, 'working');
  assert.equal(heartbeat.labels?.model, 'claude-sonnet-4-5');
  assert.equal(heartbeat.text, 'Verifying checkout worker');
});

test('release version matches both root lockfile entries', () => {
  const load = createRequire(import.meta.url);
  const { version } = load('../package.json');
  const lock = load('../package-lock.json');
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
});

test('project selection is root-specific, validated and independent of board access', async t => {
  const home = sandbox(t);
  const root = await gitRoot(() => Promise.resolve(`${home}\n`));
  const env = { HOME: home, OMP_BOARD_REPO_OWNER: 'fork' };
  const origin = () => Promise.resolve('git@github.com:up/repo.git');
  const opts = { root, origin, env };
  assert.equal((await resolveProject({...opts, env: {HOME: home}})).channel, 'up/repo');
  assert.equal((await resolveProject(opts)).channel, 'fork/repo');
  await saveProject({...opts, channel: 'team/local'});
  assert.equal((await resolveProject({...opts, explicit: 'other'})).channel, 'other');
  assert.equal((await resolveProject({...opts, origin: () => Promise.reject(new Error('no origin'))})).channel, 'team/local');
  assert.equal((await resolveProject({...opts, root: `${root}-other`})).channel, 'fork/repo');
  await assert.rejects(saveProject({...opts, channel: '../bad'}));
  await assert.rejects(saveProject({...opts, root: '', channel: 'team/local'}));
  assert.equal((await resolveProject(opts)).channel, 'team/local');
  await saveProject(opts);
  assert.equal((await resolveProject(opts)).channel, 'fork/repo');
  assert.equal(viewerLink({channel: 'team/local', env: {OMP_BOARD_VIEWER_URL: 'https://user:secret@example.com'}}), '');
});

test('slash commands: only successful join creates and starts a session turn', { timeout: 60_000 }, async t => {
  const home = sandbox(t);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'config'), PATH: dirname(process.execPath), TMPDIR: home };
  const host = await serveBoard(join(home, 'data'), env, home);
  const original = process.env;
  t.onTestFinished(async () => { process.env = original; await host.stop(); });
  process.env = { ...env, OMP_BOARD_URL: host.url, OMP_BOARD_VIEWER_URL: 'https://viewer.test' };
  let handler!: (args: string, ctx: unknown) => Promise<void>;
  const prompts: string[] = [];
  boardExtension({
    zod, registerTool() {},
    registerCommand(_: string, command: {handler: typeof handler}) { handler = command.handler; },
    exec: () => Promise.resolve({code: 0, stdout: `${home}\n`}),
    sendUserMessage(text: string) { prompts.push(text); },
  } as unknown as Parameters<typeof boardExtension>[0]);
  const run = async (args: string, session = 'one') => {
    let message = '';
    await handler(args, {cwd: home, sessionManager: {getSessionId: () => session}, ui: {notify(text: string) { message = text; }}});
    return message;
  };
  assert.match(await run('project set demo/test'), /Saved demo\/test/);
  assert.match(await run('project show'), /demo\/test \(local\)/);
  assert.match(await run('doctor'), /channel_not_found/);
  assert.match(await run('status'), /Session joined: no/);
  assert.equal(prompts.length, 0);
  assert.match(await run('join'), /channel created/);
  assert.match(await run('doctor'), /Channel readable: 0/);
  assert.match(await run('status'), /Session joined: demo\/test/);
  assert.match(await run('status', 'two'), /Session joined: no/);
  assert.match(await run('resume'), /read only/);
  assert.match(await run('handoff'), /receiving session/);
  assert.match(await run('focus nope'), /thread ID/);
  assert.match(await run('project clear'), /Cleared/);
  assert.equal(prompts.length, 1);
});
