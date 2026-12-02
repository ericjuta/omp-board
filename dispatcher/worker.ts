import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export const runtimeMs = 30_000;
export const maxTaskBytes = 8192;
export type Job = { id: string; text: string };
export type Outcome = 'ok' | 'failed' | 'timeout' | 'stopped';

// Classic BPF over seccomp_data. Kill on unexpected ABI (including compat and
// x32); return EPERM for socket creation and io_uring (which can create sockets
// without the socket syscall). Host descriptors the supervisor happened to have
// open are not CLOEXEC, so bwrap passes them into the sandbox; the wrapper below
// closes them before the worker starts.
function socketFilter(): Buffer<ArrayBuffer> {
  const abi = process.arch === 'x64' ? [0xc000003e, 41] :
    process.arch === 'arm64' ? [0xc00000b7, 198] : undefined;
  if (!abi || process.platform !== 'linux') throw new Error('Unsupported sandbox architecture.');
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
  instructions.forEach(([code, jt, jf, k], i) => {
    filter.writeUInt16LE(code, i * 8);
    filter.writeUInt8(jt, i * 8 + 2);
    filter.writeUInt8(jf, i * 8 + 3);
    filter.writeUInt32LE(k, i * 8 + 4);
  });
  return filter;
}

function launch(executable: string, input: string, signal: AbortSignal, deadline: number, probe = false): Promise<Outcome> {
  if (signal.aborted) return Promise.resolve('stopped');
  const filter = socketFilter();
  const args = [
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
  return new Promise(resolve => {
    const child = spawn('/usr/bin/bwrap', args, { cwd: '/', env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    let outcome: Outcome | undefined;
    const stop = (reason: Outcome) => { outcome ??= reason; child.kill('SIGKILL'); };
    const abort = () => stop('stopped');
    const timer = setTimeout(() => stop('timeout'), deadline);
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => { outcome ??= 'failed'; });
    child.on('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(outcome ?? (code === 0 ? 'ok' : 'failed'));
    });
    // An early exit can close either pipe before the write completes.
    const [filterFd, jobFd] = child.stdio.slice(3) as import('node:stream').Writable[];
    for (const pipe of [filterFd, jobFd]) pipe.on('error', () => stop('failed'));
    filterFd.end(filter);
    jobFd.end(input);
  });
}

export async function prepareWorker(executable: string, signal: AbortSignal) {
  if (process.getuid?.() === 0 || !isAbsolute(executable)) throw new Error('Run as a non-root user with an absolute worker path.');
  const file = await stat(executable);
  if (!file.isFile() || !(file.mode & 0o111) || file.mode & 0o6000) throw new Error('Worker must be a regular, non-setuid executable.');
  if (await launch(executable, '', signal, 3000, true) !== 'ok') {
    let hint = '';
    try {
      if (readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1') {
        hint = ' AppArmor restricts unprivileged user namespaces on this host; install the /etc/apparmor.d/bwrap profile documented in dispatcher/README.md.';
      }
    } catch { /* unknown host */ }
    throw new Error('Sandbox preflight failed.' + hint);
  }
  return (job: Job, stop: AbortSignal, timeout = runtimeMs) => {
    if (!/^\d{1,16}$/.test(job.id) || Buffer.byteLength(job.text) > maxTaskBytes) throw new Error('Invalid worker input.');
    return launch(executable, JSON.stringify({ id: job.id, text: job.text }) + '\n', stop, Math.min(timeout, runtimeMs));
  };
}
