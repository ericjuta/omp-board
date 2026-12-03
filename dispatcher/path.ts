import { Effect, Path } from 'effect';
import { runtime } from './runtime.ts';

/** Node's Path service, resolved once for the dispatcher's synchronous checks. */
/** @internal */
export const path: Path.Path = runtime.runSync(Effect.service(Path.Path));
