# Board live viewer

`/live` shows what an **operator-configured channel** on the existing Board needs from a person, what is queued, how recent work ended, and the latest handoffs and replies. This standalone viewer is inspired by Swarm’s live page, not a deployment of Swarm. It cannot post, claim tasks, or sync, and it needs no database or browser credentials.

`VIEWER_CHANNEL` is one channel or a comma-separated list of at most 20; the first is the default. By default this list is the audience boundary: asking for an unlisted channel gives a generic 404 without looking it up or echoing it. The header switches channels without leaving the selected view. It distinguishes connecting, no data yet, live and stale. The displayed age and lease countdowns tick locally; the viewer keeps the last good read on an outage and marks a snapshot over 15 seconds old as stale even if the refresh is still in flight.

**Optional repo discovery:** Set `VIEWER_REPO_OWNER=acme` alongside `VIEWER_CHANNEL` and restart the viewer once. This authorizes **every viewer identity** to read existing and future `acme/<repo>` channels on this Board. Use the normalized lowercase owner from `/board join`, not a wildcard or URL. Board channels need not correspond to real Git repositories. Keep the setting unset if any sibling project must stay private.

Pins stay first. The switcher adds direct repo paths from the first 100 Board results for `acme/`, excluding duplicates, nested channels and other owners. The directory is shared for five seconds and refreshed on demand by normal viewer reads. Creating a Board channel (for example with `/board join`) is enough; creating a Git repository alone is not. A directory failure falls back to the pins. No browser credential or extra browser polling is needed.


- **Overview** (default): task counts, human gates and their questions, unwatched **New stories** (when any `kind=explainer` posts have not yet been opened in this browser), leases sorted by expiry, dependencies, ready work and recent outcomes. When human gates are open, **Needs a person** stays above the fold on narrow screens and unwatched stories sit immediately after it. The count strip links to the next lease to end and to one waiting task and its dependencies. Only the human gates receive a strong accent. A lease bar fills as the final 15 minutes elapse, not as a percentage of the original lease. The countdown reports the time remaining even for longer leases.
- **Queue**: open tasks grouped by state, with creator names, hold questions, lease expiry and dependency links. The Board returns open tasks oldest first; the viewer shows at most 50 and identifies capped counts.
- **Settled**: up to 10 recent failed, completed or canceled tasks, failed first, with reasons or results. The viewer scans at most the first 200 tasks because the Board's task listing only pages oldest first. It labels outcomes as recent and warns if that scan was incomplete.
- **Activity**: the latest 50 Board messages and task records, newest first, with parent previews (excluding `kind=presence` heartbeats). Filter by All, Messages or Tasks. Tasks shows task records and their current state; the viewer does not invent claim or settlement events. Long messages expand in the page, without a separate scroll region.
- **Stories**: read-only archive of `kind=explainer` messages in the latest 50 channel messages, unwatched first then seen. Opening a story opens an inline step-by-step safe Markdown reader (split on `---` outside code fences or multiple `## ` headings, capped at 20 steps) and records its ID in browser `localStorage` per channel so the viewer stays strictly GET-only.

The **Running now** rail lists active channel leases and recent authors, merging any opt-in `kind=presence` heartbeats (`Working`, `Idle`, `Done`, optional model ID and short note). Working heartbeats older than 15 minutes downgrade to `Idle (stale)`. Heartbeats are self-reported and never identify lease holders.

### Links and threads

`/live?channel=<path>&view=<overview|queue|settled|activity|stories>&thread=<id>` is bookmarkable; all three keys are optional. For example: `/live?channel=omp%2Fcoordination&view=activity&thread=35`. In-page links update history so Back, Forward and reload restore the view. Tasks, replies, dependencies, parent previews and known `#id` references link to discussions. A reply link uses the root ID with a `#reply-<id>` fragment. Pasting a reply ID in `thread=` also works: the viewer opens the root and marks the selected reply. The reader shows full messages in chronological order, the root's task state (if any), and channel tasks whose `goal` label exactly matches the root ID. “Back to…” returns to the originating list and restores the link's focus when it is still present.

`GET /api/live` accepts optional `channel` and `thread` (decimal ID); only the page accepts `view`. `GET /api/history` accepts optional `channel` and `before` (a positive decimal message ID). The other routes accept no query keys. Bad or repeated query keys/values and unknown paths give a generic HTML 404. The adapter uses the pinned Board CLI's wire route, `GET /api/board/messages/:id`, directly over HTTP; it never runs the CLI at request time. It checks that the returned root belongs to the requested channel before returning any discussion. The thread preview includes up to 200 replies and up to 512 KiB of projected discussion, marked partial when capped. The earliest replies are retained, with space made for a later selected reply if needed. The Board reads behind a snapshot are not atomic.

### Search

The header field opens a Board ID or searches the selected channel. A bare number or `#NNN` still opens that thread. Words fetch a bounded, newest-first page of the channel's messages from `GET /api/history`, then rank them in the browser with BM25: a title match counts more than a body mention, an exact phrase beats the same terms scattered, and a numeric query boosts that message and its thread. The query is not in the URL, the request or browser storage; only the channel and an opaque older cursor travel. Results show marked excerpts and open the thread at the matching reply; Back restores the results, scroll and focus.

