import { Array as Arr, Chunk, Duration, Effect, Exit, FileSystem, Schema, Stream, String as Str } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { SHA, type Manifest } from './approval.ts';
import { refused, Refused } from './errors.ts';
import type { Publisher, Revision } from './publish.ts';
import { runtime } from './runtime.ts';

interface Remote {
  url: string;
  protocol: 'https' | 'file';
  token?: string;
}

const gitEnv = (scratch: string, m: Manifest, remote: Remote): Record<string, string> => {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    HOME: scratch,
    XDG_CONFIG_HOME: scratch,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: remote.protocol,
    GIT_AUTHOR_NAME: 'OMP Board Publisher',
    GIT_AUTHOR_EMAIL: 'publisher@omp-board.invalid',
    GIT_AUTHOR_DATE: m.approvedAt,
    GIT_COMMITTER_NAME: 'OMP Board Publisher',
    GIT_COMMITTER_EMAIL: 'publisher@omp-board.invalid',
    GIT_COMMITTER_DATE: m.approvedAt,
  };
  // Only network Git commands receive a token; never put it in a URL, argv, or repo config file.
  if (remote.token !== undefined) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${remote.token}`).toString('base64')}`;
  }
  return env;
};

const maxBuffer = 512 * 1024;

/** One Git command, returning stdout only: a failure never surfaces child output. */
function gitEffect(scratch: string, env: Record<string, string>, args: string[], input?: Uint8Array): Effect.Effect<string, Refused, ChildProcessSpawner.ChildProcessSpawner> {
  const fail = refused(`Git ${args[0]} failed`);
  return Effect.scoped(Effect.gen(function*() {
    const handle = yield* ChildProcess.make('/usr/bin/git', [
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'http.followRedirects=false',
      '-c', 'fetch.fsckObjects=true',
      ...args,
    ], {
      cwd: scratch,
      env,
      extendEnv: false,
      stdin: input === undefined ? 'ignore' : 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
      killSignal: 'SIGKILL',
    }).pipe(Effect.timeout(Duration.seconds(60)), Effect.mapError(() => fail));
    if (input !== undefined) {
      yield* Effect.forkScoped(Stream.run(Stream.make(input), handle.stdin).pipe(Effect.ignore));
    }
    const [chunks, exit] = yield* Effect.all([
      Stream.runCollect(handle.stdout).pipe(Effect.orElseSucceed(() => Chunk.empty<Uint8Array>())),
      Effect.exit(handle.exitCode),
    ], { concurrency: 'unbounded' });
    // The spawner succeeds with a nonzero exit code; only a signal makes it fail.
    if (Exit.isFailure(exit) || exit.value !== 0) return yield* fail;
    const joined = Chunk.reduce(Chunk.fromIterable(chunks), Buffer.alloc(0), (acc, chunk) => Buffer.concat([acc, chunk]));
    if (joined.length > maxBuffer) return yield* fail;
    return joined.toString('utf8');
  }));
}

/** A callback refusal keeps its own sentence; an unexpected rejection gets the fallback. */
const attempt = <A>(run: () => Promise<A>, message: string): Effect.Effect<A, Refused> =>
  Effect.tryPromise({
    try: run,
    catch: error => (Schema.is(Refused)(error) ? error : refused(error instanceof Error && error.message !== '' ? error.message : message)),
  });

