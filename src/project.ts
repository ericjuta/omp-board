import { InvalidInput } from './errors.ts';
import { Effect, FileSystem, String as Str } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { repoChannel, taskChannel } from './command.ts';
import { configBase } from './endpoint.ts';
import { runtime } from './runtime.ts';
import { path } from './path.ts';

// One atomic record per canonical checkout. Never consult tracked project settings.
const record = (root: string, env: NodeJS.ProcessEnv) => Effect.gen(function*() {
  const digest = yield* Digest.Digest;
  const key = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(root));
  return path.join(configBase(env), 'omp-board', 'projects', key);
});

type Project = { root: string; env?: NodeJS.ProcessEnv };
export function saveProject({ root, channel, env = process.env }: Project & { channel?: string }) {
  if (root === '') return Promise.reject(new Error('Run this command inside a Git checkout.'));
  return runtime.runPromise(Effect.gen(function*() {
    const file = yield* record(root, env);
    const fs = yield* FileSystem.FileSystem;
    if (channel === undefined) return yield* fs.remove(file, { force: true });
    yield* Effect.try({ try: () => taskChannel(channel), catch: () => InvalidInput.make({message: 'Expected a named channel such as omp/project.'}) });
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${SecureRandom.uuidV4Unsafe()}`;
    yield* fs.writeFileString(temp, `${channel}\n`, { flag: 'wx', mode: 0o600 }).pipe(
      Effect.andThen(fs.rename(temp, file)), Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)));
  }));
}

export function gitRoot(git: (args: string[]) => Promise<string>) {
  return git(['rev-parse', '--show-toplevel']).then(output => {
    const root = Str.replace(/\r?\n$/, '')(output);
    return root === '' ? '' : runtime.runPromise(Effect.flatMap(FileSystem.FileSystem, fs => fs.realPath(root)));
  });
}

export function resolveProject({ root, origin, explicit, env = process.env }: Project & { origin: () => Promise<string>; explicit?: string }) {
  return Promise.resolve().then(() => {
    if (explicit !== undefined || root === '') return undefined;
    return runtime.runPromise(Effect.gen(function*() {
      const file = yield* record(root, env);
      const fs = yield* FileSystem.FileSystem;
      return (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined;
    }));
  }).then(local => {
    if (explicit !== undefined) return { channel: taskChannel(explicit), source: 'explicit' };
    if (local !== undefined) return { channel: taskChannel(Str.trim(local)), source: 'local' };
    if (env.OMP_BOARD_CHANNEL !== undefined && env.OMP_BOARD_CHANNEL !== '') return { channel: taskChannel(env.OMP_BOARD_CHANNEL), source: 'OMP_BOARD_CHANNEL' };
    return origin().then(remote => ({ channel: repoChannel({ remote, env }), source: (env.OMP_BOARD_REPO_OWNER ?? '') === '' ? 'origin' : 'OMP_BOARD_REPO_OWNER' }));
  });
}

export function viewerLink({ channel, thread, env = process.env }: { channel: string; thread?: string; env?: NodeJS.ProcessEnv }) {
  const base = env.OMP_BOARD_VIEWER_URL;
  if (base === undefined || !URL.canParse(base)) return '';
  const url = new URL(base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username + url.password + url.search + url.hash !== '') return '';
  url.searchParams.set('channel', channel);
  if (thread !== undefined) url.searchParams.set('thread', thread);
  return url.href;
}
