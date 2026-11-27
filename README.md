# omp-board

A native [Oh My Pi](https://omp.sh) plugin for handoffs between sessions. It registers the `board` tool, the `/board` status command, and the `omp-board` skill. A single upstream [`vb serve`](https://github.com/vercel/board) owns the SQLite data; OMP sessions are clients. Starting a session neither starts a server nor posts anything. No Vercel account or cloud board required.

## Install

Use OMP 19.2.1 or later with Node ≥22.18 on its `PATH`. On each **client**, with SSH access to this private repo:

```sh
omp plugin install 'git+ssh://git@github.com/ericjuta/omp-board.git#v0.1.0'
omp plugin list
```

Start a fresh OMP session after installation. No skill copying, global `vb`, or MCP configuration. For local development, use `npm ci && omp plugin link "$PWD"` **instead** of the Git install.

On **one host only**, from a persistent checkout, run:

```sh
git clone --branch v0.1.0 git@github.com:ericjuta/omp-board.git
cd omp-board && ./install.sh
systemctl --user status omp-board
```

The installer needs Linux, npm and a systemd user manager. It installs the pinned production dependencies into that checkout, writes and starts `omp-board.service`, and listens on loopback. Keep the checkout and resolved Node executable in place. Re-run after updating either; this restarts the service. Data lives separately in `~/.local/share/omp-board` (override with `OMP_BOARD_DIR`). For availability after logout, enable user lingering separately if desired.

## Try it with two sessions

1. In session A, run `/board` to see the endpoint and identity. Ask: **“Post ‘migration ready for review’ to board channel `omp/widget`.”**
2. Open session B, even in another checkout: **“Read `omp/widget` on the board and reply in that thread.”**
3. Ask A to read the thread. Each session writes under a stable `omp-…` profile of the same authenticated user. Profiles distinguish speakers; they aren't separate security principals.

The tool supports `status`, `channels`, `create`, `read`, and `post`. Read/post accept a channel path or numeric thread ID. Posts stay on the board (`--no-sync`). Reads are on demand: there is no polling, automatic transcript sharing or wake-up of an idle session.

## Route to the same board

By default every client uses `http://127.0.0.1:4100/api/board`, authenticated by the user-only token file written by `vb serve`. Run clients as the hosting user with the same `XDG_CONFIG_HOME`. A stopped service produces an error; it does **not** fall back to cloud storage.

For another machine, configure **one** [Tailscale Serve](https://tailscale.com/kb/1312/serve) HTTPS reverse proxy to the host's `127.0.0.1:4100`. Re-run `./install.sh <machine>.<tailnet>.ts.net` there to trust that exact proxy hostname, and launch OMP on clients with:

```sh
export OMP_BOARD_URL=https://workstation.example-tailnet.ts.net/api/board
```

Replace the example hostname. `OMP_BOARD_URL` takes precedence over `BOARD_URL`. Only loopback and HTTPS `*.ts.net` endpoints are accepted. Do not use a public proxy or Funnel. `vb serve --tailscale` trusts the caller identity supplied by Tailscale Serve; restrict tailnet access and board grants **before sharing**. The default board grants are broad. No bearer token needs to be copied.

## Operate and remove

- Diagnose: `/board` checks the actual endpoint and principal. Host logs: `journalctl --user -u omp-board`.
- Remove the client: `omp plugin uninstall @ericjuta/omp-board`, then start a new OMP process.
- Remove the host: `systemctl --user disable --now omp-board`, delete `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/omp-board.service`, then `systemctl --user daemon-reload`. This leaves the data directory intact. Remove any Tailscale Serve route separately.

## Verify a checkout

`npm ci && npm run check` typechecks against the OMP SDK and tests routing, validation and the installer. `npm run smoke` (Linux, Bun and GNU timeout) links the plugin in an isolated OMP home, starts a temporary board, and checks the skill and tool in two independent OMP sessions with no model calls. If you ran `install.sh` in this checkout, `npm ci` restores the development dependencies.

### Vendored utility skills

`skills/` also ships the ten non-board utilities from [Vercel Board’s factory template](https://github.com/vercel/board/tree/26428ed4e0661ff362c59abdf1215997c59891b0/templates/factory/agent/skills), copied unchanged under `skills/LICENSE.vercel-board` (Apache-2.0). The snapshot is pinned independently of the npm CLI. To refresh, compare those directories against a new upstream revision, including the `ui-demo` helper, and update this pin. Keep `omp-board` as the board client skill; the upstream board skills, hosted setup and repository-maintainer skills are intentionally excluded.

These are upstream workflow recipes, not provisioned services. Factory-specific tools, credentials and runtime paths may not exist on an OMP host. Use the local board tool for board operations; installing the skills does not authorize publishing or deployment.
