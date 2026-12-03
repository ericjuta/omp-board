import { Array as Arr, Effect, Exit, Fiber, FileSystem, Ref, Schema, Stream, String as Str } from 'effect';
import { ChildProcess } from 'effect/process';
import type { ChildProcessSpawner } from 'effect/process';
import { Refused } from './errors.ts';
import { path } from './path.ts';
import { runtime } from './runtime.ts';

export const runtimeMs = 30_000;
export const maxTaskBytes = 8192;
export type Job = { id: string; text: string };
export type Outcome = 'ok' | 'failed' | 'timeout' | 'stopped';
// Receives why a launch did not succeed (failed, timed out or was stopped): its
// exit status, then the last stderrBytes of sandbox stderr reduced to printable
// ASCII. A 'preflight' report comes from the sandbox tooling alone; a 'worker'
// report is untrusted worker output and may quote task text, so it may go to the
// operator's own terminal but never to Board or a shared log.
export type Diagnose = (source: 'preflight' | 'worker', detail: string) => void;
/** A prepared launcher: one call runs one job to its outcome. */
export type RunWorker = (job: Job, stop: AbortSignal, timeout?: number) => Promise<Outcome>;
const stderrBytes = 2048;

const refused = (message: string) => Refused.make({ message });
const encodeJob = (job: Job): string => Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String, text: Schema.String })))(job));

// Classic BPF over seccomp_data. Kill on unexpected ABI (including compat and
// x32); return EPERM for socket creation and io_uring (which can create sockets
// without the socket syscall). Host descriptors the supervisor happened to have
// open are not CLOEXEC, so bwrap passes them into the sandbox; the wrapper below
// closes them before the worker starts.
function socketFilter(): Buffer<ArrayBuffer> {
  const abi = process.arch === 'x64' ? [0xc000003e, 41] :
    process.arch === 'arm64' ? [0xc00000b7, 198] : undefined;
  if (abi === undefined || process.platform !== 'linux') throw new Error('Unsupported sandbox architecture.');
  const [arch, socket] = abi;
  const instructions = [
    [0x20, 0, 0, 4],                  // load arch
    [0x15, 1, 0, arch],
    [0x06, 0, 0, 0x80000000],         // KILL_PROCESS
    [0x20, 0, 0, 0],                  // load syscall number
    [0x35, 0, 1, 0x40000000],         // x32 bit or invalid high number
    [0x06, 0, 0, 0x80000000],
    [0x15, 1, 0, socket],
    [0x15, 0, 1, 425],                // io_uring_setup
    [0x06, 0, 0, 0x00050001],         // ERRNO(EPERM)
    [0x06, 0, 0, 0x7fff0000],         // ALLOW
  ];
  const filter = Buffer.alloc(instructions.length * 8);
  Arr.forEach(instructions, (instruction, i) => {
    const [code, jt, jf, k] = instruction;
    filter.writeUInt16LE(code, i * 8);
    filter.writeUInt8(jt, i * 8 + 2);
    filter.writeUInt8(jf, i * 8 + 3);
    filter.writeUInt32LE(k, i * 8 + 4);
  });
  return filter;
}

type Launch = {
  executable: string;
  input: string;
  signal: AbortSignal;
  deadline: number;
  probe: boolean;
  diagnose: ((detail: string) => void) | undefined;
};

