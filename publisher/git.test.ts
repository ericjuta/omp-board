import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from '@effect/vitest';
import { pathToFileURL } from "node:url";
import { prepare, type Manifest } from "./approval.ts";
import { withScratchGit } from "./git.ts";
import { publish, type GitHub, type Publisher, type PullRequest } from "./publish.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "omp-publisher-test-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, "remote.git");
  const work = join(dir, "worker");
  mkdirSync(work);
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", HOME: dir };
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("/usr/bin/git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.com", "-c", "core.hooksPath=/dev/null", ...args],
      { cwd, env, stdio: ["ignore", "pipe", "pipe"] }).toString();
  }
  git(dir, "init", "--bare", "--initial-branch=main", "--template=", bare);
  git(work, "init", "--initial-branch=main", "--template=");
  writeFileSync(join(work, "file.txt"), "base\n");
  git(work, "add", ".");
  git(work, "commit", "-m", "base");
  git(work, "push", bare, "main");
  const baseSha = git(work, "rev-parse", "HEAD").trim();
  const headRef = "omp-board/task-a";
  const remote = { url: pathToFileURL(bare).href, protocol: "file" as const };
  const marker = join(dir, "worker-code-ran");
  function change(label: string) {
    writeFileSync(join(work, "file.txt"), `${label}\n`);
    writeFileSync(join(work, "binary"), Buffer.from([0x00, 0xff, label.length, 0x01]));
    writeFileSync(join(work, "run.sh"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git(work, "add", ".");
    const patch = Buffer.from(git(work, "diff", "--cached", "--full-index", "--binary", "--no-ext-diff", "--no-textconv", baseSha, "--"));
    const manifest: Manifest = {
      version: 1, repository: "org/repo", baseRef: "main", baseSha, headRef,
      treeSha: git(work, "write-tree").trim(), patchSha256: "not used by isolated git adapter",
      approvedAt: "2026-11-27T10:00:00.000Z", expiresAt: "2026-11-27T10:01:00.000Z",
      operation: { kind: "create", title: "Title", body: "" },
    };
    return { patch, manifest };
  }
  return { git, dir, work, bare, remote, change, marker, headRef, baseSha };
}

test("builds a binary-capable exact tree without checkout or inherited hooks and updates via real lease", async t => {
  const f = fixture(t);
  const hooks = join(f.dir, "hooks");
  const poisonedConfig = join(f.dir, "global-config");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\ntouch '${f.marker}'\nexit 1\n`, { mode: 0o755 });
  writeFileSync(poisonedConfig, `[core]\n  hooksPath = ${hooks}\n`);
  const oldConfig = process.env.GIT_CONFIG_GLOBAL;
  const oldGitDir = process.env.GIT_DIR;
  process.env.GIT_CONFIG_GLOBAL = poisonedConfig;
  process.env.GIT_DIR = join(f.work, ".git");
  t.onTestFinished(() => {
    if (oldConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = oldConfig;
    if (oldGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldGitDir;
  });

  const first = f.change("first change");
  const firstSha = await withScratchGit(f.remote, first.manifest, first.patch, async revision => {
    await revision.push(null);
    return revision.sha;
  });
  assert.equal(f.git(f.bare, "rev-parse", `refs/heads/${f.headRef}`).trim(), firstSha);
  assert.equal(f.git(f.bare, "rev-parse", `${firstSha}^{tree}`).trim(), first.manifest.treeSha);
  assert.equal(f.git(f.bare, "rev-parse", `${firstSha}^`).trim(), f.baseSha);

  // Real Git can emit "up to date" even if the lease specified the branch must not exist.
  await assert.rejects(withScratchGit(f.remote, first.manifest, first.patch, rev => rev.push(null)), /confirm.*leased ref update/);
  const second = f.change("reviewed replacement");
  await assert.rejects(withScratchGit(f.remote, second.manifest, second.patch, rev => rev.push(f.baseSha)), /Git push failed/);
  assert.equal(f.git(f.bare, "rev-parse", `refs/heads/${f.headRef}`).trim(), firstSha);
  const secondSha = await withScratchGit(f.remote, second.manifest, second.patch, async rev => {
    await rev.push(firstSha);
    return rev.sha;
  });
  assert.notEqual(secondSha, firstSha);
  assert.equal(f.git(f.bare, "rev-parse", `refs/heads/${f.headRef}`).trim(), secondSha);
  assert.equal(f.git(f.bare, "rev-parse", `${secondSha}^{tree}`).trim(), second.manifest.treeSha);
  assert.equal(f.git(f.bare, "rev-parse", "refs/heads/main").trim(), f.baseSha);
  assert.equal(existsSync(f.marker), false);
});

test("does not run the publishing phase for mismatched tree, invalid patch, or moved base", async t => {
  const f = fixture(t);
  const { manifest, patch } = f.change("candidate");
  const never = async () => { assert.fail("publishing callback unexpectedly ran"); };
  await assert.rejects(withScratchGit(f.remote, { ...manifest, treeSha: f.baseSha }, patch, never), /approved nonempty change/);
  await assert.rejects(withScratchGit(f.remote, manifest, Buffer.from("malformed patch\n"), never), /Git apply failed/);
  f.git(f.work, "commit", "-m", "advance base");
  f.git(f.work, "push", f.bare, "main");
  await assert.rejects(withScratchGit(f.remote, manifest, patch, never), /Fetched base differs/);
  assert.equal(f.git(f.bare, "for-each-ref", "refs/heads/omp-board"), "");
});

test("signed create and update round-trip through the publisher and a real Git remote", async t => {
  const f = fixture(t);
  const policy = { repository: "org/repo", baseRef: "main" };
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  let opened = 0;
  async function branchSha(ref: string): Promise<string | null> {
    return f.git(f.bare, "for-each-ref", "--format=%(objectname)", `refs/heads/${ref}`).trim() || null;
  }
  async function getPullRequest(number: number): Promise<PullRequest> {
    assert.equal(number, opened);
    const headSha = await branchSha(f.headRef);
    assert.ok(headSha, "the exact branch must be pushed before opening or confirming the PR");
    return {
      number, state: "open", draft: true,
      base: { repository: policy.repository, ref: policy.baseRef, sha: f.baseSha },
      head: { repository: policy.repository, ref: f.headRef, sha: headSha },
    };
  }
  const github: GitHub = {
    branchSha, getPullRequest,
    async pullNumbers(ref) { assert.equal(ref, f.headRef); return opened ? [opened] : []; },
    async openDraft(pr) {
      assert.equal(pr.head, f.headRef);
      assert.equal(pr.base, policy.baseRef);
      assert.equal(opened, 0);
      opened = 42;
      return getPullRequest(opened);
    },
  };
  const io: Publisher = {
    now: () => Date.parse("2026-11-27T10:00:05.000Z"),
    connect: () => github,
    withRevision: (m, patch, run) => withScratchGit(f.remote, m, patch, run),
  };
  function candidate(label: string, op?: Manifest["operation"]) {
    const { manifest: workerProposal, patch } = f.change(label);
    const { patchSha256: _, ...intent } = workerProposal;
    if (op) intent.operation = op;
    const manifest = prepare(Buffer.from(JSON.stringify(intent)), patch);
    const signature = sign(null, manifest, privateKey);
    return { manifest, patch, signature, publicKey: Buffer.from(publicKey.export({ type: "spki", format: "pem" })), policy };
  }

  const created = await publish(candidate("first"), io);
  assert.equal(created.number, 42);
  assert.equal(created.headSha, await branchSha(f.headRef));
  const revised = candidate("second", { kind: "update", number: created.number, previousHeadSha: created.headSha });
  const updated = await publish(revised, io);
  assert.equal(updated.number, created.number);
  assert.notEqual(updated.headSha, created.headSha);
  assert.equal(updated.headSha, await branchSha(f.headRef));
  assert.equal(f.git(f.bare, "rev-parse", `${updated.headSha}^{tree}`).trim(), JSON.parse(revised.manifest.toString()).treeSha);
  await assert.rejects(publish(revised, io), /precondition/);
});