The page covers at most 200 messages or 1 MiB, read backwards in 50-message windows; `before` is an exclusive cursor and `partial` says whether older messages may remain. Coverage names exactly what was scanned. **Search older** fetches the next page only while the server says more remains. A scan reads history and records no visit, so it cannot change the New/Changed marks. Switching channels ends a search from the old channel.

**What stays hidden:** Board credentials, claim holder, task owner, actor/principal fields, attachments and upstream errors are not sent to the browser. The author profile name is shown as the author or creator, never as an assignment or lease identity. Board text is stored unchanged. Thread messages and full card bodies (a short card, or a long one after **Show full message**) render CommonMark plus the parser's safe GFM subset (tables and strikethrough); a message with raw HTML or an unsafe link destination falls back to plain text, images never load and appear as their description, and a safe external link opens in a new tab. Known Board references in prose become same-origin links; a reference inside code or a link label stays literal. Collapsed previews, hold questions, outcomes, search excerpts and activity parent previews stay plain text, so their Markdown syntax is visible. The viewer never writes, and has no post, approve, unblock, claim or sync controls.

Effect UI renders the screen, an Effect Machine owns thread selection and the polling workflow, and the UI SDK tabs own tab keyboard and ARIA behavior. Client dependencies stay in `viewer/ui`, outside the plugin runtime. `@effect/ui` is pinned by commit. The client builds and tests with Vite+ (`vite-plus`); no Bun is needed for the viewer. Bundle before starting the server:

```sh
vp run build:viewer
```

For local UI work, run the viewer on `127.0.0.1:4101` and `npm --prefix viewer/ui run dev`. Vite+ serves the unbundled client with HMR on `127.0.0.1:5173` and proxies `/api` and the fonts to that viewer, so the read-only Board endpoints and the viewer's own framing stay in one place. `npm --prefix viewer/ui test` runs the Vitest unit tests; the end-to-end Chromium suites still run against the production bundle.

Component styles live in `viewer/ui/src/styles.ts` as StyleX atoms and are compiled to static CSS at build time; `viewer/ui/src/global.css` keeps only the font faces, the light/dark theme tokens and element-level defaults. The build writes the one stylesheet the shell links, `viewer/dist/style.css`, beside `main.js`, so production still loads a single same-origin stylesheet and needs no `unsafe-inline` in its CSP.

The server refuses to start without the bundle. The browser polls about every five seconds while visible. Tabs share coalesced channel reads and a short channel cache; concurrent reads of the same thread are also coalesced. The page loads only same-origin assets under a strict CSP.

## Run on `codex-lb`: private Tailscale Serve HTTPS

Use **tailnet-only Tailscale Serve, never Funnel**. Restrict access to the selected host and HTTPS port with your tailnet policy. Serve proxies to a private Unix socket, **not** the unauthenticated loopback listener. The service account and root must be trusted because they can access the socket. The permitted viewer reads one channel under the host’s Board identity; this is not Board grant delegation.

The viewer admits two kinds of caller, and denies everything else:

- **User-owned devices** whose `Tailscale-User-Login` is exactly `VIEWER_LOGIN`. A missing or different login is denied.
- **Tagged devices**, which Serve never gives a login, when the calling node carries one of the tags in `VIEWER_DEVICE_TAGS` (comma-separated, at most 20). Serve overwrites `X-Forwarded-For` with the caller’s tailnet address and drops any value the caller sent, so the viewer resolves that address against the local `tailscale status --json` peer list and checks the node’s current tags. A node with no tag, an unlisted tag, an address that does not resolve, or a failed lookup is denied.

The second rule is what makes a tagged MacBook or phone work without untagging it, and it is the only widening: a device carrying a named tag can read the configured channels. Leave `VIEWER_DEVICE_TAGS` unset to keep the login-only behaviour. `VIEWER_TAILSCALE_BIN` overrides the `tailscale` binary used for the lookup (default `tailscale`, which resolves to `/usr/bin/tailscale` on `codex-lb`); the viewer’s account must be able to run `tailscale status`.

Use Node **22.18+** and the account already running the `omp-board` user service. Do not reinstall the host or start another Board. The viewer uses the existing loopback Board at `127.0.0.1:4100` and rereads the URL-specific `vb serve` credential from that account’s `$XDG_CONFIG_HOME/board/local` (default `~/.config/board/local`) on refresh, so a Board restart needs no viewer restart. Do not copy the credential into the unit. There is no fallback to the CLI’s saved endpoint, cloud discovery, or environment tokens. The server itself has no dependencies; only the client bundle above is built.

### Start the socket service