function bwrapArgs(executable: string, probe: boolean): string[] {
  return [
    '--unshare-all', '--unshare-user', '--disable-userns', '--new-session', '--die-with-parent',
    '--cap-drop', 'ALL', '--clearenv', '--seccomp', '3',
    '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind-try', '/usr/lib64', '/usr/lib64', '--proc', '/proc', '--remount-ro', '/proc', '--dev', '/dev',
    '--remount-ro', '/dev', '--size', '16777216', '--tmpfs', '/tmp',
    '--size', '33554432', '--tmpfs', '/work', '--ro-bind', executable, '/worker',
    '--ro-bind-data', '4', '/job', '--remount-ro', '/',
    '--setenv', 'PATH', '/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
    '--setenv', 'LANG', 'C', '--chdir', '/work', '--',
    // Close every descriptor the sandbox inherited beyond stdio before exec'ing
    // the worker: bwrap only closes what it owns, so a supervisor pipe or socket
    // would otherwise survive into the sandbox, and an inherited socket sidesteps
    // the seccomp filter. Enumerate /proc/self/fd so there is no fd ceiling; dash,
    // Ubuntu's sh, cannot address fds above 9, and dispatcher/run already requires
    // bash. The enumeration's own directory fd closes itself harmlessly.
    '/usr/bin/bash', '-c', 'for fd in /proc/self/fd/[0-9]*; do n=${fd##*/}; case $n in 0|1|2) ;; *) eval "exec $n>&-" 2>/dev/null ;; esac; done; exec "$@" </job', 'offline-worker', '/usr/bin/prlimit', '--cpu=25:25', '--as=2147483648:2147483648', '--nproc=64:64',
    '--nofile=128:128', '--fsize=8388608:8388608', '--core=0:0', '--', probe ? '/usr/bin/true' : '/worker',
  ];
}

// latin1 maps one byte to one character, so the printable-ASCII filter leaves no
// terminal escape and no split multi-byte sequence behind.
const printable = (tail: string) => Str.replace(/[^\x20-\x7e\n]/g, '?')(tail);

/** Keep only the last `stderrBytes` bytes of a stream, as latin1 text. */
/**
 * An unprivileged bubblewrap launch, run to one outcome. A launch that cannot
 * start is `'failed'` and reports why; no rejection escapes.
 */
function launchEffect({ executable, input, signal, deadline, probe, diagnose }: Launch): Effect.Effect<Outcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (signal.aborted) return Effect.succeed('stopped');
  const filter = socketFilter();
  const program = Effect.gen(function*() {
    const handle = yield* ChildProcess.make('/usr/bin/bwrap', bwrapArgs(executable, probe), {
      cwd: '/',
      env: {},
      extendEnv: false,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
      killSignal: 'SIGKILL',
      additionalFds: { fd3: { type: 'input' }, fd4: { type: 'input' } },
    });
    const stopped = yield* Ref.make<Outcome | undefined>(undefined);
    // The first stop reason wins, exactly as the previous launcher's `outcome ??= reason`.
    const stop = (reason: Outcome) => Ref.modify(stopped, current =>
      current === undefined ? [undefined, reason] : [undefined, current]).pipe(
      Effect.andThen(handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)),
    );
    const tail = yield* Effect.forkScoped(handle.stderr.pipe(
      Stream.runFold(() => Buffer.alloc(0), (tail, chunk) =>
        chunk.length >= stderrBytes ? Buffer.from(chunk.subarray(-stderrBytes)) : Buffer.concat([tail, chunk]).subarray(-stderrBytes)),
      Effect.map(bytes => bytes.toString('latin1')),
      Effect.orElseSucceed(() => ''),
    ));
    const feed = (bytes: Uint8Array, fd: number) =>
      Effect.forkScoped(Stream.run(Stream.make(bytes), handle.getInputFd(fd)).pipe(Effect.catchCause(() => stop('failed'))));
    // An early exit can close either pipe before the write completes.
    yield* feed(new Uint8Array(filter), 3);
    yield* feed(new TextEncoder().encode(input), 4);
    yield* Effect.forkScoped(Effect.sleep(deadline).pipe(Effect.andThen(stop('timeout'))));
    yield* Effect.forkScoped(Effect.callback<void>(resume => {
      const onAbort = () => resume(Effect.void);
      signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => signal.removeEventListener('abort', onAbort));
    }).pipe(Effect.andThen(stop('stopped'))));
    const exit = yield* Effect.exit(handle.exitCode);
    const reported = yield* Ref.get(stopped);
    const text = yield* Fiber.join(tail);
    const code = Exit.isSuccess(exit) ? exit.value : undefined;
    const result: Outcome = reported ?? (code === 0 ? 'ok' : 'failed');
    // A dispatch-level timeout or lost lease arrives through the signal as
    // 'stopped'; that launch needs its report as much as a failed one.
    if (diagnose !== undefined && result !== 'ok') {
      diagnose(Str.trimEnd(`${code === undefined ? killedBy(exit) : `exit ${code}`}\n${printable(text)}`));
    }
    return result;
  });
  return Effect.scoped(program).pipe(
    Effect.catchTag('PlatformError', error => Effect.sync(() => {
      const reason = error.reason;
      const code = 'cause' in reason ? processCode(reason.cause) : reason._tag;
      diagnose?.(`cannot start bwrap: ${code}`);
      return 'failed' as const;
    })),
  );
}

