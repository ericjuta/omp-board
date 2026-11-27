import { createHash, createPublicKey, verify } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";

export const PATCH_LIMIT = 16 * 1024 * 1024;
export const MANIFEST_LIMIT = 32 * 1024;
const APPROVAL_TTL = 24 * 60 * 60 * 1000;
export const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/;
const HEAD = /^omp-board\/[a-z0-9](?:[a-z0-9-]{0,62})$/;
const REF = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/;

type Operation = { kind: "create"; title: string; body: string }
  | { kind: "update"; number: number; previousHeadSha: string };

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

export function readBounded(path: string, limit: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error("Expected a regular file within the size limit");
    const bytes = Buffer.allocUnsafe(limit + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) return bytes.subarray(0, used);
      used += count;
    }
    throw new Error("File exceeds its size limit");
  } finally {
    closeSync(fd);
  }
}

function json(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error("Expected valid UTF-8 JSON");
  }
}

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new Error("Unexpected or missing manifest/policy fields");
  }
  return value as Record<string, unknown>;
}

function pattern(value: unknown, regex: RegExp, label: string): string {
  if (typeof value !== "string" || !regex.test(value) || value.trim() !== value) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function repository(value: unknown): string {
  const repo = pattern(value, REPO, "repository (expected lowercase owner/repo)");
  if (repo.endsWith("/.") || repo.endsWith("/..") || repo.endsWith(".git")) throw new Error("Invalid repository");
  return repo;
}

function baseRef(value: unknown): string {
  const ref = pattern(value, REF, "base ref");
  if (ref.startsWith("omp-board/") || ref === "omp-board" || ref.includes("..") || ref.endsWith(".")
    || ref.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Invalid base ref");
  }
  return ref;
}

function instant(value: unknown, label: string): string {
  const text = pattern(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, label);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms < Date.UTC(2000, 0) || new Date(ms).toISOString() !== text) {
    throw new Error(`Invalid ${label}`);
  }
  return text;
}

function operation(value: unknown): Operation {
  if (value && typeof value === "object" && Object.hasOwn(value, "kind") && "kind" in value) {
    if (value.kind === "create") {
      const { title, body } = fields(value, ["kind", "title", "body"]);
      if (typeof title !== "string" || !title.trim() || title.length > 256 || /[\x00-\x1f\x7f]/.test(title)
        || typeof body !== "string" || body.length > 4096 || body.includes("\0")) {
        throw new Error("Invalid draft PR metadata");
      }
      return { kind: "create", title, body };
    }
    if (value.kind === "update") {
      const { number, previousHeadSha } = fields(value, ["kind", "number", "previousHeadSha"]);
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new Error("Invalid PR number");
      return { kind: "update", number, previousHeadSha: pattern(previousHeadSha, SHA, "previous head SHA") };
    }
  }
  throw new Error("Invalid publication operation");
}

const INTENT_KEYS = ["version", "repository", "baseRef", "baseSha", "headRef", "treeSha", "approvedAt", "expiresAt", "operation"];

function parse(value: unknown): Manifest {
  const obj = fields(value, [...INTENT_KEYS, "patchSha256"]);
  if (obj.version !== 1) throw new Error("Unsupported approval version");
  const approvedAt = instant(obj.approvedAt, "approval time");
  const expiresAt = instant(obj.expiresAt, "expiry time");
  const ttl = Date.parse(expiresAt) - Date.parse(approvedAt);
  if (ttl <= 0 || ttl > APPROVAL_TTL) throw new Error("Approval must expire within 24 hours");
  return {
    version: 1,
    repository: repository(obj.repository),
    baseRef: baseRef(obj.baseRef),
    baseSha: pattern(obj.baseSha, SHA, "base SHA"),
    headRef: pattern(obj.headRef, HEAD, "head ref (expected omp-board/<slug>)"),
    treeSha: pattern(obj.treeSha, SHA, "tree SHA"),
    patchSha256: pattern(obj.patchSha256, /^[0-9a-f]{64}$/, "patch digest"),
    approvedAt,
    expiresAt,
    operation: operation(obj.operation),
  };
}

function canonical(manifest: Manifest): Buffer {
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  if (bytes.length > MANIFEST_LIMIT) throw new Error("Manifest exceeds its size limit");
  return bytes;
}

function digest(patch: Buffer): string {
  if (!patch.length || patch.length > PATCH_LIMIT) throw new Error("Patch is empty or exceeds its size limit");
  return createHash("sha256").update(patch).digest("hex");
}

export function prepare(intent: Buffer, patch: Buffer): Buffer {
  return canonical(parse({ ...fields(json(intent), INTENT_KEYS), patchSha256: digest(patch) }));
}

export function parsePolicy(bytes: Buffer): Policy {
  const obj = fields(json(bytes), ["repository", "baseRef"]);
  return { repository: repository(obj.repository), baseRef: baseRef(obj.baseRef) };
}

export function checkTime(manifest: Manifest, now: number): void {
  if (!Number.isFinite(now) || Date.parse(manifest.approvedAt) > now || now >= Date.parse(manifest.expiresAt)) {
    throw new Error("Approval is not currently valid");
  }
}

export function verifyApproval(input: {
  manifest: Buffer;
  patch: Buffer;
  signature: Buffer;
  publicKey: Buffer;
  policy: Policy;
}, now: number): Manifest {
  if (input.manifest.length > MANIFEST_LIMIT || input.signature.length !== 64) throw new Error("Invalid approval envelope");
  const key = createPublicKey(input.publicKey);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, input.manifest, key, input.signature)) {
    throw new Error("Invalid approval signature");
  }
  const manifest = parse(json(input.manifest));
  if (!canonical(manifest).equals(input.manifest)) throw new Error("Noncanonical manifest; use prepare before signing");
  if (manifest.repository !== input.policy.repository || manifest.baseRef !== input.policy.baseRef) {
    throw new Error("Repository or base branch is not allowed by publisher policy");
  }
  if (manifest.patchSha256 !== digest(input.patch)) throw new Error("Patch differs from the approved revision");
  checkTime(manifest, now);
  return manifest;
}
