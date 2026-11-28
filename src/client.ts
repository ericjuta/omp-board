import { execFile } from 'node:child_process';
import type { ExecFileException } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { configBase } from './endpoint.ts';
import { VbFailure } from './errors.ts';

export type VbResult = { error: ExecFileException | null; stdout: string; stderr: string };

/** The installed vb CLI: the plugin never guesses another board client. */
export function cliPath(): string {
  return join(dirname(createRequire(import.meta.url).resolve('@vercel/board/package.json')), 'dist/cli.mjs');
}

/** The child environment: no provider credentials, no unrelated BOARD_ settings, no project cwd. */
export function vbEnv(parentEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // A relative XDG_CONFIG_HOME is invalid. Do not pass it to vb, which would
  // otherwise resolve its token/lease store relative to the CLI's cwd.
  const env: NodeJS.ProcessEnv = { NO_COLOR: '1', XDG_CONFIG_HOME: configBase(parentEnv) };
  for (const key of ['PATH', 'HOME', 'USER', 'TMPDIR', 'NODE_EXTRA_CA_CERTS']) {
    if (parentEnv[key]) env[key] = parentEnv[key];
  }
  return env;
}

export type VbContext = {
  args: string[];
  stdin: string | undefined;
  timeout: number;
  url: string;
  profile: string;
  env: NodeJS.ProcessEnv;
  cli: string;
  signal: AbortSignal | undefined;
};

/**
 * Run one vb call. The child gets both the caller's AbortSignal and the fiber's
 * signal, so either an OMP cancellation or an Effect interruption kills it.
 * The promise resolves with the process outcome; a rejected setup maps to VbFailure.
 */
export function execVb({ args, stdin, timeout, url, profile, env, cli, signal }: VbContext): Effect.Effect<VbResult, VbFailure> {
  return Effect.tryPromise({
    try: fiberSignal => new Promise<VbResult>(resolve => {
      const child = execFile('node', [cli, '--url', url, '--as', profile, ...args],
        { env, cwd: dirname(cli), signal: signal ? AbortSignal.any([signal, fiberSignal]) : fiberSignal, timeout, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      // Even a CLI which exits before consuming stdin must not raise an uncaught EPIPE.
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin);
    }),
    catch: cause => new VbFailure({ cause }),
  });
}
