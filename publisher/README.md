# Exact-revision PR publisher

An opt-in, one-shot operator CLI. A worker may produce a Git patch and review evidence, but neither a Board reply, a task status, nor an agent review can authorize publication. Only an Ed25519 signature from the separately trusted approver can. There is no Board integration, background polling, or unattended mode.

## Set up the trust boundary

- Run the publisher from a **trusted checkout** in a separate Linux account or container (Node 22.18+, a maintained `/usr/bin/git`). No worker may access that account, its environment, binaries, trust files, or GitHub credential. Import only artifact bytes, not the worker checkout, Git config, hooks, or executable scripts.
- Create one publisher-private policy file per repository, e.g. `{"repository":"owner/repo","baseRef":"main"}`. Keep the policy, its directory, the pinned approver *public* key, and their CLI paths under operator control. Do not accept them from a worker or Board event. The policy permits one base branch and only `omp-board/<slug>` head branches in that same GitHub.com repository.
- Use a repository-scoped GitHub App installation token or fine-grained token, with **Contents: write** and **Pull requests: write**. Supply it only to the publisher as `OMP_PUBLISH_GITHUB_TOKEN`; don't pass it as an argument or put it in an artifact. The approver's signing key lives separately and does not need a GitHub credential.
- Reserve the `omp-board/*` branches for this publisher in GitHub rules; protect the base independently. Allow the publisher to replace its own approved head branches (updates use an exact force-with-lease). Use one publisher policy path and do not let other actors push, delete, reuse, or share those branches across PRs. GitHub can run Actions/webhooks on pushes and even draft PRs. Before enabling publication, disable those triggers for this code or verify that they cannot expose secrets or run worker changes with privileges. A draft is not a sandbox.

On the trusted approver host, generate a dedicated key once, and provision only `approver.pem` to the publisher:

```sh
umask 077
openssl genpkey -algorithm ED25519 -out approver-private.pem
openssl pkey -in approver-private.pem -pubout -out approver.pem
```

## Review and publish

1. Export a **complete** Git patch against the exact GitHub base commit, not an incremental diff from the old PR head, plus the expected result tree. For example, in a disposable worker checkout with the candidate already staged:

   ```sh
   git diff --cached --full-index --binary --no-ext-diff --no-textconv "$BASE_SHA" -- > candidate.patch
   git write-tree
   ```

   The approver should review a stable copy of the exact patch (including binary changes, file modes and deletions), the base and resulting tree, the destination, and the test evidence independently of the worker's claims. Do not run the patch or worker-provided commands on the approver or publisher host.

2. Fill in `intent.json` on the approver host. Replace the example IDs and use a current UTC timestamp with milliseconds for `approvedAt`. Set `expiresAt` no more than 24 hours later; prefer a short window.

   ```json
   {
     "version": 1,
     "repository": "owner/repo",
     "baseRef": "main",
     "baseSha": "1111111111111111111111111111111111111111",
     "headRef": "omp-board/task-42",
     "treeSha": "2222222222222222222222222222222222222222",
     "approvedAt": "2026-01-01T12:00:00.000Z",
     "expiresAt": "2026-01-01T13:00:00.000Z",
     "operation": { "kind": "create", "title": "Fix the bug", "body": "Reviewed patch for task 42." }
   }
   ```

   For an update use `"operation": { "kind": "update", "number": 42, "previousHeadSha": "<exact 40-character current PR head>" }`. An update only changes that open PR's approved head branch; it does not edit title/body, reopen, mark ready, or merge. A create uses a fresh branch and always opens a draft.

3. Prepare and sign **the reviewed bytes**. `prepare` is offline, inserts the SHA-256 of the raw patch, and emits canonical JSON. Check the approval fields and patch digest before signing. Do not reformat the output or regenerate the patch after signing. The signature is a raw 64-byte file.

   ```sh
   node publisher/cli.ts prepare intent.json candidate.patch > approval.json
   sha256sum candidate.patch  # compare to patchSha256 in approval.json
   openssl pkeyutl -sign -rawin -inkey approver-private.pem -in approval.json -out approval.sig
   ```

4. Transfer `approval.json`, `candidate.patch`, and `approval.sig` (a regular file each) to the publisher. With the publisher-only token loaded, run:

   ```sh
   node publisher/cli.ts publish /trusted/policy.json /trusted/approver.pem approval.json candidate.patch approval.sig
   ```

   Success prints JSON containing the PR number, URL, and exact committed `headSha`. Record these with the signed manifest. Any changed patch/base/destination requires fresh approval. Rotate the pinned public key to invalidate all approvals made by the old key.

## Guarantees and failure handling

Publication checks the signature, scope, expiry, patch digest and exact base before any GitHub write. A disposable bare Git repository applies the patch to an index, verifies the resulting tree, and makes one commit with the approved base as parent. It never checks out, builds, or runs worker code or reads worker Git configuration. GitHub reads validate the refs and PR identity; the only Git push targets the signed head with a lease (absent for create, exact previous head for update). The local `<policy>.lock` serializes invocations using that policy file. Do not remove a stale lock until you have verified there is no live publisher.

The Git push and GitHub PR API are not one transaction. GitHub accepts branch names, not a conditional compare-and-swap for the base or PR state. The publisher checks before and after the push and checks the resulting PR; these checks detect drift they observe but do not prevent other GitHub actors from changing the base or PR between calls. An error, timeout, or moved base after a push can leave a branch, a changed head, or a newly created PR. **Do not retry blindly**: inspect the refs and PR on GitHub, then use an explicitly authorized recovery or a fresh approval as needed. The CLI does not automatically roll back, delete a branch, or retry a mutation. Preserve the exclusive head namespace and do not reset refs to make an old approval reusable.

## Local verification (no credentials or live GitHub)

```sh
npx --no-install tsc -p publisher
node --test publisher/*.test.ts
```

The tests use disposable local Git repositories and mocked GitHub responses. They cover valid creates and updates, missing/forged/expired approvals, changed patches and targets, stale or shared PR heads, real Git lease failures, ignored Git config/hooks, and partial failures.
