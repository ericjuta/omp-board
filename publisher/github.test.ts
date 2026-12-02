import assert from "node:assert/strict";
import { test  } from '@effect/vitest';
import { github } from "./github.ts";

const sha = "1".repeat(40);
const repository = "org/repo";
const head = "omp-board/task-1";
const base = "release/main";
const gitRef = { ref: `refs/heads/${head}`, object: { type: "commit", sha } };
const pr = {
  number: 47, state: "open", draft: true,
  head: { ref: head, sha, repo: { full_name: "Org/Repo" } },
  base: { ref: base, sha, repo: { full_name: "Org/Repo" } },
};

test("GitHub requests address exact refs and scoped PR lists, and only create a draft", async () => {
  const calls: { url: URL; body: RequestInit["body"]; method: string | undefined }[] = [];
  const replies = [Response.json(gitRef), Response.json([pr, { number: 48 }]), Response.json(pr), Response.json(pr, { status: 201 })];
  const adapter = github(repository, "fake_token", async (url, options) => {
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("Authorization"), "Bearer fake_token");
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, "https://api.github.com");
    calls.push({ url: parsed, body: options?.body, method: options?.method });
    return replies.shift()!;
  });
  assert.equal(await adapter.branchSha(head), sha);
  assert.deepEqual(await adapter.pullNumbers(head, "open"), [47, 48]);
  assert.equal((await adapter.getPullRequest(pr.number)).head.repository, repository);
  const create = { head, base, title: "Revise", body: "Published exact revision" };
  assert.equal((await adapter.openDraft(create)).draft, true);
  assert.deepEqual(calls.map(c => [c.method, c.url.pathname]), [
    ["GET", `/repos/${repository}/git/ref/heads/${head}`], ["GET", `/repos/${repository}/pulls`],
    ["GET", `/repos/${repository}/pulls/47`], ["POST", `/repos/${repository}/pulls`],
  ]);
  assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), { state: "open", head: `org:${head}`, per_page: "2" });
  assert.deepEqual(JSON.parse(String(calls[3].body)), { ...create, draft: true, maintainer_can_modify: false });
});

test("only a genuine 404 means a missing ref; malformed/API failures are not treated as absence", async () => {
  const replies = [
    new Response(null, { status: 404 }), Response.json(null), Response.json([gitRef]),
    Response.json({ ...gitRef, ref: `refs/heads/${head}-different` }),
    new Response("secret detail", { status: 403 }), Response.json([{ number: "47" }]),
  ];
  const adapter = github(repository, "fake_token", async () => replies.shift()!);
  assert.equal(await adapter.branchSha(head), null);
  await assert.rejects(adapter.branchSha(head), /invalid JSON/);
  await assert.rejects(adapter.branchSha(head), /Unexpected GitHub response/);
  await assert.rejects(adapter.branchSha(head), /Invalid GitHub branch response/);
  await assert.rejects(adapter.branchSha(head), { message: "GitHub returned HTTP 403" });
  await assert.rejects(adapter.pullNumbers(head, "all"), /Invalid GitHub PR number/);
});
