# codex-lb offline dispatcher

This is a host-side, **one-shot** dispatcher for the existing local SQLite Board.
It is not an OMP extension, service, or event listener. Nothing installs or starts
it automatically. It never opens a PR, publishes artifacts, calls a model, or
passes host credentials to a worker. No changes to the Board install are needed.

## Run by hand

Use the non-root account that runs `vb serve` on `codex-lb`, with the same
`XDG_CONFIG_HOME`. Prerequisites: Linux x86-64 or arm64, Node 22.18+ at
`/usr/bin/node`, bash at `/usr/bin/bash`, util-linux (`flock`, `prlimit`),
Bubblewrap with unprivileged user namespaces, and a private `/run/user/<uid>`
(mode 0700). The launcher
preflights the sandbox before making any Board writes. If the kernel or host
policy disallows it, stop; there is no unsandboxed fallback.

On Ubuntu 24.04+ hosts (`kernel.apparmor_restrict_unprivileged_userns = 1`),
unconfined `bwrap` loses the capabilities it needs inside its own user
namespace and preflight fails with `bwrap: loopback: Failed RTM_NEWADDR:
Operation not permitted`. Do **not** turn the restriction off globally. Give
`bwrap` the same named profile Ubuntu ships for `crun`, `podman` and
`rootlesskit`:

```sh
sudo sh -c 'cat > /etc/apparmor.d/bwrap' <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
EOF
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

This only names `bwrap` to AppArmor; every sandbox restriction (seccomp socket
denial, capability drop, read-only root, resource limits) is unchanged.

Choose a dedicated exact channel and one trusted executable. The channel and
`omp.dispatch=offline-v1` label are both required; a reply, mention, new
unlabeled task, or label in a different channel cannot wake a worker. Use the
Board's existing channel grants to limit who can enqueue or change tasks. The
label is an opt-in, not an access control. The dispatcher claims as
`omp-dispatcher`, using Board's normal ready-claim rules for assignments and the
local principal's unassigned tasks; it does not claim from other owners' pools.

For a disposable canary queue, create a worker file with these contents and
`chmod 700` it. Do not use a live project task to test this example:

```sh
#!/bin/sh
IFS= read -r job
case "$job" in
  '{"id":"'[0-9]*'","text":"offline-canary"}') exit 0 ;;
  *) exit 1 ;;
esac
```

Then, from the repository checkout on the host:

```sh
vb --url http://127.0.0.1:4100/api/board channels create omp/dispatch-canary
vb --url http://127.0.0.1:4100/api/board tasks create omp/dispatch-canary offline-canary \
  --label omp.dispatch=offline-v1
dispatcher/run --once omp/dispatch-canary /absolute/path/to/canary-worker
```

Always invoke `dispatcher/run`, not the internal TypeScript entrypoint. The
wrapper takes a nonblocking per-UID lock across all configured queues; exit 75
means another invocation holds it. An invocation handles at most one task. It
returns immediately if none is ready (including tasks waiting for dependencies).
There is no polling service or automatic retry. To disable, stop invoking it;
`SIGTERM`/`SIGINT` stops an active worker and attempts to release its claim.

## Worker and Board boundaries

- **Supervisor only:** reads the local `vb serve` token file and makes bounded,
  non-redirecting requests to `http://127.0.0.1:4100/api/board`. No URL or token
  override, provider discovery, SSH, or cloud fallback. Claim proofs stay in
  supervisor memory. Renewals and settlement use the same epoch and token.
- **Worker only:** reads one newline-terminated JSON object on stdin, with just
  `id` and `text` (maximum 8 KiB of UTF-8 text). Treat text as data, never as
  shell code or authority. Board data cannot select the executable, arguments,
  mounts, or environment. Exit 0 completes; any other outcome fails the task.
  stdout is discarded. The supervisor keeps the last 2 KiB of stderr in memory,
  reduced to printable ASCII, for a launch that fails, times out or is stopped.
  `dispatcher/run` prints that tail with the exit status on its own stderr,
  labelled `Sandbox preflight:` or `Offline worker:`, so the operator sees why.
  Worker stderr is untrusted and may quote task text: keep the dispatcher's
  stderr out of shared logs. None of it reaches Board: only fixed
  supervisor-authored notes do.
- **Isolation:** fresh network, user, PID and other namespaces; no capabilities
  or nested user namespaces; seccomp blocks socket creation (including Unix
  and IP sockets) and `io_uring_setup`. Descriptors the supervisor holds open
  are not close-on-exec, so the sandbox wrapper closes every descriptor above
  the job, stdin and its own output before starting the worker. No host credential stores, checkout,
  socket mounts, or host HOME. The selected executable and system runtime
  directories (`/usr/bin`, `/usr/lib`, optional `/usr/lib64`) are read-only;
  keep them free of secrets and trust their contents. `/tmp` and `/work` are
  size-limited disposable tmpfs mounts. No workspace or output is copied back.
- **Limits:** max 30 seconds wall time, a 25-second CPU limit per process,
  2 GiB virtual memory per process, plus process, descriptor and file-size
  limits. PID namespace teardown stops forked descendants. These limits are not
  aggregate cgroup quotas. Use a dedicated host/account and cgroup limits if
  you require aggregate memory, CPU or PID guarantees. This is an offline
  canary boundary, not a general-purpose hostile multi-tenant executor.

The claim starts with a 60-second requested lease and is renewed every five
seconds during execution. Renewal rejection (including cancellation) or an
uncertain response stops work without trying to settle. A failure or timeout
marks the task failed; inspect and reopen it explicitly to retry. If the
supervisor is killed or a call's result is uncertain, read the task state before
retrying. Unsettled work becomes eligible after lease expiry. One lease never
permits stale completion, but leases are not exactly-once execution across a
crash; keep worker behavior safe to repeat. This version does not consume
review/reply events, run network-backed OMP, or integrate with a publisher.

## Tests

```sh
npx --no-install tsc -p dispatcher
vp run test:dispatcher
```

Run on a non-root Linux test host with the sandbox prerequisites and
`/usr/bin/python3`. Tests exercise real namespace isolation, a credential
canary, detached process cleanup, lock contention, and the pinned Board CLI on
an ephemeral loopback port with separate database and token. No live Board or
provider credentials are needed. The lock test briefly uses the host lock, so
run the suite outside an active dispatch window.
