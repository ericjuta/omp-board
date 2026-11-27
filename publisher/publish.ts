import { checkTime, PATCH_LIMIT, SHA, verifyApproval, type Manifest } from "./approval.ts";

interface PrRef {
  repository: string | null;
  ref: string;
  sha: string;
}

export interface PullRequest {
  number: number;
  state: string;
  draft: boolean;
  base: PrRef;
  head: PrRef;
}

export interface GitHub {
  branchSha(ref: string): Promise<string | null>;
  pullNumbers(headRef: string, state: "all" | "open"): Promise<number[]>;
  getPullRequest(number: number): Promise<PullRequest>;
  openDraft(pr: { head: string; base: string; title: string; body: string }): Promise<PullRequest>;
}

export interface Revision {
  sha: string;
  // Compare-and-swap against the exact old OID (null means branch must not exist).
  push(previous: string | null): Promise<void>;
}

export interface Publisher {
  now(): number;
  connect(repository: string): GitHub;
  withRevision<T>(manifest: Manifest, patch: Buffer, run: (revision: Revision) => Promise<T>): Promise<T>;
}

function assertPr(pr: PullRequest, m: Manifest, number: number, sha: string): void {
  if (pr.number !== number || pr.state !== "open" || pr.head.repository !== m.repository
    || pr.base.repository !== m.repository || pr.head.ref !== m.headRef || pr.base.ref !== m.baseRef || pr.base.sha !== m.baseSha
    || pr.head.sha !== sha) {
    throw new Error("Pull request is not open at the expected repository, refs and head SHA");
  }
}

async function assertRefs(github: GitHub, m: Manifest, head: string | null): Promise<void> {
  if (await github.branchSha(m.baseRef) !== m.baseSha) throw new Error("Base branch moved; review and approve again");
  if (await github.branchSha(m.headRef) !== head) throw new Error("Publisher head branch is not at the approved precondition");
}

async function assertOnlyOpenPr(github: GitHub, m: Manifest, number: number, sha: string): Promise<void> {
  const prs = await github.pullNumbers(m.headRef, "open");
  if (prs.length !== 1 || prs[0] !== number) throw new Error("Head branch must belong to exactly the approved open PR");
  assertPr(await github.getPullRequest(number), m, number, sha);
}

export async function publish(input: Parameters<typeof verifyApproval>[0], io: Publisher): Promise<{
  number: number;
  url: string;
  headSha: string;
}> {
  // Verify and use one snapshot of the bytes. Never reopen worker files after verification.
  if (input.patch.length > PATCH_LIMIT) throw new Error("Patch exceeds its size limit");
  const patch = Buffer.from(input.patch);
  const m = verifyApproval({ ...input, patch }, io.now());
  const github = io.connect(m.repository);
  const op = m.operation;
  const previous = op.kind === "create" ? null : op.previousHeadSha;
  return io.withRevision(m, patch, async revision => {
    if (!SHA.test(revision.sha) || revision.sha === previous) throw new Error("Invalid or unchanged publication commit");
    await assertRefs(github, m, previous);
    if (op.kind === "create") {
      if ((await github.pullNumbers(m.headRef, "all")).length) throw new Error("Head branch was already used for a pull request");
    } else {
      await assertOnlyOpenPr(github, m, op.number, op.previousHeadSha);
    }
    checkTime(m, io.now());
    try {
      await revision.push(previous);
    } catch (error) {
      throw new Error("Branch push did not confirm success; no PR write attempted. Inspect GitHub before retrying", { cause: error });
    }

    try {
      let number: number;
      if (op.kind === "create") {
        if ((await github.pullNumbers(m.headRef, "all")).length) throw new Error("A PR appeared for the head branch");
        await assertRefs(github, m, revision.sha);
        checkTime(m, io.now());
        const pr = await github.openDraft({ head: m.headRef, base: m.baseRef, title: op.title, body: op.body });
        assertPr(pr, m, pr.number, revision.sha);
        if (!pr.draft) throw new Error("GitHub did not return a draft PR");
        number = pr.number;
      } else {
        // Updating the head branch updates the PR. Do not edit its metadata or reopen it.
        await assertRefs(github, m, revision.sha);
        number = op.number;
        await assertOnlyOpenPr(github, m, number, revision.sha);
      }
      return { number, url: `https://github.com/${m.repository}/pull/${number}`, headSha: revision.sha };
    } catch (error) {
      throw new Error(`Branch pushed at ${revision.sha}, but PR publication is unconfirmed; inspect GitHub before any further writes`, { cause: error });
    }
  });
}
