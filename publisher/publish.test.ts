import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test  } from '@effect/vitest';
import { prepare, verifyApproval, type Manifest } from "./approval.ts";
import { publish, type GitHub, type Publisher, type PullRequest } from "./publish.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = Buffer.from(publicKey.export({ type: "spki", format: "pem" }));
const policy = { repository: "org/repo", baseRef: "main" };
const approveTime = Date.parse("2026-11-27T10:00:00.000Z");
const expiry = approveTime + 60_000;
const now = approveTime + 1000;
const patch = Buffer.from("exact patch\n");
const baseSha = "a".repeat(40);
const oldSha = "b".repeat(40);
const newSha = "c".repeat(40);
const headRef = "omp-board/task-01";
const create = { kind: "create", title: "Fix the bug", body: "Reviewed revision" } as const;
const update = { kind: "update", number: 42, previousHeadSha: oldSha } as const;

function approval(changes: Partial<Omit<Manifest, "patchSha256">> = {}) {
  const manifest = prepare(Buffer.from(JSON.stringify({
    version: 1,
    ...policy,
    baseSha,
    headRef,
    treeSha: "d".repeat(40),
    approvedAt: new Date(approveTime).toISOString(),
    expiresAt: new Date(expiry).toISOString(),
    operation: create,
    ...changes,
  })), patch);
  return { manifest, patch, signature: sign(null, manifest, privateKey), policy, publicKey: key };
}

function fixture(options: {
  updating?: boolean;
  preexisting?: boolean;
  prNumbers?: number[];
  base?: string;
  head?: string | null;
  createdPr?: (pr: PullRequest) => PullRequest;
  existingPr?: (pr: PullRequest) => PullRequest;
  beforePush?: () => void;
  afterPush?: (state: { base: string; head: string | null }) => void;
  times?: number[];
} = {}) {
  const events: unknown[] = [];
  const state = { base: options.base ?? baseSha, head: options.head === undefined ? (options.updating ? oldSha : null) : options.head };
  function pr(number: number): PullRequest {
    return {
      number, state: "open", draft: true,
      head: { repository: policy.repository, ref: headRef, sha: state.head! },
      base: { repository: policy.repository, ref: policy.baseRef, sha: state.base },
    };
  }
  const github: GitHub = {
    async branchSha(ref) { return ref === policy.baseRef ? state.base : state.head; },
    async pullNumbers() { return options.prNumbers ?? (options.updating ? [42] : options.preexisting ? [9] : []); },
    async getPullRequest(number) { return options.existingPr?.(pr(number)) ?? pr(number); },
    async openDraft(metadata) {
      events.push(["open", metadata]);
      return options.createdPr?.(pr(9)) ?? pr(9);
    },
  };
  const io: Publisher = {
    now: () => options.times?.shift() ?? now,
    connect(repository) {
      assert.equal(repository, policy.repository);
      events.push("connect");
      return github;
    },
    async withRevision(m, bytes, run) {
      assert.equal(m.baseSha, baseSha);
      assert.deepEqual(bytes, patch);
      return run({
        sha: newSha,
        async push(previous) {
          events.push(["push", previous]);
          options.beforePush?.();
          assert.equal(previous, state.head);
          state.head = newSha;
          options.afterPush?.(state);
        },
      });
    },
  };
  return { io, events, state };
}

test("valid independent approval opens a draft for the exact revision and replay cannot write", async () => {
  const { io, events } = fixture();
  assert.deepEqual(await publish(approval(), io), {
    number: 9, url: "https://github.com/org/repo/pull/9", headSha: newSha,
  });
  assert.deepEqual(events, ["connect", ["push", null], ["open", {
    head: headRef, base: policy.baseRef, title: create.title, body: create.body,
  }]]);
  events.length = 0;
  await assert.rejects(publish(approval(), io), /precondition/);
  assert.deepEqual(events, ["connect"]);
});

test("update CASes the approved old head and updates only that open PR's branch", async () => {
  const { io, events } = fixture({ updating: true });
  assert.equal((await publish(approval({ operation: update }), io)).number, update.number);
  assert.deepEqual(events, ["connect", ["push", oldSha]]);
});

test("missing, worker-issued, altered, or out-of-scope approvals never contact GitHub", async () => {
  const legit = approval();
  const otherKey = generateKeyPairSync("ed25519").privateKey;
  const cases = [
    [{ ...legit, signature: Buffer.alloc(0) }, /envelope/],
    [{ ...legit, signature: sign(null, legit.manifest, otherKey) }, /signature/],
    [{ ...legit, patch: Buffer.concat([patch, Buffer.from(" ")]) }, /differs from the approved revision/],
    [{ ...legit, manifest: approval({ baseSha: oldSha }).manifest }, /signature/],
    [{ ...legit, manifest: approval({ operation: update }).manifest }, /signature/],
    [{ ...legit, manifest: approval({ headRef: "omp-board/another-task" }).manifest }, /signature/],
    [{ ...legit, manifest: approval({ operation: { ...create, title: "Other title" } }).manifest }, /signature/],
    [approval({ repository: "org/other" }), /not allowed/],
    [approval({ baseRef: "release/main" }), /not allowed/],
  ] as const;
  for (const [input, error] of cases) {
    const { io, events } = fixture();
    await assert.rejects(publish(input, io), error);
    assert.deepEqual(events, []);
  }
});

