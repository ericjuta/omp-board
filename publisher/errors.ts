import { Effect, Schema } from 'effect';
import { Digest, Signature } from 'effect/crypto';
import { FileSystem } from 'effect';
import { runtime } from './runtime.ts';

/** Every service the publisher modules may ask for, as the module runtime supplies them. */
/** @internal */
export type PublisherServices =
  | FileSystem.FileSystem
  | Digest.Digest
  | Signature.Signature;

/** A nominal brand keeps two structurally equal schema classes from being interchangeable. */
type Brand<Name extends string> = { readonly brand: Name };

/**
 * A publish step refused its input or its environment. The message is the exact
 * operator-facing sentence the CLI has always printed, and never includes a
 * response body, a credential or artifact bytes.
 */
export class Refused extends Schema.TaggedError<Refused, Brand<'Refused'>>()('Refused', { message: Schema.String }) {}

export const refused = (message: string) => Refused.make({ message });

/**
 * The Effect edge: run a publisher program and rethrow a refusal as the exact
 * `Error` message the CLI has always printed. Defects pass through untouched.
 */
/** @internal */
export const legacy = <A>(program: Effect.Effect<A, Refused, PublisherServices>): Promise<A> =>
  runtime.runPromise(program).catch((error: unknown) => {
    throw Schema.is(Refused)(error) ? new Error(error.message) : error;
  });
