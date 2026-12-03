import { Layer, ManagedRuntime } from 'effect';
import { NodeCrypto, NodeServices } from '@effect/platform-node';

/**
 * One runtime for the viewer's platform services: files, paths, child processes
 * and digests. A viewer process serves for its whole life, so the runtime is
 * created once at module load and lives as long as the server does.
 *
 * `NodeCrypto.layerDigest` is the synchronous digest implementation: the viewer
 * derives the local Board credential's filename during configuration, before any
 * Effect program runs, and `Digest.layerWebCrypto` cannot be run synchronously.
 */
export const runtime = ManagedRuntime.make(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest));
