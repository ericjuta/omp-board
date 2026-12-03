import { Clock, Effect, Fiber } from 'effect';
import type { Claim } from './board.ts';
import { Refused } from './errors.ts';
import { maxTaskBytes, runtimeMs, type Job, type Outcome } from './worker.ts';

export type Dispatched = 'idle' | 'released' | 'completed' | 'failed' | 'lost';

const notes: Record<Outcome, string> = {
  ok: 'Offline worker exited successfully.',
  failed: 'Offline worker failed.',
  timeout: 'Offline worker exceeded its runtime limit.',
  stopped: 'Offline worker was stopped.',
};

/** Wrap a Promise-returning seam so its rejection becomes one tagged error. */
const attempt = <A>(run: () => Promise<A>): Effect.Effect<A, Refused> =>
  Effect.tryPromise({ try: run, catch: cause => Refused.make({ message: cause instanceof Error ? cause.message : String(cause) }) });

const settle = (claim: Claim, action: 'complete' | 'fail' | 'release', note?: string) => attempt(() => claim.settle(action, note));

/** A manual controller for one launch, constructed outside the generator so it stays an ordinary node. */
const controller = () => new AbortController();

export type DispatchOptions = {
  claimNext: (signal: AbortSignal) => Promise<Claim | null>;
  run: (job: Job, signal: AbortSignal, timeout: number) => Promise<Outcome>;
  shutdown: AbortSignal;
  heartbeatMs?: number;
};

/** Run at most one claim to a settled outcome. `shutdown` stops the worker and releases the claim. */
export function dispatchOnce({ claimNext, run, shutdown, heartbeatMs = 5000 }: DispatchOptions): Promise<Dispatched> {
  shutdown.throwIfAborted();
  return dispatchEffect(claimNext, run, shutdown, heartbeatMs).pipe(
    Effect.catchTag('Refused', error => Effect.fail(error)),
    Effect.runPromise,
  );
}

function dispatchEffect(
  claimNext: (signal: AbortSignal) => Promise<Claim | null>,
  run: (job: Job, signal: AbortSignal, timeout: number) => Promise<Outcome>,
  shutdown: AbortSignal,
  heartbeatMs: number,
): Effect.Effect<Dispatched, Refused> {
  return Effect.gen(function*() {
    const claim = yield* attempt(() => claimNext(shutdown));
    if (claim === null) return 'idle' as const;
    const now = yield* Clock.currentTimeMillis;
    const budget = Math.min(runtimeMs, claim.until - now - 5000);
    if (shutdown.aborted || budget <= 0) {
      yield* settle(claim, 'release');
      return 'released' as const;
    }
    if (Buffer.byteLength(claim.job.text) > maxTaskBytes) {
      yield* settle(claim, 'fail', 'Task input exceeds the offline worker limit.');
      return 'failed' as const;
    }
    const running = yield* Effect.sync(controller).pipe(
      Effect.flatMap(stop => Effect.scoped(Effect.gen(function*() {
        const finished = controller();
        const signal = AbortSignal.any([shutdown, stop.signal, AbortSignal.timeout(budget)]);
        const heartbeatStop = AbortSignal.any([signal, finished.signal]);
        const lost = { value: false };
        const heartbeat = yield* Effect.forkScoped(Effect.gen(function*() {
          for (;;) {
            const slept = yield* Effect.sleep(heartbeatMs).pipe(Effect.exit);
            if (slept._tag === 'Failure' || heartbeatStop.aborted) return;
            const renewed = yield* attempt(() => claim.renew()).pipe(Effect.exit);
            const current = yield* Clock.currentTimeMillis;
            if (renewed._tag === 'Failure' || renewed.value <= current + heartbeatMs + 3000) {
              lost.value = true;
              stop.abort();
              return;
            }
          }
        }));
        const outcome = yield* attempt(() => run(claim.job, signal, budget)).pipe(
          Effect.catchTag('Refused', () => Effect.succeed<Outcome>('failed')),
        );
        yield* Fiber.interrupt(heartbeat).pipe(Effect.ignore);
        finished.abort();
        // Read cancellation before the scope closes the controller, or every
        // successful launch would look stopped.
        return { outcome, lost: lost.value, aborted: signal.aborted };
      })).pipe(Effect.ensuring(Effect.sync(() => stop.abort())))),
    );
    if (running.lost) return 'lost' as const;
    if (shutdown.aborted) {
      yield* settle(claim, 'release');
      return 'released' as const;
    }
    const outcome: Outcome = running.outcome === 'stopped' ? 'failed'
      : running.outcome === 'timeout' || running.aborted ? 'timeout'
      : running.outcome;
    const success = outcome === 'ok';
    yield* settle(claim, success ? 'complete' : 'fail', notes[outcome]);
    return success ? 'completed' as const : 'failed' as const;
  });
}
