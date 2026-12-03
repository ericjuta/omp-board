import { Effect } from 'effect';
import { checkTime, PATCH_LIMIT, SHA, verifyApproval, type ApprovalInput, type Manifest } from './approval.ts';
import { refused, Refused } from './errors.ts';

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

/**
 * The GitHub reads and one write publication needs, as Promises so a test can
 * inject a disposable adapter. Every call refuses with a legacy sentence.
 */
export interface GitHub {
  branchSha(ref: string): Promise<string | null>;
  pullNumbers(headRef: string, state: 'all' | 'open'): Promise<number[]>;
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

export type PublishResult = { number: number; url: string; headSha: string };

/** Wrap one Promise-returning seam so a rejection becomes the legacy message. */
const attempt = <A>(run: () => Promise<A>, fallback?: string): Effect.Effect<A, Refused> =>
  Effect.tryPromise({
    try: run,
    catch: error => (error instanceof Error && error.message !== '' && fallback === undefined ? refused(error.message) : refused(fallback ?? 'Publisher step failed')),
  });

function assertPr(pr: PullRequest, m: Manifest, number: number, sha: string): void {
  if (pr.number !== number || pr.state !== 'open' || pr.head.repository !== m.repository
    || pr.base.repository !== m.repository || pr.head.ref !== m.headRef || pr.base.ref !== m.baseRef || pr.base.sha !== m.baseSha
    || pr.head.sha !== sha) {
    throw refused('Pull request is not open at the expected repository, refs and head SHA');
  }
}

const assertRefs = (github: GitHub, m: Manifest, head: string | null): Effect.Effect<void, Refused> => Effect.gen(function*() {
  const base = yield* attempt(() => github.branchSha(m.baseRef));
  if (base !== m.baseSha) return yield* refused('Base branch moved; review and approve again');
  const actual = yield* attempt(() => github.branchSha(m.headRef));
  if (actual !== head) return yield* refused('Publisher head branch is not at the approved precondition');
});

const assertOnlyOpenPr = (github: GitHub, m: Manifest, number: number, sha: string): Effect.Effect<void, Refused> => Effect.gen(function*() {
  const prs = yield* attempt(() => github.pullNumbers(m.headRef, 'open'));
  if (prs.length !== 1 || prs[0] !== number) return yield* refused('Head branch must belong to exactly the approved open PR');
  const pr = yield* attempt(() => github.getPullRequest(number));
  assertPr(pr, m, number, sha);
});

function publishEffect(input: ApprovalInput, io: Publisher): Effect.Effect<PublishResult, Refused> {
  return Effect.gen(function*() {
    // Verify and use one snapshot of the bytes. Never reopen worker files after verification.
    if (input.patch.length > PATCH_LIMIT) return yield* refused('Patch exceeds its size limit');
    const patch = Buffer.from(input.patch);
    const context = yield* Effect.context<never>();
    const m = yield* Effect.try({ try: () => verifyApproval({ ...input, patch }, io.now()), catch: error => (error instanceof Error ? refused(error.message) : refused('Approval verification failed')) });
    const github = io.connect(m.repository);
    const op = m.operation;
    const previous = op.kind === 'create' ? null : op.previousHeadSha;
    const revisionRunner = (revision: Revision): Promise<PublishResult> =>
      Effect.runPromiseWith(context)(publishRevision({ github, m, op, previous, revision, io }));
    // A callback refusal keeps its own sentence; only an unexpected rejection is generic.
    return yield* Effect.tryPromise({
      try: () => io.withRevision(m, patch, revisionRunner),
      catch: error => (error instanceof Error ? refused(error.message) : refused('Publication failed')),
    });
  });
}

/** The publish body shared by both operations, refusing with legacy sentences. */
function publishRevision({ github, m, op, previous, revision, io }: {
  github: GitHub;
  m: Manifest;
  op: Manifest['operation'];
  previous: string | null;
  revision: Revision;
  io: Publisher;
}): Effect.Effect<PublishResult, Refused> {
  return Effect.gen(function*() {
    if (!SHA.test(revision.sha) || revision.sha === previous) return yield* refused('Invalid or unchanged publication commit');
    yield* assertRefs(github, m, previous);
    if (op.kind === 'create') {
      const used = yield* attempt(() => github.pullNumbers(m.headRef, 'all'));
      if (used.length !== 0) return yield* refused('Head branch was already used for a pull request');
    } else {
      yield* assertOnlyOpenPr(github, m, op.number, op.previousHeadSha);
    }
    yield* Effect.try({ try: () => checkTime(m, io.now()), catch: error => error as Refused });
    yield* Effect.tryPromise({
      try: () => revision.push(previous),
      catch: error => refused(`Branch push did not confirm success; no PR write attempted. Inspect GitHub before retrying (${error instanceof Error ? error.message : 'unknown'})`),
    });
    return yield* publishPushed({ github, m, op, revision, io });
  });
}

/** After the branch is pushed: create or confirm the PR, or say the write is unconfirmed. */
function publishPushed({ github, m, op, revision, io }: {
  github: GitHub;
  m: Manifest;
  op: Manifest['operation'];
  revision: Revision;
  io: Publisher;
}): Effect.Effect<PublishResult, Refused> {
  const unconfirmed = (cause: Refused) => refused(`Branch pushed at ${revision.sha}, but PR publication is unconfirmed; inspect GitHub before any further writes (${cause.message})`);
  return (op.kind === 'create'
    ? Effect.gen(function*() {
      const used = yield* attempt(() => github.pullNumbers(m.headRef, 'all'));
      if (used.length !== 0) return yield* refused('A PR appeared for the head branch');
      yield* assertRefs(github, m, revision.sha);
      yield* Effect.try({ try: () => checkTime(m, io.now()), catch: error => error as Refused });
      const pr = yield* attempt(() => github.openDraft({ head: m.headRef, base: m.baseRef, title: op.title, body: op.body }));
      yield* Effect.try({ try: () => assertPr(pr, m, pr.number, revision.sha), catch: error => error as Refused });
      if (!pr.draft) return yield* refused('GitHub did not return a draft PR');
      return { number: pr.number, url: `https://github.com/${m.repository}/pull/${pr.number}`, headSha: revision.sha };
    })
    // Updating the head branch updates the PR. Do not edit its metadata or reopen it.
    : Effect.gen(function*() {
      yield* assertRefs(github, m, revision.sha);
      yield* assertOnlyOpenPr(github, m, op.number, revision.sha);
      return { number: op.number, url: `https://github.com/${m.repository}/pull/${op.number}`, headSha: revision.sha };
    })).pipe(Effect.mapError(unconfirmed));
}

export function publish(input: ApprovalInput, io: Publisher): Promise<PublishResult>;
export function publish(io: Publisher): (input: ApprovalInput) => Promise<PublishResult>;
export function publish(...args: unknown[]): unknown {
  const [input, io] = (args.length === 1 ? [args[1], args[0]] : args) as [ApprovalInput, Publisher];
  return Effect.runPromise(publishEffect(input, io)).catch((error: unknown) => {
    throw error instanceof Error ? error : new Error('Publication failed');
  });
}
