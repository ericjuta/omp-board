import assert from 'node:assert/strict';
import { test  } from '@effect/vitest';
import { turnFailure } from '../board-handoff/runner/turn-health.ts';

test('final toolUse is an infrastructure error, classified at the observed SDK boundary', () => {
  const empty = { stopReason: 'toolUse', streamedToolStarts: 0, streamedToolEnds: 0, finalToolCalls: 0 };
  assert.equal(turnFailure(empty, false), 'tool_use_without_observed_call');
  assert.equal(turnFailure({ ...empty, streamedToolStarts: 1 }, false), 'tool_call_stream_not_finalized');
  assert.equal(turnFailure({ ...empty, streamedToolStarts: 1, streamedToolEnds: 1 }, false), 'tool_call_missing_at_message_end');
  assert.equal(turnFailure({ ...empty, finalToolCalls: 1 }, false), 'unexpected_stop:toolUse');
  assert.equal(turnFailure({ ...empty, stopReason: 'stop' }, false), undefined);
  assert.equal(turnFailure({ ...empty, stopReason: 'stop' }, true), 'session_timeout');
  assert.equal(turnFailure(undefined, false), 'missing_assistant_response');
});
