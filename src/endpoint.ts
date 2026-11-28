import { homedir } from 'node:os';
import { Effect, FileSystem, String as Str } from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { EndpointError } from './errors.ts';
import { path } from './path.ts';
import { runtime } from './runtime.ts';
import { localURL } from './types.ts';

// The tool never accepts a destination or token from the model. Only local vb serve
// and explicit Tailscale Serve addresses are supported, never a Vercel team board.
export function configBase(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME;
  const home = env.HOME !== undefined && env.HOME !== '' ? env.HOME : homedir();
  const base = xdg !== undefined && xdg !== '' && path.isAbsolute(xdg) ? xdg : path.join(home, '.config');
  if (!path.isAbsolute(base)) throw new Error('Expected absolute home directory.');
  return base;
}

function configPath(env: NodeJS.ProcessEnv): string {
  return path.join(configBase(env), 'omp-board', 'url');
}

/** The variable that overrides a saved endpoint, or `''` when none is set. */
export function overrideName(env: NodeJS.ProcessEnv): string {
  if (env.OMP_BOARD_URL !== undefined) return 'OMP_BOARD_URL';
  if (env.BOARD_URL !== undefined) return 'BOARD_URL';
  return '';
}

const asError = (cause: unknown) => EndpointError.make({ message: cause instanceof Error ? cause.message : String(cause) });

function writeEndpoint(env: NodeJS.ProcessEnv, input: string): Effect.Effect<string, EndpointError, FileSystem.FileSystem> {
  return Effect.gen(function*() {
    const url = yield* Effect.try({ try: () => validateURL(input), catch: asError });
    const file = configPath(env);
    const temp = file + '.' + SecureRandom.uuidV4Unsafe();
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 }).pipe(Effect.mapError(asError));
    yield* Effect.gen(function*() {
      yield* fs.writeFileString(temp, url + '\n', { flag: 'wx', mode: 0o600 });
      yield* fs.rename(temp, file);
    }).pipe(Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)));
    return url;
  }).pipe(Effect.mapError(asError));
}

/** Save an endpoint for this host. */
export function saveEndpoint(input: string): Promise<string> { return runtime.runPromise(writeEndpoint(process.env, input)); }

/** Save an endpoint in a given environment: `saveEndpointIn(env)(url)`. */
export function saveEndpointIn(env: NodeJS.ProcessEnv): (input: string) => Promise<string> {
  return input => runtime.runPromise(writeEndpoint(env, input));
}

function destinationEffect(env: NodeJS.ProcessEnv): Effect.Effect<{ url: string; source: string }, EndpointError, FileSystem.FileSystem> {
  return Effect.gen(function*() {
    const override = overrideName(env);
    if (override !== '') {
      const value = env[override] ?? '';
      return { url: yield* Effect.try({ try: () => validateURL(value), catch: asError }), source: override };
    }
    const file = configPath(env);
    const fs = yield* FileSystem.FileSystem;
    const exists = yield* fs.exists(file).pipe(Effect.mapError(asError));
    if (!exists) return { url: localURL, source: 'default' };
    const text = yield* fs.readFileString(file).pipe(Effect.mapError(asError));
    return { url: yield* Effect.try({ try: () => validateURL(Str.trim(text)), catch: asError }), source: 'saved' };
  });
}

export function destination(env: NodeJS.ProcessEnv): Promise<{ url: string; source: string }> {
  return runtime.runPromise(destinationEffect(env));
}

export function endpoint(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return runtime.runPromise(destinationEffect(env).pipe(Effect.map(saved => saved.url)));
}

function validateURL(input: string): string {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error('Invalid board URL. Expected a local or tailnet /api/board URL.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && (url.protocol === 'http:' || url.protocol === 'https:');
  const tailnet = Str.endsWith('.ts.net')(url.hostname) && url.protocol === 'https:';
  if (!(loopback || tailnet) || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || !/^\/api\/board\/?$/.test(url.pathname)) {
    throw new Error('Use a loopback or HTTPS *.ts.net URL ending in /api/board; hosted boards are not supported.');
  }
  return `${url.origin}/api/board`;
}

export function sessionProfile(id: string): Promise<string> {
  if (id === '') return Promise.reject(new Error('No OMP session identity available.'));
  return runtime.runPromise(Effect.gen(function*() {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(id));
  })).then(hex => 'omp-' + Str.slice(0, 16)(hex));
}
