import { Array as Arr, Effect, Option, Schema, Stream } from 'effect';
import { Refused } from './errors.ts';
import { runtime } from './runtime.ts';
import type { Job } from './worker.ts';

export const endpoint = 'http://127.0.0.1:4100/api/board';
export const profile = 'omp-dispatcher';
export const label = { 'omp.dispatch': 'offline-v1' };
export const lease = 60;
export type Claim = { job: Job; until: number; renew(): Promise<number>; settle(action: 'complete' | 'fail' | 'release', note?: string): Promise<void> };

/** The injected seam: the real `fetch`, or a test double. */
export type Transport = typeof globalThis.fetch;

const responseLimit = 128 * 1024;
const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeBody = (value: Record<string, unknown>): string => Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value));

export function checkChannel(channel: string) {
  if (channel.length > 160 || !/^omp\/[a-zA-Z0-9][\w.-]*(\/[a-zA-Z0-9][\w.-]*)*$/.test(channel)) throw new Error('Set an exact omp/ queue channel.');
}

const refused = (message: string) => Refused.make({ message });

function expiry(value: unknown) {
  const until = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(until)) throw refused('Invalid lease response.');
  return until;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Arr.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Concatenate the response body, refusing one over the size ceiling. */
const bounded = (body: ReadableStream<Uint8Array>): Effect.Effect<string, Refused> =>
  Stream.runFoldEffect(
    Stream.fromReadableStream<Uint8Array, Refused>({ evaluate: () => body, onError: () => refused('Invalid Board response.') }),
    () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
    (state, chunk) => {
      const size = state.size + chunk.length;
      return size > responseLimit
        ? Effect.fail(refused('Board response too large.'))
        : Effect.succeed({ chunks: [...state.chunks, chunk], size });
    },
  ).pipe(Effect.map(state => new TextDecoder().decode(Buffer.concat(state.chunks))));

// Only the supervisor talks to Board; no SDK discovery, redirects, or retries.
export function localBoard(channel: string, token: string, transport: Transport): (signal: AbortSignal) => Promise<Claim | null>;
export function localBoard(channel: string, token: string): (transport: Transport) => (signal: AbortSignal) => Promise<Claim | null>;
export function localBoard(...args: unknown[]): unknown {
  const [channel, token, transport = fetch] = args as [string, string, Transport | undefined];
  checkChannel(channel);
  if (!/^[!-~]{1,2048}$/.test(token)) throw new Error('Invalid local Board token.');

  function call(path: string, action: string, body: Record<string, unknown>, external?: AbortSignal): Effect.Effect<unknown, Refused> {
    const deadline = AbortSignal.timeout(3000);
    const signal = external === undefined ? deadline : AbortSignal.any([external, deadline]);
    const request: RequestInit = {
      method: 'POST', body: encodeBody(body), signal, redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-board-profile': profile },
    };
    return Effect.gen(function*() {
      const response = yield* Effect.tryPromise({ try: () => transport(endpoint + path, request), catch: () => refused('Board request failed.') });
      if (response.ok !== true || response.body === null) {
        if (response.body !== null) yield* Effect.promise(() => response.body!.cancel()).pipe(Effect.ignore);
        return yield* refused(`Board refused ${action} (${response.status}).`);
      }
      const text = yield* bounded(response.body);
      const decoded = decodeBody(text);
      if (Option.isNone(decoded)) return yield* refused('Invalid Board response.');
      return decoded.value;
    });
  }

  function claimProgram(signal: AbortSignal): Effect.Effect<Claim | null, Refused> {
    return Effect.gen(function*() {
      const answer = yield* call('/tasks/claim', 'claim', { channel, label, lease }, signal);
      const page = object(answer);
      if (page === undefined) return yield* refused('Invalid claim response.');
      if (page.task === null) return null;
      const task = object(page.task);
      const proof = object(page.claim);
      if (task === undefined || typeof task.id !== 'string' || !/^\d{1,16}$/.test(task.id) || typeof task.text !== 'string'
        || proof === undefined || !Number.isSafeInteger(proof.epoch) || typeof proof.epoch !== 'number' || proof.epoch <= 0
        || typeof proof.token !== 'string' || proof.token.length === 0 || proof.token.length > 128) {
        return yield* refused('Invalid claim response.');
      }
      const { id, text } = { id: task.id, text: task.text };
      const held = { epoch: proof.epoch, token: proof.token };
      return {
        job: { id, text }, until: expiry(proof.until),
        renew: () => runtime.runPromise(call(`/tasks/${id}/renew`, 'renew', { ...held, lease }).pipe(Effect.map(answer => expiry(object(answer)?.until)))),
        settle: (action, note) => runtime.runPromise(call(`/tasks/${id}/${action}`, action, {
          ...held, ...(action === 'complete' ? { result: note } : action === 'fail' ? { reason: note } : {}),
        }).pipe(Effect.asVoid)),
      };
    });
  }

  return (signal: AbortSignal) => runtime.runPromise(claimProgram(signal));
}
