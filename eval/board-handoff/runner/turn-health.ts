/** Metadata only: no prompt, arguments, provider payload, or credentials. */
export interface TurnBoundary {
  stopReason: string;
  streamedToolStarts: number;
  streamedToolEnds: number;
  finalToolCalls: number;
}

export function turnFailure(boundary: TurnBoundary | undefined, timedOut: boolean): string | undefined {
  if (timedOut) return 'session_timeout';
  if (!boundary) return 'missing_assistant_response';
  const { stopReason, finalToolCalls, streamedToolStarts, streamedToolEnds } = boundary;
  if (stopReason === 'toolUse' && finalToolCalls === 0) {
    if (streamedToolEnds > 0) return 'tool_call_missing_at_message_end';
    if (streamedToolStarts > 0) return 'tool_call_stream_not_finalized';
    return 'tool_use_without_observed_call';
  }
  return stopReason === 'stop' ? undefined : `unexpected_stop:${stopReason}`;
}
