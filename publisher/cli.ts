import { Effect, Schema } from 'effect';
import { MANIFEST_LIMIT, PATCH_LIMIT, parsePolicy, prepare, readBounded } from './approval.ts';
import { githubRevision } from './git.ts';
import { checkToken, github } from './github.ts';
import { publish } from './publish.ts';
import { FileSystem } from 'effect';
import { runtime } from './runtime.ts';
import { refused, Refused } from './errors.ts';

const usage = `Usage:
  node publisher/cli.ts prepare INTENT.json PATCH > APPROVAL.json
  node publisher/cli.ts publish POLICY.json APPROVER.pem APPROVAL.json PATCH SIGNATURE`;

const env = (): NodeJS.ProcessEnv => process.env;
const encodeJson = (value: unknown): string => Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(value));

const attempt = <A>(run: () => Promise<A>, message: string): Effect.Effect<A, Refused> => Effect.tryPromise({
  try: run,
  catch: error => refused(error instanceof Error ? error.message : message),
});

/** Take the one policy lock, refusing a second invocation. */
const lock = (policyPath: string): Effect.Effect<{ release: Effect.Effect<void> }, Refused, FileSystem.FileSystem> => Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = `${policyPath}.lock`;
  const acquire = fs.makeDirectory(path, { mode: 0o700 }).pipe(Effect.mapError(error =>
    error.reason._tag === 'AlreadyExists'
      ? refused('Publisher policy is locked; check for an in-flight or interrupted publish')
      : refused('Cannot lock the publisher policy')));
  yield* acquire;
  return { release: fs.remove(path, { recursive: true, force: true }).pipe(Effect.ignore) };
});

function publishCommand([policyPath, keyPath, approvalPath, patchPath, signaturePath]: readonly string[]): Effect.Effect<string, Refused, FileSystem.FileSystem> {
  return Effect.gen(function*() {
    const policy = yield* attempt(() => readBounded(policyPath, MANIFEST_LIMIT), 'Cannot read the publisher policy').pipe(
      Effect.flatMap(bytes => Effect.try({ try: () => parsePolicy(bytes), catch: error => refused(error instanceof Error ? error.message : 'Cannot read the publisher policy') })));
    const publicKey = yield* attempt(() => readBounded(keyPath, 4096), 'Cannot read the approver key');
    const token = yield* Effect.try({ try: () => checkToken(env().OMP_PUBLISH_GITHUB_TOKEN), catch: () => refused('Set OMP_PUBLISH_GITHUB_TOKEN in the publisher environment') });
    const manifest = yield* attempt(() => readBounded(approvalPath, MANIFEST_LIMIT), 'Cannot read the approval');
    const patch = yield* attempt(() => readBounded(patchPath, PATCH_LIMIT), 'Cannot read the patch');
    const signature = yield* attempt(() => readBounded(signaturePath, 64), 'Cannot read the signature');
    const held = yield* lock(policyPath);
    return yield* Effect.gen(function*() {
      const result = yield* attempt(() => publish({
        policy,
        publicKey,
        manifest,
        patch,
        signature,
      }, {
        connect: (repository: string) => github(repository, token)(globalThis.fetch),
        withRevision: githubRevision(token),
        now: Date.now,
      }), 'Publish failed');
      return encodeJson(result);
    }).pipe(Effect.ensuring(held.release));
  });
}

/** What the CLI writes: `prepare` emits exact bytes, everything else one JSON line. */
type Output = { text: string; exact: boolean };

function main(args: readonly string[]): Effect.Effect<Output, Refused, FileSystem.FileSystem> {
  return Effect.gen(function*() {
    const [command, ...rest] = args;
    if (command === '--help' && rest.length === 0) return { text: usage + '\n', exact: false };
    if (command === 'prepare' && rest.length === 2) {
      const intent = yield* attempt(() => readBounded(rest[0], MANIFEST_LIMIT), 'Cannot read the intent');
      const patch = yield* attempt(() => readBounded(rest[1], PATCH_LIMIT), 'Cannot read the patch');
      return { text: prepare(intent, patch).toString('utf8'), exact: true };
    }
    if (command !== 'publish' || rest.length !== 5) return yield* refused(usage);
    return { text: (yield* publishCommand(rest)) + '\n', exact: false };
  });
}

const program = Effect.gen(function*() {
  const output = yield* main(process.argv.slice(2));
  // `prepare` must emit the exact bytes that get signed, so it alone writes no newline.
  yield* Effect.sync(() => { process.stdout.write(output.text); });
});

// Print only the top-level diagnostic (and one sanitized internal cause), without stacks or child responses.
runtime.runPromise(program).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unexpected error';
  const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : '';
  // Outside Effect code, at the process edge: the top-level diagnostic only.
  process.stderr.write(`Publisher: ${encodeJson(message + cause)}\n`);
  process.exitCode = 1;
});
