import { Layer, ManagedRuntime } from 'effect';
import { Digest } from 'effect/crypto';
import { NodeServices } from '@effect/platform-node';

/** One runtime for the plugin's platform services: files, paths, child processes and digests. */
export const runtime = ManagedRuntime.make(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto));
