// Started in a fresh process by scripts/smoke.sh. Import the OMP runtime, not the plugin.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, SessionManager } from '@oh-my-pi/pi-coding-agent';
import { initializeExtensions } from '@oh-my-pi/pi-coding-agent/modes/runtime-init';

const role = process.argv[2];
const handoff = process.argv[3];
const url = process.env.BOARD_URL;
assert((role === 'writer' || role === 'reader') && handoff && url, 'run via scripts/smoke.sh');
assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/api\/board$/);
assert(process.env.HOME?.startsWith('/tmp/omp-board-smoke.'), 'expected an isolated smoke home');
assert.equal(process.env.BOARD_TOKEN, undefined, 'exercise vb serve token-file discovery');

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
try {
  assert.deepEqual(extensionsResult.errors, [], 'OMP extension discovery reported errors');
  await initializeExtensions(session, {
    reportSendError: (action, error) => runtimeErrors.push({ action, error }),
    reportRuntimeError: error => runtimeErrors.push(error),
  });
  for (const name of ['omp-board', 'board', 'configure-factory-board', 'build-a-ui']) {
    const skill = session.skills.find(s => s.name === name);
    assert(skill, `OMP did not discover the linked ${name} skill`);
    assert.equal(skill.source, 'omp-plugins:user');
    assert.equal(realpathSync(skill.filePath), join(root, `skills/${name}/SKILL.md`));
  }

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
  assert(status.includes(url) && status.includes('vb serve'), `unexpected board status:\n${status}`);
  const identity = status.match(/^omp-[0-9a-f]{16}\b/)?.[0];
  assert(identity, `missing OMP session identity:\n${status}`);
  if (role === 'writer') {
    await call({ action: 'create', channel });
    const thread = await call({ action: 'post', channel, text: message });
    assert.match(thread, /^[1-9]\d*$/, 'expected a new thread ID');
    // Pass only addressing metadata, not messages or credentials, to the second host.
    writeFileSync(handoff, JSON.stringify({ thread, writerIdentity: identity }));
  } else {
    const { thread, writerIdentity } = JSON.parse(readFileSync(handoff, 'utf8'));
    assert.notEqual(identity, writerIdentity, 'hosts should have distinct board identities');
    const channels = await call({ action: 'channels' });
    assert(channels.includes(channel), `writer's channel missing:\n${channels}`);
    const messages = await call({ action: 'read', channel });
    assert(messages.includes(message) && messages.includes(writerIdentity), `writer's handoff missing:\n${messages}`);
    await call({ action: 'post', channel: thread, text: reply });
    const threadContents = await call({ action: 'read', channel: thread });
    assert(threadContents.includes(reply) && threadContents.includes(identity), `reader's reply missing:\n${threadContents}`);
  }
  console.log(`smoke: ${role} discovered the board skill and executed the board tool`);
} finally {
  await session.dispose();
}
assert.deepEqual(runtimeErrors, [], 'OMP extension runtime reported errors');
