import { Schema } from 'effect';

/** A nominal brand keeps two structurally equal schema classes from being interchangeable. */
type Brand<Name extends string> = { readonly brand: Name };

/**
 * A viewer setting or host precondition refused before anything is served. The
 * message is the operator-facing sentence the unit's log must show; it never
 * includes a Board body, a credential or a request header.
 */
export class Refused extends Schema.TaggedError<Refused, Brand<'Refused'>>()('Refused', { message: Schema.String }) {}
