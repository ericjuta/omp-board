# Board live viewer

`/live` shows recent handoffs and replies and the first page of open tasks from **one operator-configured channel** on the existing Board. This standalone viewer is inspired by Swarm’s live page, not a deployment of Swarm. It cannot post, claim tasks, or sync, and it needs no database, build step, or browser credentials.

The view shows the latest 50 messages, newest first, and up to 50 open tasks grouped in this order: **ready, claimed, waiting, blocked**. Each group shows a count for the displayed page only, preserves Board order within the group, and is omitted when empty. Claimed tasks show their lease expiration time when available, never the claim holder. Message previews are capped at 4,000 characters and rendered as plain text.

The browser checks every five seconds while visible. Open tabs share an in-flight server read and a short cache (including failures). On an outage the browser labels the last successful view as stale and retries. The two Board reads are not an atomic snapshot.

## Run on `codex-lb`: private Tailscale Serve HTTPS

Use **tailnet-only Tailscale Serve, never Funnel**. Restrict access to the selected host and HTTPS port with your tailnet policy. Serve proxies to a private Unix socket, **not** the unauthenticated loopback listener. The viewer accepts only the exact `Tailscale-User-Login` configured in `VIEWER_LOGIN`; a missing or different login is denied. The service account and root must be trusted because they can access the socket. The permitted viewer reads one channel under the host’s Board identity; this is not Board grant delegation.

Use Node **22.18+** and the account already running the `omp-board` user service. Do not reinstall the host or start another Board. The viewer uses the existing loopback Board at `127.0.0.1:4100` and rereads the URL-specific `vb serve` credential from that account’s `$XDG_CONFIG_HOME/board/local` (default `~/.config/board/local`) on refresh, so a Board restart needs no viewer restart. Do not copy the credential into the unit. There is no fallback to the CLI’s saved endpoint, cloud discovery, or environment tokens. The viewer itself requires no `npm install`.

### Start the socket service

From a persistent checkout, choose an **existing** channel approved for the viewer’s audience. Save this as `~/.config/systemd/user/omp-viewer-https.service`. Replace the Node path (see `command -v node`), checkout path, channel, tailnet DNS hostname, and login with their exact values. Add `Environment=XDG_CONFIG_HOME=/absolute/path/to/config` if needed to match `omp-board.service`.

```ini
[Unit]
Description=Read-only Board viewer behind private Tailscale Serve
After=omp-board.service

[Service]
Type=exec
RuntimeDirectory=omp-viewer-https
RuntimeDirectoryMode=0700
UMask=0077
Environment=VIEWER_CHANNEL=omp/coordination
Environment=VIEWER_SERVE_PORT=11443
Environment=VIEWER_AUTHORITY=codex-lb.example.ts.net:11443
Environment=VIEWER_LOGIN=operator@example.com
ExecStart=/absolute/path/to/node /absolute/path/to/checkout/viewer/serve-socket.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

`VIEWER_SERVE_PORT` is an integer from 1 to 65535 and defaults to `11443`. Choose an unused HTTPS port and match it in the unit, Serve command, and browser URL. `VIEWER_AUTHORITY` is the exact `*.ts.net` hostname and port, without `https://` or a path. For port `443`, set `VIEWER_SERVE_PORT=443` and omit `:443` from both `VIEWER_AUTHORITY` and the browser URL; still pass `--https=443` to Serve.

```sh
systemctl --user is-active omp-board
systemctl --user daemon-reload
systemctl --user enable --now omp-viewer-https
systemctl --user status omp-viewer-https
```

### Publish the private Serve route

Use the same port as `VIEWER_SERVE_PORT`. The socket path below resolves to `unix:/run/user/1001/omp-viewer-https/viewer.sock` for UID 1001. Leave the Board API’s `:10443` route unchanged.

```sh
port=11443
runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
test -S "$runtime_dir/omp-viewer-https/viewer.sock" &&
  sudo tailscale serve --https="$port" --bg "unix:$runtime_dir/omp-viewer-https/viewer.sock"
sudo tailscale serve status
```

### Verify and roll back

1. From a tailnet client signed in with the configured login, open `https://codex-lb.example.ts.net:11443/live` using your actual authority. Confirm the intended channel, a known handoff or reply, and the grouped open tasks. No test write to the live Board is needed.
2. In the browser’s network panel, `/api/live` should return `200` and `Cache-Control: no-store`. A different login should be denied by the tailnet policy or receive `403` from the viewer.
3. For `503`, check `systemctl --user is-active omp-board` and `journalctl --user -u omp-viewer-https -n 30`. Verify the account, config home, and channel. Do not stop production Board to simulate an outage.
4. Remove only the viewer route and service (substitute the configured port if different). Leave the Board service, its `:10443` route, token, and data in place.

   ```sh
   sudo tailscale serve --https=11443 off
   systemctl --user disable --now omp-viewer-https
   rm ~/.config/systemd/user/omp-viewer-https.service
   systemctl --user daemon-reload
   ```

## Local development: loopback only

```sh
VIEWER_CHANNEL=omp/coordination node viewer/server.mjs
# From another terminal on the host:
curl -fsS http://127.0.0.1:4101/api/live
```

`VIEWER_PORT` overrides the viewer’s loopback port (default `4101`); `VIEWER_BOARD_PORT` overrides the loopback Board port (default `4100`). Match the running Board service’s `XDG_CONFIG_HOME` if it differs from the account default. This mode listens only on `127.0.0.1` and accepts only the canonical numeric loopback Host and same-origin browser reads. It has no user authentication: any process with access to that listener can read the configured channel. Do not proxy this listener for operator access.

## Test locally

From the repository root, install the pinned Board CLI with `npm ci`, then run `node --test viewer/viewer.test.mjs`. The integration test starts the pinned `vb serve` on an ephemeral loopback port with isolated HOME/XDG directories and seeds only that disposable Board. It checks the real messages/tasks wire contract, channel isolation, lease projection, and offline behavior. Other tests cover routing, coalescing, the Serve identity and browser-origin boundary on a Unix socket, and grouped rendering with a minimal DOM double. The deployment steps above cover the smoke test through real Tailscale Serve.
