import { setTimeout as delay } from 'node:timers/promises';
import type { Claim } from './board.ts';
import { maxTaskBytes, runtimeMs, type Job, type Outcome } from './worker.ts';

const notes = { ok: 'Offline worker exited successfully.', failed: 'Offline worker failed.', timeout: 'Offline worker exceeded its runtime limit.' };

export async function dispatchOnce(
  claimNext: (signal: AbortSignal) => Promise<Claim | null>,
  run: (job: Job, signal: AbortSignal, timeout: number) => Promise<Outcome>,
  shutdown: AbortSignal,
  heartbeatMs = 5000,
): Promise<'idle' | 'released' | 'completed' | 'failed' | 'lost'> {
  shutdown.throwIfAborted();
  const claim = await claimNext(shutdown);
  if (!claim) return 'idle';
  const budget = Math.min(runtimeMs, claim.until - Date.now() - 5000);
  if (shutdown.aborted || budget <= 0) {
    await claim.settle('release');
    return 'released';
  }
  if (Buffer.byteLength(claim.job.text) > maxTaskBytes) {
    await claim.settle('fail', 'Task input exceeds the offline worker limit.');
    return 'failed';
  }
  const stop = new AbortController();
  const finished = new AbortController();
  const signal = AbortSignal.any([shutdown, stop.signal, AbortSignal.timeout(budget)]);
  const heartbeatStop = AbortSignal.any([signal, finished.signal]);
  let lost = false;
  const heartbeat = (async () => {
    for (;;) {
      try { await delay(heartbeatMs, undefined, { signal: heartbeatStop }); }
      catch { return; }
      if (heartbeatStop.aborted) return;
      try {
        if (await claim.renew() <= Date.now() + heartbeatMs + 3000) throw new Error('Lease too short.');
      } catch {
        lost = true;
        stop.abort();
        return;
      }
    }
  })();
  let outcome: Outcome;
  try { outcome = await run(claim.job, signal, budget); }
  catch { outcome = 'failed'; }
  finally { finished.abort(); await heartbeat; }
  if (lost) return 'lost';
  if (shutdown.aborted) {
    await claim.settle('release');
    return 'released';
  }
  if (outcome === 'timeout' || signal.aborted) outcome = 'timeout';
  if (outcome === 'stopped') outcome = 'failed';
  const success = outcome === 'ok';
  await claim.settle(success ? 'complete' : 'fail', notes[outcome]);
  return success ? 'completed' : 'failed';
}
