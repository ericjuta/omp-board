import { Schema } from 'effect';
import { Refused } from './errors.ts';

// The viewer's failure identity is defined once, in `errors.ts`, which the socket
// entrypoint also uses: two structurally equal classes would not satisfy
// `Schema.is`, so a caller checking one would silently miss the other.
export { Refused };

/** A nominal brand keeps two structurally equal schema classes from being interchangeable. */
type Brand<Name extends string> = { readonly brand: Name };

/**
 * A read named a message, thread or channel outside the operator's list. The
 * routes answer it with the generic page, never with the name that missed.
 */
export class Missing extends Schema.TaggedError<Missing, Brand<'Missing'>>()('Missing', { message: Schema.String }) {}

export const refused = (message: string) => Refused.make({ message });
export const missing = () => Missing.make({ message: 'Not found' });
