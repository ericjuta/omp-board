import assert from 'node:assert/strict';
import { test } from 'node:test';
import { command, endpoint, localURL, runBoard, sessionProfile } from '../src/board.ts';

test('sessions in arbitrary projects share the default endpoint; explicit plugin override wins', () => {
  assert.equal(endpoint({}), localURL);
  assert.equal(endpoint({ BOARD_URL: 'https://host.tail.ts.net/api/board/' }), 'https://host.tail.ts.net/api/board');
  assert.equal(endpoint({ BOARD_URL: 'not a board', OMP_BOARD_URL: localURL }), localURL);
});

test('never fall back to a cloud board, send to a bare host or echo a secret in a rejected URL', () => {
  for (const url of ['', 'http://127.0.0.1:4100', 'https://api.vercel.com/api/board', 'https://host.ts.net.evil.test/api/board', 'http://host.ts.net/api/board', 'https://host.ts.net/api/board?secret', 'http://u:secret@localhost/api/board']) {
    assert.throws(() => endpoint({ BOARD_URL: url }), error => error instanceof Error && !error.message.includes('secret'));
  }
});

test('profile is stable per session, does not reveal the session id, and differs across sessions', () => {
  assert.match(sessionProfile('A'), /^omp-[0-9a-f]{16}$/);
  assert.equal(sessionProfile('A'), sessionProfile('A'));
  assert.notEqual(sessionProfile('A'), sessionProfile('B'));
  assert.throws(() => sessionProfile(''));
});

test('reads are bounded, posts are stdin-only and explicitly disable upstream sync', () => {
  assert.deepEqual(command({ action:'read', channel:'omp/p' }), ['read', 'omp/p', '--limit', '20']);
  assert.deepEqual(command({ action:'post', channel:'42', text:'--attach /some/file\n literal text' }), ['post','42','--no-sync','--file','-']);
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
