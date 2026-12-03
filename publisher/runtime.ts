import { Layer, ManagedRuntime } from 'effect';
import { NodeServices, NodeCrypto } from '@effect/platform-node';

/**
 * One runtime for the publisher's platform services: files, paths, child
 * processes, digests and Ed25519 verification. The CLI is one short-lived
 * process, so the runtime is created once and disposed with it.
 */
export const runtime = ManagedRuntime.make(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSignature),
);
