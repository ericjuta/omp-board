// Approval parsing, canonical encoding and Ed25519 verification are pure CPU work
// on caller-supplied bytes, and the contract is synchronous: `verifyApproval` must
// throw before any GitHub write, not reject later. WebCrypto verification is
// asynchronous, so this one module keeps Node's synchronous crypto primitives.
// @effect-diagnostics nodeBuiltinImport:off
import { createHash, createPublicKey, verify } from 'node:crypto';
import { Array as Arr, DateTime, Effect, Option, Record as Rec, Schema, String as Str } from 'effect';
import { FileSystem } from 'effect';
import { legacy, refused, Refused } from './errors.ts';
import { runtime } from './runtime.ts';

export const PATCH_LIMIT = 16 * 1024 * 1024;
export const MANIFEST_LIMIT = 32 * 1024;
const APPROVAL_TTL = 24 * 60 * 60 * 1000;
export const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/;
const HEAD = /^omp-board\/[a-z0-9](?:[a-z0-9-]{0,62})$/;
const REF = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/;
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const DIGEST = /^[0-9a-f]{64}$/;

type Operation = { kind: 'create'; title: string; body: string }
  | { kind: 'update'; number: number; previousHeadSha: string };

export interface Manifest {
  version: 1;
  repository: string;
  baseRef: string;
  baseSha: string;
  headRef: string;
  treeSha: string;
  patchSha256: string;
  approvedAt: string;
  expiresAt: string;
  operation: Operation;
}

export interface Policy {
  repository: string;
  baseRef: string;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** The parsed JSON value in an Effect, or the exact "not JSON" sentence. */
const jsonEffect = (bytes: Uint8Array): Effect.Effect<unknown, Refused> =>
  Effect.fromOption(decodeJson(utf8.decode(bytes)), () => refused('Expected valid UTF-8 JSON'));

/** The parsed JSON value, throwing the same refusal at a synchronous boundary. */
function json(bytes: Uint8Array): unknown {
  const decoded = decodeJson(utf8.decode(bytes));
  if (Option.isNone(decoded)) throw refused('Expected valid UTF-8 JSON');
  return decoded.value;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Arr.isArray(value) ? value as Record<string, unknown> : undefined;
}

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = record(value);
  if (object === undefined || Rec.keys(object).length !== keys.length || Arr.some(keys, key => !Rec.has(object, key))) {
    throw refused('Unexpected or missing manifest/policy fields');
  }
  return object;
}

function pattern(value: unknown, regex: RegExp, label: string): string {
  if (typeof value !== 'string' || !regex.test(value) || value !== Str.trim(value)) {
    throw refused(`Invalid ${label}`);
  }
  return value;
}

function repository(value: unknown): string {
  const repo = pattern(value, REPO, 'repository (expected lowercase owner/repo)');
  if (Str.endsWith('/.')(repo) || Str.endsWith('/..')(repo) || Str.endsWith('.git')(repo)) throw refused('Invalid repository');
  return repo;
}

function baseRef(value: unknown): string {
  const ref = pattern(value, REF, 'base ref');
  const parts = Str.split('/')(ref);
  if (Str.startsWith('omp-board/')(ref) || ref === 'omp-board' || Str.includes('..')(ref) || Str.endsWith('.')(ref)
    || Arr.some(parts, part => part === '' || Str.startsWith('.')(part) || Str.endsWith('.lock')(part))) {
    throw refused('Invalid base ref');
  }
  return ref;
}

function instant(value: unknown, label: string): string {
  const text = pattern(value, INSTANT, label);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0) || DateTime.formatIso(DateTime.makeUnsafe(ms)) !== text) {
    throw refused(`Invalid ${label}`);
  }
  return text;
}

function operation(value: unknown): Operation {
  const object = record(value);
  if (object !== undefined && Rec.has(object, 'kind')) {
    if (object.kind === 'create') {
      const { title, body } = fields(object, ['kind', 'title', 'body']);
      if (typeof title !== 'string' || Str.trim(title) === '' || title.length > 256 || /[\x00-\x1f\x7f]/.test(title)
        || typeof body !== 'string' || body.length > 4096 || Str.includes('\0')(body)) {
        throw refused('Invalid draft PR metadata');
      }
      return { kind: 'create', title, body };
    }
    if (object.kind === 'update') {
      const { number, previousHeadSha } = fields(object, ['kind', 'number', 'previousHeadSha']);
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) throw refused('Invalid PR number');
      return { kind: 'update', number, previousHeadSha: pattern(previousHeadSha, SHA, 'previous head SHA') };
    }
  }
  throw refused('Invalid publication operation');
}

const INTENT_KEYS = ['version', 'repository', 'baseRef', 'baseSha', 'headRef', 'treeSha', 'approvedAt', 'expiresAt', 'operation'];

