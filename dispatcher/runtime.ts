import { Layer, ManagedRuntime } from 'effect';
import { Digest } from 'effect/crypto';
import { NodeServices } from '@effect/platform-node';

/**
 * One runtime for the dispatcher's platform services: files, paths, child
 * processes and digests. A dispatcher invocation is one short-lived process, so
 * the runtime is created once and disposed with it.
 */
export const runtime = ManagedRuntime.make(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto));