test("malformed, ambiguous, unsafe and overlong approvals fail closed", () => {
  const legit = approval();
  const duplicate = Buffer.from(legit.manifest.toString().replace('"version": 1,', '"version": 2, "version": 1,'));
  assert.throws(() => verifyApproval({ ...legit, manifest: duplicate, signature: sign(null, duplicate, privateKey) }, now), /Noncanonical/);
  assert.throws(() => approval({ headRef: "main" }), /Invalid head ref/);
  assert.throws(() => approval({ headRef: "omp-board/ref\n" }), /Invalid head ref/);
  assert.throws(() => approval({ baseRef: "feature/../main" }), /Invalid base ref/);
  assert.throws(() => approval({ expiresAt: "2026-11-29T00:00:00.000Z" }), /24 hours/);
  assert.throws(() => approval({ baseSha: "HEAD" }), /Invalid base SHA/);
});

test("approval must be current and is rechecked immediately before each write", async () => {
  for (const [times, count] of [[[approveTime - 1], 0], [[expiry], 0], [[now, expiry], 0], [[now, now, expiry], 1]] as const) {
    const { io, events } = fixture({ times: [...times] });
    await assert.rejects(publish(approval(), io), err => {
      const e = err as Error;
      return /not currently valid/.test(e.message) || (e.cause instanceof Error && /not currently valid/.test(e.cause.message));
    });
    assert.equal(events.filter(e => Array.isArray(e) && e[0] === "push").length, count);
    assert.ok(!events.some(e => Array.isArray(e) && e[0] === "open"));
  }
});

test("base drift, occupied branches, or a past PR prevent writes", async () => {
  for (const [opts, error] of [
    [{ base: oldSha }, /Base branch moved/],
    [{ head: oldSha }, /precondition/],
    [{ preexisting: true }, /already used/],
  ] as const) {
    const { io, events } = fixture(opts);
    await assert.rejects(publish(approval(), io), error);
    assert.deepEqual(events, ["connect"]);
  }
});

test("update rejects stale/deleted head, closed/wrong PR, fork, different base, and changed PR head", async () => {
  for (const opts of [
    { head: null },
    { head: newSha },
    { prNumbers: [] },
    { prNumbers: [41, 42] },
    { existingPr: (pr: PullRequest) => ({ ...pr, state: "closed" }) },
    { existingPr: (pr: PullRequest) => ({ ...pr, number: 41 }) },
    { existingPr: (pr: PullRequest) => ({ ...pr, head: { ...pr.head, repository: "fork/repo" } }) },
    { existingPr: (pr: PullRequest) => ({ ...pr, head: { ...pr.head, sha: baseSha } }) },
    { existingPr: (pr: PullRequest) => ({ ...pr, base: { ...pr.base, ref: "release" } }) },
  ]) {
    const { io, events } = fixture({ ...opts, updating: true });
    await assert.rejects(publish(approval({ operation: update }), io), /precondition|not open at the expected|exactly the approved open PR/);
    assert.deepEqual(events, ["connect"]);
  }
});

test("failed or ambiguous push does not attempt to open a PR", async () => {
  const { io, events } = fixture({ beforePush() { throw new Error("lost push response"); } });
  await assert.rejects(publish(approval(), io), /no PR write attempted/);
  assert.deepEqual(events, ["connect", ["push", null]]);
});

test("observed ref movement after a push fails closed before opening a PR", async () => {
  for (const afterPush of [(s: { base: string }) => { s.base = oldSha; }, (s: { head: string | null }) => { s.head = null; }]) {
    const { io, events } = fixture({ afterPush });
    await assert.rejects(publish(approval(), io), /Branch pushed.*unconfirmed/);
    assert.deepEqual(events, ["connect", ["push", null]]);
  }
});

test("ambiguous or mismatched PR creation is not retried or reported as success", async () => {
  for (const createdPr of [
    () => { throw new Error("lost response"); },
    (p: PullRequest) => ({ ...p, draft: false }),
    (p: PullRequest) => ({ ...p, head: { ...p.head, sha: oldSha } }),
  ]) {
    const { io, events, state } = fixture({ createdPr });
    await assert.rejects(publish(approval(), io), /Branch pushed.*unconfirmed/);
    assert.equal(events.length, 3);
    assert.equal(state.head, newSha);
  }
});
