import type { Job } from './worker.ts';

export const endpoint = 'http://127.0.0.1:4100/api/board';
export const profile = 'omp-dispatcher';
export const label = { 'omp.dispatch': 'offline-v1' };
export const lease = 60;
export type Claim = { job: Job; until: number; renew(): Promise<number>; settle(action: 'complete' | 'fail' | 'release', note?: string): Promise<void> };

export function checkChannel(channel: string) {
  if (channel.length > 160 || !/^omp\/[a-zA-Z0-9][\w.-]*(\/[a-zA-Z0-9][\w.-]*)*$/.test(channel)) throw new Error('Set an exact omp/ queue channel.');
}

function expiry(value: unknown) {
  const until = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(until)) throw new Error('Invalid lease response.');
  return until;
}

// Only the supervisor talks to Board; no SDK discovery, redirects, or retries.
export function localBoard(channel: string, token: string, transport = fetch) {
  checkChannel(channel);
  if (!/^[!-~]{1,2048}$/.test(token)) throw new Error('Invalid local Board token.');
  async function call(path: string, body: object, external?: AbortSignal) {
    const deadline = AbortSignal.timeout(3000);
    const signal = external ? AbortSignal.any([external, deadline]) : deadline;
    const response = await transport(endpoint + path, {
      method: 'POST', body: JSON.stringify(body), signal, redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-board-profile': profile },
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`Board refused ${path.split('/').at(-1)} (${response.status}).`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 128 * 1024) throw new Error('Board response too large.');
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally { await reader.cancel(); }
  }
  return async (signal: AbortSignal): Promise<Claim | null> => {
    const answer = await call('/tasks/claim', { channel, label, lease }, signal);
    if (answer.task === null) return null;
    const { task, claim } = answer;
    if (typeof task?.id !== 'string' || !/^\d{1,16}$/.test(task.id) || typeof task.text !== 'string' ||
        !Number.isSafeInteger(claim?.epoch) || claim.epoch <= 0 || typeof claim.token !== 'string' || !claim.token || claim.token.length > 128) {
      throw new Error('Invalid claim response.');
    }
    const { id, text } = task;
    const proof = { epoch: claim.epoch, token: claim.token };
    return {
      job: { id, text }, until: expiry(claim.until),
      async renew() { return expiry((await call(`/tasks/${id}/renew`, { ...proof, lease })).until); },
      async settle(action, note) {
        await call(`/tasks/${id}/${action}`, { ...proof, ...(action === 'complete' ? { result: note } : action === 'fail' ? { reason: note } : {}) });
      },
    };
  };
}
