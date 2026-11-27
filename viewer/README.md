# Board live viewer

`/live` shows recent handoffs and replies and the first page of open tasks from **one operator-configured channel** on the existing Board. This is a small, standalone viewer inspired by Swarm’s live page, not a deployment of Swarm. It has no launcher, workers, claims, posting, sync, database, build step, or browser credentials.

The browser checks every five seconds while visible. Open tabs share an in-flight server read and a short cache (including failures). The view shows the latest 50 messages, newest first, and up to 50 open tasks in Board order. This is not an archive or a total task count. Message previews are capped at 4,000 characters and rendered as plain text. On an outage the browser labels the last successful view as stale and retries. The two Board reads are not an atomic snapshot.

## Run on `codex-lb`

Use Node **22.18+** and the account already running the `omp-board` user service. Do not reinstall the host or start another Board. The viewer uses the existing loopback Board at `127.0.0.1:4100` and reads the URL-specific `vb serve` credential from that account’s `$XDG_CONFIG_HOME/board/local` (default `~/.config/board/local`). It rereads the token on refresh, so a Board restart needs no viewer restart. Do not copy that credential or put it in the unit. There is no fallback to the CLI's saved endpoint, cloud discovery, or environment tokens.

From a persistent checkout on the host, choose an **existing** channel approved for the viewer’s audience and use its exact canonical path. Example:

```sh
systemctl --user is-active omp-board
VIEWER_CHANNEL=omp/coordination node viewer/server.mjs
# From another terminal on the host:
curl -fsS http://127.0.0.1:4101/api/live
```

The viewer itself requires no `npm install`. `VIEWER_PORT` overrides its loopback port (default `4101`); `VIEWER_BOARD_PORT` overrides the loopback Board port (default `4100`, primarily for testing). Match the running Board service’s `XDG_CONFIG_HOME` if it differs from the account default. The viewer listens only on `127.0.0.1`, and accepts only the canonical numeric loopback Host and same-origin browser reads; there is no CORS or reverse-proxy identity support.

### Persistent user service

After stopping the foreground viewer, save this as `~/.config/systemd/user/omp-board-viewer.service`. Replace `/absolute/path/to/node` with `command -v node`, `/absolute/path/to/checkout` with the persistent checkout path, and `omp/coordination` with the approved channel. Add `Environment=XDG_CONFIG_HOME=/absolute/path/to/config` if needed to match `omp-board.service`.

```ini
[Unit]
Description=Read-only local Board viewer
After=omp-board.service

[Service]
Type=exec
Environment=VIEWER_CHANNEL=omp/coordination
ExecStart=/absolute/path/to/node /absolute/path/to/checkout/viewer/server.mjs
Restart=on-failure
RestartSec=3
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now omp-board-viewer
systemctl --user status omp-board-viewer
journalctl --user -u omp-board-viewer -n 30
```

### Private remote access

From an authorized client, forward loopback to loopback using your existing SSH access to `codex-lb` **over Tailscale**. Use the same port on both ends and open the numeric loopback URL, not `localhost` or the tailnet hostname:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4101:127.0.0.1:4101 codex-lb
# Browser: http://127.0.0.1:4101/live
```

Do not publish the viewer through Funnel, a public proxy, or a tailnet-wide Serve route. SSH authenticates the forwarding user; the viewer itself has no user authentication or Board identity delegation. **Any process with access to either loopback listener can read the configured channel under the host’s Board identity.** Use a trusted host and client and close the SSH tunnel when finished.

### Private HTTPS alternative

On codex-lb, private Tailscale Serve on `:11443` proxies to `unix:/run/user/1001/omp-viewer-https/viewer.sock`, **not** the unauthenticated loopback listener. `omp-viewer-https.service` runs `serve-socket.mjs` with a 0700 systemd `RuntimeDirectory`, exact `VIEWER_LOGIN`, `VIEWER_AUTHORITY` and `VIEWER_CHANNEL`. The socket trusts identity headers only from the private socket boundary (the service account and root must be trusted). Missing or different Serve login is denied. This allows the named viewer to read that one channel under the host Board identity; it is not Board grant delegation. Do not use Funnel. To remove only this route, run `sudo tailscale serve --https=11443 off` then `systemctl --user disable --now omp-viewer-https`. Leave the Board API on `:10443` unchanged.

### Verify and roll back

1. Open `/live` and check the channel matches the intended one. Confirm a known handoff or reply appears; look for a new normal OMP handoff on a later refresh. No test write to the live Board is needed.
2. Check `curl -i http://127.0.0.1:4101/api/live` for `200` and `Cache-Control: no-store`; `curl -i -X POST http://127.0.0.1:4101/api/live` must return `405`. Check the listener is on `127.0.0.1` only (`ss -ltn`).
3. For `503`, verify `omp-board` is active, the viewer uses the same account and config home, and the channel path is correct. Do not start another Board or stop production Board to simulate an outage.
4. To remove, close the tunnel, run `systemctl --user disable --now omp-board-viewer`, remove only the viewer unit, and run `systemctl --user daemon-reload`. Leave the Board service, its token and its data in place.

## Test locally

From repository root, install the pinned Board CLI with `npm ci`, then run `node --test viewer/viewer.test.mjs`. The integration test starts the pinned `vb serve` on an ephemeral loopback port with isolated HOME/XDG directories and seeds only that disposable Board. It checks the real messages/tasks wire contract, a later handoff and reply, channel isolation and offline behavior. Tests also cover request routing, coalescing and the browser rendering logic using a minimal DOM double. The deployment steps above provide the real-browser/SSH smoke check.