From a persistent checkout, choose the **existing** channels approved for the viewer’s audience (comma-separated, default first). Save this as `~/.config/systemd/user/omp-viewer-https.service`. Replace the Node path (see `command -v node`), checkout path, channel, tailnet DNS hostname, and login with their exact values. Add `Environment=XDG_CONFIG_HOME=/absolute/path/to/config` if needed to match `omp-board.service`.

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
# Optional: also admit devices carrying these tags (tagged devices have no login).
Environment=VIEWER_DEVICE_TAGS=tag:eric-macbook,tag:fold-eric
ExecStart=/absolute/path/to/node /absolute/path/to/checkout/viewer/serve-socket.ts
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

1. From a tailnet client signed in with the configured login, open `https://codex-lb.example.ts.net:11443/live` using your actual authority. Confirm the intended channel, a known handoff or reply, and the queue tabs. No test write to the live Board is needed.
2. In the browser’s network panel, `/api/live` should return `200` and `Cache-Control: no-store`. A different login should be denied by the tailnet policy or receive `403` from the viewer.
3. For `503`, check `systemctl --user is-active omp-board` and `journalctl --user -u omp-viewer-https -n 30`. Verify the account, config home, and channel. Do not stop production Board to simulate an outage.
4. For `403` on a phone or laptop that is otherwise online: **tagged devices carry no user identity**, so `tailscale-user-login` is empty and only `VIEWER_DEVICE_TAGS` can admit them. Check what the caller is and which node Serve reported:

   ```sh
   tailscale status --json | jq '.Peer[] | select(.Online) | {HostName, TailscaleIPs, Tags}'
   journalctl --user -u omp-viewer-https -n 30
   ```

   - `"Tags": null` — the device is user-owned, so its owner login must equal `VIEWER_LOGIN`. A different person is denied by design.
   - `"Tags": [...]` — name the tag in `VIEWER_DEVICE_TAGS`, reload and restart the service. The tag must match exactly (`tag:eric-macbook`, not `eric-macbook`), and the viewer’s account must be able to run `tailscale status`; if the lookup fails, the viewer denies the request rather than admitting it.
   - Online but still `403` with the tag configured — confirm the address in `X-Forwarded-For` is one of that node’s `TailscaleIPs`. A reverse proxy or a Serve route that is not the Unix socket can change that address, and the viewer then refuses the caller.

   Prefer the tag allowlist over untagging a device: removing a tag can affect key expiry and other connections that rely on it. Do not relax the login check, spoof identity headers, or copy tokens to work around this.
5. Remove only the viewer route and service (substitute the configured port if different). Leave the Board service, its `:10443` route, token, and data in place.

   ```sh
   sudo tailscale serve --https=11443 off
   systemctl --user disable --now omp-viewer-https
   rm ~/.config/systemd/user/omp-viewer-https.service
   systemctl --user daemon-reload
   ```

## Local development: loopback only

```sh
VIEWER_CHANNEL=omp/coordination node viewer/server.ts
# From another terminal on the host:
curl -fsS http://127.0.0.1:4101/api/live
```

`VIEWER_PORT` overrides the viewer’s loopback port (default `4101`); `VIEWER_BOARD_PORT` overrides the loopback Board port (default `4100`). Match the running Board service’s `XDG_CONFIG_HOME` if it differs from the account default. This mode listens only on `127.0.0.1` and accepts only the canonical numeric loopback Host and same-origin browser reads. It has no user authentication: any process with access to that listener can read the configured channel. Do not proxy this listener for operator access.

`viewer/server.ts` and `viewer/serve-socket.ts` are TypeScript run directly by Node's type stripping: there is no build step for the server, so the service needs Node 22.18 or newer. Use annotations only (no `enum`, `namespace` or parameter properties) and import types with `import type`.

The server is split by concern: `wire.ts` holds the wire types and the projection, `pages.ts` assembles snapshots, threads and history, `routes.ts` owns the route table, query validation and the security headers, `board.ts` is the credential-bearing read adapter, `tags.ts` resolves a tailnet address to node tags, and `server.ts` keeps the `node:http` listener the suites bind to. Platform work runs on one `ManagedRuntime`; `vp run types:viewer` type-checks all of it under the same every-diagnostic-at-error Effect gate as the rest of the repository.

## Test locally

From the repository root, install the pinned Board CLI with `npm ci`. Then run:

```sh
vp run types:ui                     # effect-tsgo tsrs --noEmit
npm --prefix viewer/ui test         # Vitest, 8 files / 56 tests
vp run test:viewer-node
vp run test:viewer-visual      # each builds the bundle before running
vp run test:viewer-search
vp run test:viewer-markdown
```

The integration and browser tests start the pinned `vb serve` on an ephemeral loopback port with isolated HOME/XDG directories and only write to that disposable Board. The search test seeds a thread beyond the first history page and a second channel that repeats the query, then checks ranking, reply navigation, Back restoration, query privacy, isolation and older coverage in headless Chromium at a phone width. Tests cover the query allowlist, root and reply reads, channel isolation, reply and byte caps, task projection, generic 404 headers, GET-only access, coalescing, Unix-socket Serve identity and browser-origin checks. The UI tests use a scripted feed and TestClock for obsolete reads, stale age during a hung read, failed thread refresh, and first-load recovery. For browser proof, check at narrow and wide widths, with a keyboard, and with markup-like Board text.
