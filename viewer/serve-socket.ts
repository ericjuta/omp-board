// Run under systemd with a private RuntimeDirectory and UMask=0077.
import { Array as Arr, Effect, FileSystem, Option, Path, String as Str } from 'effect';
import { boardReader, viewerServer } from './server.ts';
import { Refused } from './errors.ts';
import { runtime } from './runtime.ts';

export interface ServeConfig {
  authority: string;
  login?: string;
  tags: string[];
}

// Serve never gives a tagged device a login, so a tag the operator names here is
// the only way to admit one. Tags come from the tailnet policy, never the request.
const TAG = /^tag:[a-z0-9][a-z0-9-]{0,62}$/;

const refused = (message: string) => Refused.make({ message });

/**
 * Validate the unit's environment before anything is opened. Throws the message
 * the operator must act on; a wrong setting never starts a listener.
 */
export function parseServeConfig(env: NodeJS.ProcessEnv): ServeConfig {
  const { VIEWER_AUTHORITY: authority, VIEWER_LOGIN: login, VIEWER_DEVICE_TAGS: rawTags, VIEWER_SERVE_PORT: raw = '11443' } = env;
  const port = Number(raw);
  if (!/^[1-9]\d{0,4}$/.test(raw) || port > 65535) throw new Error('Invalid VIEWER_SERVE_PORT');

  const suffix = port === 443 ? '' : `:${port}`;
  // The authority is `<hostname>` on 443 and `<hostname>:<port>` everywhere else.
  const [hostname] = authority === undefined ? [] : Str.split(authority, ':');
  if (hostname === undefined || hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(hostname) ||
      authority !== hostname + suffix) {
    throw new Error('VIEWER_AUTHORITY must be a *.ts.net hostname with the configured HTTPS port (omitted for 443)');
  }
  const tags = typeof rawTags === 'string' && Str.trim(rawTags) !== ''
    ? [...new Set(Arr.map(Str.split(rawTags, ','), Str.trim))]
    : [];
  if (tags.length > 20 || Arr.some(tags, tag => !TAG.test(tag))) {
    throw new Error('VIEWER_DEVICE_TAGS must be comma-separated tailnet tags such as tag:eric-macbook');
  }
  // A login admits user-owned devices; a tag admits tagged ones, which Serve can
  // never name by login. One of the two has to admit a request.
  if ((login === undefined || login === '') && tags.length === 0) {
    throw new Error('Set VIEWER_LOGIN to the exact Tailscale login, or VIEWER_DEVICE_TAGS');
  }
  return { authority, login: login ?? '', tags };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Start the socket only when this module is the launch path. Node resolves the
 * module through symlinks, so the launch path is resolved the same way: a
 * checkout reached through a symlink would otherwise start nothing and exit 0.
 */
const launch: Effect.Effect<boolean, Refused, FileSystem.FileSystem | Path.Path> = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entry = process.argv[1];
  if (entry === undefined || entry === '') return false;
  const resolved = yield* fs.realPath(entry).pipe(Effect.mapError(() => refused('The launch path could not be resolved')));
  const self = yield* path.toFileUrl(resolved).pipe(Effect.mapError(() => refused('The launch path is not a file path')));
  if (self.href !== import.meta.url) return false;

  const env = process.env;
  // Configuration is validated first: its error names the setting the operator must fix.
  const serve = yield* Effect.try({ try: () => parseServeConfig(env), catch: error => refused(message(error)) });
  // systemd supplies the private runtime directory this unit declares.
  const dir = env.RUNTIME_DIRECTORY;
  if (dir === undefined || dir === '') return yield* refused('The unit must declare RuntimeDirectory= for the private socket');
  const info = yield* fs.stat(dir).pipe(Effect.mapError(() => refused('The private socket directory is missing')));
  // Serve runs under systemd on Linux, where the UID call exists; elsewhere no
  // directory can be owned by this process.
  const uid = process.getuid?.();
  const owner = Option.getOrUndefined(info.uid);
  if (info.type !== 'Directory' || uid === undefined || owner !== uid || (info.mode & 0o077) !== 0) {
    return yield* refused('Private socket directory owned by the viewer UID required');
  }
  process.umask(0o077);
  viewerServer(boardReader({ channel: env.VIEWER_CHANNEL, repoOwner: env.VIEWER_REPO_OWNER, boardPort: 4100 }), { serve }).listen(path.join(dir, 'viewer.sock'));
  return true;
});

// A failure before the listener exists must exit non-zero: systemd reports the
// unit as failed and the message names the setting to fix. A listener error
// after the server is listening surfaces as an uncaught exception, as before.
runtime.runPromise(launch).catch((error: unknown) => {
  process.stderr.write(`${message(error)}\n`);
  process.exitCode = 1;
});