/** The signal a failed exit recorded, as the previous launcher printed it. */
function killedBy(exit: Exit.Exit<unknown, unknown>): string {
  const detail = Exit.isFailure(exit) ? String(exit.cause) : '';
  const match = /signal: '([^']+)'/.exec(detail);
  return match === null ? 'killed' : `killed by ${match[1]}`;
}

function processCode(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code: unknown = cause.code;
    if (typeof code === 'string') return code;
  }
  return 'unknown';
}

/** Run one sandbox launch and settle it to one outcome. */
function launch(executable: string, input: string, signal: AbortSignal, deadline: number, probe: boolean, report?: (detail: string) => void): Promise<Outcome> {
  return runtime.runPromise(launchEffect({ executable, input, signal, deadline, probe, diagnose: report }));
}

function prepareWorkerEffect(executable: string, signal: AbortSignal, diagnose?: Diagnose): Effect.Effect<RunWorker, Refused, FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner> {
  return Effect.gen(function*() {
    if (process.getuid?.() === 0 || !path.isAbsolute(executable)) return yield* refused('Run as a non-root user with an absolute worker path.');
    const fs = yield* FileSystem.FileSystem;
    const file = yield* fs.stat(executable).pipe(Effect.mapError(() => refused('Worker must be a regular, non-setuid executable.')));
    if (file.type !== 'File' || (file.mode & 0o111) === 0 || (file.mode & 0o6000) !== 0) return yield* refused('Worker must be a regular, non-setuid executable.');
    const preflight = diagnose === undefined ? undefined : (detail: string) => diagnose('preflight', detail);
    const probed = yield* launchEffect({ executable, input: '', signal, deadline: 3000, probe: true, diagnose: preflight });
    if (probed !== 'ok') {
      const restricted = yield* fs.readFileString('/proc/sys/kernel/apparmor_restrict_unprivileged_userns').pipe(
        Effect.map(text => Str.trim(text) === '1'),
        Effect.orElseSucceed(() => false),
      );
      const hint = restricted === true
        ? ' AppArmor restricts unprivileged user namespaces on this host; install the /etc/apparmor.d/bwrap profile documented in dispatcher/README.md.'
        : '';
      return yield* refused('Sandbox preflight failed.' + hint);
    }
    const report = diagnose === undefined ? undefined : (detail: string) => diagnose('worker', detail);
    return (job: Job, stop: AbortSignal, timeout = runtimeMs) => {
      if (!/^\d{1,16}$/.test(job.id) || Buffer.byteLength(job.text) > maxTaskBytes) throw new Error('Invalid worker input.');
      return launch(executable, encodeJob(job) + '\n', stop, Math.min(timeout, runtimeMs), false, report);
    };
  });
}

/** Preflight the sandbox, then return a launcher for one trusted executable. */
export function prepareWorker(executable: string, signal: AbortSignal, diagnose?: Diagnose): Promise<RunWorker>;
export function prepareWorker(signal: AbortSignal, diagnose?: Diagnose): (executable: string) => Promise<RunWorker>;
export function prepareWorker(...args: unknown[]): unknown {
  const [executable, signal, diagnose] = args as [string, AbortSignal, Diagnose | undefined];
  return runtime.runPromise(prepareWorkerEffect(executable, signal, diagnose)).catch((error: unknown) => {
    throw new Error(error instanceof Error ? error.message : 'Worker preparation failed.');
  });
}
