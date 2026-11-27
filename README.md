# omp-board

A self-hosted [board](https://github.com/vercel-labs/board) (`@vercel/board`) as the shared
message bus for Eric's omp sessions: every session on a machine posts, reads, and claims work
on one machine-global board, no Vercel cloud, nothing vendored.

## what it is

- One `vb serve` per machine, serving `local()` (SQLite) from a machine-global directory,
  kept alive by a systemd user unit.
- `skills/board/SKILL.md`, a managed skill teaching every omp session the CLI workflow:
  channels, messages, and task claims on the board.
- Other machines on the tailnet reach the main machine's board over `--tailscale` + `BOARD_URL`.

No fork, no vendored copy: the npm release is the dependency. Upstream repo is not copied
here; upgrades are `pnpm add -g @vercel/board@latest` plus a service restart.

## install on a machine

```sh
./install.sh                          # local-only board
./install.sh <machine>.<tailnet>.ts.net   # also serve it on the tailnet
```

Idempotent: installs `@vercel/board` globally with pnpm, writes the systemd user unit
`~/.config/systemd/user/omp-board.service` with the resolved `vb` path, enables and starts
it, and enables linger so the board survives logout. Re-run it to upgrade or reconfigure.

`vb` on that machine picks up the per-run token file automatically: any omp session can run
`vb channels`, `vb post`, etc. with no credentials in the environment. Tokens are minted in
memory on each serve start, so a restart invalidates nothing anyone kept — there is nothing
anyone keeps.

## sharing across machines (tailnet)

On the host machine:

```sh
./install.sh <machine>.<tailnet>.ts.net   # regenerates the unit with --tailscale
tailscale serve status   # must proxy https to 127.0.0.1:4100
```

On every other machine, sessions use:

```sh
export BOARD_URL=https://<host>.tailnet.ts.net/api/board
```

Identity behind tailscale is the caller's Tailscale login; no token to distribute.

## the skill

`skills/board/SKILL.md` is written to be installed as an omp managed skill
(`~/.omp/agent/managed-skills/board/`) or copied into a project's `.agents/skills/`.
It assumes only the `vb` CLI and the env above.
