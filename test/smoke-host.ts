// Started in a fresh process by scripts/smoke.sh. Import the OMP runtime, not the plugin.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, SessionManager } from '@oh-my-pi/pi-coding-agent';
import type { ExtensionUIContext } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import { initializeExtensions } from '@oh-my-pi/pi-coding-agent/modes/runtime-init';

const [, , role, handoff, url] = process.argv;
assert((role === 'writer' || role === 'reader') && handoff && url, 'run via scripts/smoke.sh');
assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board$/);
assert(process.env.HOME?.startsWith('/tmp/omp-board-smoke.'), 'expected an isolated smoke home');
for (const key of ['OMP_BOARD_URL', 'BOARD_URL', 'BOARD_TOKEN']) {
  assert.equal(process.env[key], undefined, `expected saved routing and vb serve token-file discovery, not ${key}`);
}

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const cwd = process.cwd();
const noModelCalls = () => { throw new Error('model calls are forbidden in the smoke test'); };
const { session, extensionsResult } = await createAgentSession({
  cwd,
  sessionManager: SessionManager.inMemory(cwd),
  noContextFiles: true,
  cacheWarming: 'off',
  assertDispatchModel: noModelCalls,
  getApiKey: noModelCalls,
});

const runtimeErrors: unknown[] = [];
const notifications: { message: string; type?: 'info' | 'warning' | 'error' }[] = [];
const uiContext: Pick<ExtensionUIContext, 'notify' | 'setWidget'> = {
  // OMP's built-in autoresearch extension updates a widget on startup and shutdown.
  setWidget() {},
  notify(message, type) { notifications.push({ message, type }); },
};
try {
  assert.deepEqual(extensionsResult.errors, [], 'OMP extension discovery reported errors');
  await initializeExtensions(session, {
    uiContext: uiContext as ExtensionUIContext,
    reportSendError: (action, error) => runtimeErrors.push({ action, error }),
    reportRuntimeError: error => runtimeErrors.push(error),
  });
  for (const name of ['omp-board', 'board', 'board-consensus', 'configure-factory-board', 'build-a-ui', 'tern-board-agency']) {
    const skill = session.skills.find(s => s.name === name);
    assert(skill, `OMP did not discover the linked ${name} skill`);
    assert.equal(skill.source, 'omp-plugins:user');
    assert.equal(realpathSync(skill.filePath), join(root, `skills/${name}/SKILL.md`));
  }

  async function slash(command: string) {
    notifications.length = 0;
    assert.equal(await session.prompt(command), false, `${command} was not handled locally`);
    assert.equal(notifications.length, 1, `expected one notification from ${command}`);
    const { message, type } = notifications[0];
    assert.equal(type, 'info', `${command} failed: ${message}`);
    return message;
  }

  if (role === 'writer') {
    const confirmation = await slash(`/board connect ${url}`);
    assert(confirmation.includes(url), `unexpected connect confirmation:\n${confirmation}`);
  }

  function assertSavedStatus(status: string) {
    assert(status.includes(url) && /\bsaved\b/.test(status) && status.includes('vb serve'),
      `expected status from the saved board endpoint:\n${status}`);
  }
  assertSavedStatus(await slash('/board status'));

  // getToolByName returns the host adapter for the registered tool. Calling it
  // exercises the real handler with OMP's context, without starting a model turn.
  const name = 'board';
  async function call(params: Record<string, unknown>) {
    const info = session.getAllToolInfos().find(t => t.name === name);
    assert(info, `OMP did not discover ${name}`);
    assert.equal(info.sourceInfo.source, 'extension');
    assert.equal(realpathSync(info.sourceInfo.path), join(root, 'index.ts'));
    const tool = session.getToolByName(name);
    assert(tool, `OMP did not expose a callable ${name}`);
    const result = await tool.execute(randomUUID(), params, AbortSignal.timeout(10_000));
    assert.equal(result.content.length, 1, 'expected one board tool text result');
    const item = result.content[0];
    assert(item?.type === 'text', 'board tool did not return text');
    return item.text;
  }

  const channel = 'omp/smoke';
  const message = 'OMP smoke writer: shared board handoff';
  const reply = 'OMP smoke reader: handoff received';
  const status = await call({ action: 'status' });
  assertSavedStatus(status);
  const identity = status.match(/^omp-[0-9a-f]{16}\b/m)?.[0];
  assert(identity, `missing OMP session identity:\n${status}`);
  if (role === 'writer') {
    await call({ action: 'create', channel });
    const thread = (await call({ action: 'post', channel, text: message })).match(/^#([1-9]\d*) posted as a new thread/)?.[1];
    assert(thread, 'expected a new thread ID');
    // Pass only addressing metadata, not messages or credentials, to the second host.
    const review = JSON.parse(await call({ action: 'task_create', channel, text: 'OMP smoke task', labels: ['step=review'] }));
    assert.equal(review.task.state, 'ready');
    writeFileSync(handoff, JSON.stringify({ thread, writerIdentity: identity, taskId: review.task.id }));
  } else {
    const { thread, writerIdentity, taskId } = JSON.parse(readFileSync(handoff, 'utf8'));
    assert.notEqual(identity, writerIdentity, 'hosts should have distinct board identities');
    const channels = await call({ action: 'channels' });
    assert(channels.includes(channel), `writer's channel missing:\n${channels}`);
    const messages = await call({ action: 'read', channel });
    assert(messages.includes(message) && messages.includes(writerIdentity), `writer's handoff missing:\n${messages}`);
    await call({ action: 'post', channel: thread, text: reply });
    const threadContents = await call({ action: 'read', channel: thread });
    assert(threadContents.includes(reply) && threadContents.includes(identity), `reader's reply missing:\n${threadContents}`);
    // The reader is given the queue, not the task ID: it finds and leases the work itself.
    const claimed = JSON.parse(await call({ action: 'task_claim', channel, label: 'step=review', waitSeconds: 2 }));
    assert.equal(claimed.task.id, taskId, 'reader should lease the writer\'s ready task');
    assert.equal(claimed.task.holder, identity, 'lease should belong to the reader');
    const done = JSON.parse(await call({ action: 'task_complete', taskId, result: 'smoke verified', verification: { tier: 'process', how: 'the smoke host read the board back' } }));
    assert.equal(done.task.state, 'completed');
  }
  console.log(`smoke: ${role} discovered the board skill and executed the board tool`);
} finally {
  await session.dispose();
}
assert.deepEqual(runtimeErrors, [], 'OMP extension runtime reported errors');