function parse(value: unknown): Manifest {
  const obj = fields(value, [...INTENT_KEYS, 'patchSha256']);
  if (obj.version !== 1) throw refused('Unsupported approval version');
  const approvedAt = instant(obj.approvedAt, 'approval time');
  const expiresAt = instant(obj.expiresAt, 'expiry time');
  const ttl = Date.parse(expiresAt) - Date.parse(approvedAt);
  if (ttl <= 0 || ttl > APPROVAL_TTL) throw refused('Approval must expire within 24 hours');
  return {
    version: 1,
    repository: repository(obj.repository),
    baseRef: baseRef(obj.baseRef),
    baseSha: pattern(obj.baseSha, SHA, 'base SHA'),
    headRef: pattern(obj.headRef, HEAD, 'head ref (expected omp-board/<slug>)'),
    treeSha: pattern(obj.treeSha, SHA, 'tree SHA'),
    patchSha256: pattern(obj.patchSha256, DIGEST, 'patch digest'),
    approvedAt,
    expiresAt,
    operation: operation(obj.operation),
  };
}

function canonical(manifest: Manifest): Buffer {
  const bytes = Buffer.from(Effect.runSync(encodeJson(manifest)) + '\n');
  if (bytes.length > MANIFEST_LIMIT) throw refused('Manifest exceeds its size limit');
  return bytes;
}

function digest(patch: Uint8Array): string {
  if (patch.length === 0 || patch.length > PATCH_LIMIT) throw refused('Patch is empty or exceeds its size limit');
  return createHash('sha256').update(patch).digest('hex');
}

export function prepare(intent: Uint8Array, patch: Uint8Array): Buffer;
export function prepare(intent: Uint8Array): (patch: Uint8Array) => Buffer;
export function prepare(...args: unknown[]): unknown {
  const [intent, patch] = (args.length === 1 ? [args[0], args[1]] : args) as [Uint8Array, Uint8Array];
  return canonical(parse({ ...fields(json(intent), INTENT_KEYS), patchSha256: digest(patch) }));
}

/** Parse one policy file's bytes into its permitted repository and base branch. */
export function parsePolicy(bytes: Uint8Array): Policy {
  const obj = fields(json(bytes), ['repository', 'baseRef']);
  return { repository: repository(obj.repository), baseRef: baseRef(obj.baseRef) };
}

export function checkTime(manifest: Manifest, now: number): void;
export function checkTime(now: number): (manifest: Manifest) => void;
export function checkTime(...args: unknown[]): void | ((manifest: Manifest) => void) {
  if (args.length === 1) {
    const now = args[0] as number;
    return manifest => checkTime(manifest, now);
  }
  const [manifest, now] = args as [Manifest, number];
  if (!Number.isFinite(now) || Date.parse(manifest.approvedAt) > now || now >= Date.parse(manifest.expiresAt)) {
    throw refused('Approval is not currently valid');
  }
}

export interface ApprovalInput {
  manifest: Buffer;
  patch: Buffer;
  signature: Buffer;
  publicKey: Buffer;
  policy: Policy;
}

function verifySignature(publicKey: Uint8Array, signature: Uint8Array, data: Uint8Array): boolean {
  try {
    const key = createPublicKey(new TextDecoder().decode(publicKey));
    return key.asymmetricKeyType === 'ed25519' && verify(null, data, key, signature);
  } catch {
    return false;
  }
}

/** Verify one approval envelope synchronously, throwing the legacy sentence on any mismatch. */
export function verifyApproval(input: ApprovalInput, now: number): Manifest;
export function verifyApproval(now: number): (input: ApprovalInput) => Manifest;
export function verifyApproval(...args: unknown[]): unknown {
  const [input, now] = (typeof args[0] === 'number' ? [args[1], args[0]] : args) as [ApprovalInput, number];
  if (input.manifest.length > MANIFEST_LIMIT || input.signature.length !== 64) throw refused('Invalid approval envelope');
  if (!verifySignature(input.publicKey, input.signature, input.manifest)) throw refused('Invalid approval signature');
  const manifest = parse(json(input.manifest));
  if (!canonical(manifest).equals(input.manifest)) throw refused('Noncanonical manifest; use prepare before signing');
  if (manifest.repository !== input.policy.repository || manifest.baseRef !== input.policy.baseRef) {
    throw refused('Repository or base branch is not allowed by publisher policy');
  }
  if (manifest.patchSha256 !== digest(input.patch)) throw refused('Patch differs from the approved revision');
  checkTime(manifest, now);
  return manifest;
}

/** Read a bounded regular file without following a final symlink. */
export function readBounded(file: string, limit: number): Promise<Buffer>;
export function readBounded(limit: number): (file: string) => Promise<Buffer>;
export function readBounded(...args: unknown[]): Promise<Buffer> | ((file: string) => Promise<Buffer>) {
  const [file, limit] = (typeof args[0] === 'number' ? [args[1], args[0]] : args) as [string, number];
  return legacy(readBoundedEffect(file, limit));
}

function readBoundedEffect(file: string, limit: number): Effect.Effect<Buffer, Refused, FileSystem.FileSystem> {
  const reject = refused('Expected a regular file within the size limit');
  return Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.scoped(Effect.gen(function*() {
      const fd = yield* fs.open(file, { flag: 'r', noFollow: true }).pipe(Effect.mapError(() => reject));
      const info = yield* fd.stat.pipe(Effect.mapError(() => reject));
      if (info.type !== 'File' || Number(info.size) > limit) return yield* reject;
      const bytes = yield* fd.readAlloc(limit + 1).pipe(Effect.mapError(() => reject));
      const read = Option.getOrElse(bytes, () => new Uint8Array());
      if (read.length > limit) return yield* refused('File exceeds its size limit');
      return Buffer.from(read);
    }));
  }).pipe(Effect.mapError(error => error));
}
