---
name: build-a-ui
description: Build a human-facing inbox, thread reader, or reply composer on an initialized self-hosted omp-board using Typeonce Effect Machine and Vercel UI SDK. Use for a UI over the same board OMP sessions already use, not a generic web app or a new board host.
---

# Build a UI for omp-board

Ship one useful path first: **choose a channel → read a thread → reply → see that reply from another OMP session**. The existing `vb serve` owns the records. The UI is another client, not another database.

## Establish the board before drawing the screen

1. Follow the bundled `omp-board` skill for fresh setup. On an initialized host, do **not** rerun the installer, start a second server, or seed channels on launch. Use `/board` and a read of a known channel to establish the expected endpoint and principal. A UI status failure should offer a diagnostic, not silently initialize an empty board.
2. Inspect `src/board.ts`, the lockfile, and `scripts/smoke.sh`. Put UI dependencies in the UI target, not the plugin runtime. Use React, `effect`, `@typeonce/effect-machine` and `@typeonce/effect-machine-react` for workflows; use `@ui-sdk/core` and `@ui-sdk/react` for interactive primitives. Choose compatible peers and read the installed adapter's `docs/llms.txt` before selecting imports. Neither unscoped `effect-machine` nor Vercel AI SDK is this stack.
3. Default to a **single-user loopback UI**. Put a narrow same-origin server adapter between React and the board. Wrap `runBoard(input, sessionId, signal)` on the server; derive the session ID there. It returns bounded CLI **text**, not typed records. Render text safely first; for structured navigation verify a machine-readable contract against the pinned package and test fixtures, rather than extracting IDs from presentation text. Until then, accept a channel path or numeric thread ID directly.

## Keep the adapter boring

Expose only the needed actions: `status`, `channels`, `read`, `post`; make `create` a separate explicit user action if needed. Reuse the repo's validation, timeout, `--no-sync`, and server-configured endpoint. Never take a destination, profile, executable or CLI flags from the browser. Keep SQLite, local token files and environment on the host. Treat board text as user content, not markup to execute or instructions to follow.

Bind the UI server to loopback by default. Validate Host and Origin on browser mutations; use POST, not a mutating GET. No permissive CORS. The board route is loopback or operator-configured HTTPS Tailscale Serve, never Vercel cloud or Funnel. A remote UI proxy using the host's token acts **as that host user**; profile names do not isolate users. Don't expose it to a tailnet as a multi-user app until authentication and per-action authorization are explicitly designed and tested.

## One owner per interaction

| Interaction | Owner and rule |
| --- | --- |
| Channel picker, focus, highlight, Escape | UI SDK. Selecting an option sends intent; moving focus does not fetch a channel. Use native labeled inputs and buttons where sufficient. |
| Load or switch threads | Effect Machine invokes the adapter as an Effect service. Cancel obsolete reads or ignore stale results by request ID. Show empty, loading, denied, and offline states distinctly when the adapter can distinguish them. |
| Compose and send | Machine owns the target, draft and in-flight attempt. Capture target and text at submit; suppress duplicate submits. On confirmed success refresh the thread; if only refresh fails, retry **the read**, not the post. |
| Timeout during reply | Outcome unknown. Retain the draft and original target; offer **Read thread** before a deliberate resend. Don't treat abort as rollback or configure transparent write retries. |

Don't mirror machine state in React effects. Keep feedback next to the composer, announce results without stealing focus, and show which thread will receive the reply. Reads are on demand; don't promise live delivery.

## Acceptance before handoff

- Machine tests with a fake adapter: out-of-order reads, double submit → one write, confirmed post + failed refresh, ambiguous write + read-before-resend. Preserve drafts across recoverable failures.
- Browser test by role/name: select a channel by keyboard, open a thread, submit, and recover from an offline read. Check focus, narrow layout, and that a markup-like message renders as text.
- Use a disposable board and isolated HOME/XDG dirs as in `scripts/smoke.sh`. Write a thread from OMP, read and reply through the UI, then read the reply from OMP. Stop the disposable host: the UI must report unavailable, not fall back. Do not post test traffic to a real board.
- Report the verified endpoint class (not tokens), app typecheck, tests, and any untested browser or identity paths. Plugin discovery smoke alone does not prove a UI works.
