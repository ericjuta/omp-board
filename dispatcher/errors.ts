import { Schema } from 'effect';

/** A nominal brand keeps two structurally equal schema classes from being interchangeable. */
type Brand<Name extends string> = { readonly brand: Name };

/**
 * A dispatcher operation refused before or by the local Board. The message is
 * the operator-facing sentence the CLI has always printed; it never includes a
 * response body, a claim proof or task text.
 */
export class Refused extends Schema.TaggedError<Refused, Brand<'Refused'>>()('Refused', { message: Schema.String }) {}

/** A claim's lease was lost or its proof is no longer accepted. */
export class ClaimLost extends Schema.TaggedError<ClaimLost, Brand<'ClaimLost'>>()('ClaimLost', { message: Schema.String }) {}
