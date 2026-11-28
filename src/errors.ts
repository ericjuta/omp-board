import { Schema } from 'effect';

/** A nominal brand keeps two structurally equal schema classes from being interchangeable. */
type Brand<Name extends string> = { readonly brand: Name };

/** The request never reached the board: it was refused before any write. */
export class InvalidInput extends Schema.TaggedError<InvalidInput, Brand<'InvalidInput'>>()('InvalidInput', { message: Schema.String }) {}

/** The board client could not run or the board answered with a failure. */
export class BoardUnavailable extends Schema.TaggedError<BoardUnavailable, Brand<'BoardUnavailable'>>()('BoardUnavailable', {
  action: Schema.String,
  url: Schema.String,
  detail: Schema.optional(Schema.String),
  retry: Schema.String,
}) {}

/** The board answered, but its output could not be read. */
export class BoardUnreadable extends Schema.TaggedError<BoardUnreadable, Brand<'BoardUnreadable'>>()('BoardUnreadable', {
  action: Schema.String,
  url: Schema.String,
  retry: Schema.String,
}) {}

/** The caller's AbortSignal ended the operation. */
export class BoardCancelled extends Schema.TaggedError<BoardCancelled, Brand<'BoardCancelled'>>()('BoardCancelled', { retry: Schema.String }) {}

/** A subprocess setup failure: the client could not be started at all. */
export class VbFailure extends Schema.TaggedError<VbFailure, Brand<'VbFailure'>>()('VbFailure', { cause: Schema.Unknown }) {}

/** The board endpoint or session identity could not be resolved. */
export class EndpointError extends Schema.TaggedError<EndpointError, Brand<'EndpointError'>>()('EndpointError', { message: Schema.String }) {}

/** The child wrote more than the tool will buffer. */
export class OutputOverflow extends Schema.TaggedError<OutputOverflow, Brand<'OutputOverflow'>>()('OutputOverflow', {}) {}

export type BoardError = InvalidInput | BoardUnavailable | BoardUnreadable | BoardCancelled;
