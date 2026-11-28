import { Data } from 'effect';

/** The request never reached the board: it was refused before any write. */
export class InvalidInput extends Data.TaggedError('InvalidInput')<{ message: string }> {}

/** The board client could not run or the board answered with a failure. */
export class BoardUnavailable extends Data.TaggedError('BoardUnavailable')<{
  action: string;
  url: string;
  detail?: string;
  retry: string;
}> {}

/** The board answered, but its output could not be read. */
export class BoardUnreadable extends Data.TaggedError('BoardUnreadable')<{
  action: string;
  url: string;
  retry: string;
}> {}

/** The caller's AbortSignal ended the operation. */
export class BoardCancelled extends Data.TaggedError('BoardCancelled')<{ retry: string }> {}

/** A subprocess setup failure: the client could not be started at all. */
export class VbFailure extends Data.TaggedError('VbFailure')<{ cause: unknown }> {}

export type BoardError = InvalidInput | BoardUnavailable | BoardUnreadable | BoardCancelled;