/** The scratch repository and the one operation publication runs inside it. */
function scratchEffect<T>(remote: Remote, manifest: Manifest, patch: Buffer, run: (revision: Revision) => Promise<T>): Effect.Effect<T, Refused, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem;
    const scratch = yield* fs.makeTempDirectory({ prefix: 'omp-publisher-' }).pipe(Effect.mapError(() => refused('Cannot create a scratch repository')));
    const env = gitEnv(scratch, manifest, remote);
    const git = (args: string[], input?: Uint8Array) => gitEffect(scratch, env, args, input);
    const oid = (args: string[], input?: Uint8Array): Effect.Effect<string, Refused, ChildProcessSpawner.ChildProcessSpawner> =>
      git(args, input).pipe(Effect.map(Str.trim), Effect.filterOrFail(
        value => SHA.test(value),
        () => refused(`Invalid object ID from Git ${args[0]}`),
      ));
    return yield* Effect.gen(function*() {
      yield* git(['init', '--bare', '--template=', '--object-format=sha1']);
      yield* git(['fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', remote.url, `refs/heads/${manifest.baseRef}`]);
      const base = yield* oid(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
      if (base !== manifest.baseSha) return yield* refused('Fetched base differs from approved base; review and approve again');
      const baseTree = yield* oid(['rev-parse', '--verify', 'FETCH_HEAD^{tree}']);
      yield* git(['read-tree', base]);
      yield* git(['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], patch);
      const tree = yield* oid(['write-tree']);
      if (tree !== manifest.treeSha || tree === baseTree) return yield* refused('Patch does not produce the approved nonempty change to the tree');
      const sha = yield* oid(['commit-tree', tree, '-p', base, '-m', 'OMP Board: publish approved revision']);
      return yield* attempt(() => run({
        sha,
        push: (previous) => pushEffect(git, remote, manifest, sha, previous),
      }), 'Publication callback failed');
    }).pipe(Effect.ensuring(fs.remove(scratch, { recursive: true, force: true }).pipe(Effect.ignore)));
  });
}

/** Push the exact commit, requiring Git's own receipt for that ref update. */
function pushEffect(git: (args: string[], input?: Uint8Array) => Effect.Effect<string, Refused, ChildProcessSpawner.ChildProcessSpawner>, remote: Remote, manifest: Manifest, sha: string, previous: string | null): Promise<void> {
  const ref = `refs/heads/${manifest.headRef}`;
  const program = git(['push', '--no-verify', '--no-follow-tags', '--recurse-submodules=no', '--porcelain',
    `--force-with-lease=${ref}:${previous ?? ''}`, '--', remote.url, `${sha}:${ref}`]).pipe(Effect.flatMap(output => {
    // Even with --force-with-lease, Git can report "up to date" after a concurrent push of the same SHA.
    const receipt = Arr.filter(
      Arr.map(Str.split('\n')(output), line => Str.split('\t')(line)),
      pairs => pairs[1] === `${sha}:${ref}`,
    );
    const accepted: readonly string[] = previous === null ? ['*'] : [' ', '+'];
    const code = receipt.length === 1 ? receipt[0][0] : undefined;
    if (code === undefined || !accepted.includes(code)) return Effect.fail(refused('Git did not confirm an exact leased ref update'));
    return Effect.void;
  }));
  return runWithRuntime(program);
}

/** Run a Git program on the module runtime, rethrowing the legacy message. */
export function withScratchGit<T>(remote: Remote, manifest: Manifest, patch: Buffer, run: (revision: Revision) => Promise<T>): Promise<T>;
export function withScratchGit<T>(manifest: Manifest, patch: Buffer, run: (revision: Revision) => Promise<T>): (remote: Remote) => Promise<T>;
export function withScratchGit(...args: unknown[]): unknown {
  const [remote, manifest, patch, run] = (args.length === 3 ? [args[3], args[0], args[1], args[2]] : args) as [Remote, Manifest, Buffer, (revision: Revision) => Promise<unknown>];
  return runWithRuntime(scratchEffect(remote, manifest, patch, run));
}

export function githubRevision(token: string): Publisher['withRevision'] {
  return (m, patch, run) => withScratchGit({ url: `https://github.com/${m.repository}.git`, protocol: 'https', token }, m, patch, run);
}

function runWithRuntime<A>(program: Effect.Effect<A, Refused, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner>): Promise<A> {
  return runtime.runPromise(program).catch((error: unknown) => {
    throw error instanceof Error ? error : new Error('Publisher Git failed');
  });
}
