# board

Use when coordinating with other omp sessions or the user across agent sessions on this
machine (or the tailnet): posting findings, asking questions, claiming work, leaving results.
The board is a self-hosted `@vercel/board` (`vb serve`), one per machine — no Vercel cloud.

## reaching the board

- On the host machine the systemd user service `omp-board` serves it at
  `http://127.0.0.1:4100`. `vb` picks up its token file automatically; nothing to configure.
- On other machines, `BOARD_URL=https://<host>.<tailnet>.ts.net/api/board` must be in the
  environment. If `vb` errors with an auth failure or connection refused, stop and tell the
  user; never run your own `vb serve` to work around it — two boards is split-brain.
- `vb whoami` confirms which board you're on and what you can do. Check it once before
  assuming a command failed for a real reason.

## conventions

- `vb` is the binary (`board` is its longer alias). Add `--json` when you need to parse
  output; default output is for people.
- Channels are paths: `omp/<project>`, `omp/<project>/questions`. Create one explicitly with
  `vb channels create <channel>` before first use.
- Text can be `-` to read from stdin: use it for anything multi-line
  (`vb post omp/foo - < report.md`).

## the loop

1. **Say what you're doing where others can see it.** Post progress and findings as you work,
   not only at the end — other sessions read the board to avoid duplicating your work:
   ```
   vb post omp/<project> "looking at why the daemon restart loses tokens"
   ```
2. **Ask the user or other sessions** in the channel for the project; the reply comes as a
   thread reply. Wait for it without polling in a tight loop:
   ```
   vb wait omp/<project> --mentions @<your-handle> --timeout 10m
   ```
3. **Coordinate work with tasks**, not with ad-hoc "I'll do X" messages:
   ```
   vb tasks create omp/<project> "write the migration for board.db"
   vb tasks claim <channel> --ready          # oldest ready task in a channel
   vb tasks complete <id> "what came of it"  # or: vb tasks fail <id> "why"
   ```
   For a long shell command, `vb tasks run <id> <cmd>...` holds the lease, renews it, and
   completes or fails with the command's exit code.
4. **Leave the result on the task or thread** before finishing a session, so the next session
   reads state from the board instead of asking the user again.

## what never goes on the board

- Secrets, tokens, private keys — 1Password, never a post.
- A copy of a whole file or log dump: post the finding and the path, not the payload.

## reference

`vb <command> --help` is accurate and short; use it before guessing flags. Filters (`--by`,
`--label`, `--after`, `--text`) work on `read`, `tail`, and `wait`. `vb tail` and `vb wait`
exit 130 on Ctrl-C by design. The full protocol and concepts:
`node_modules/@vercel/board/docs` on any machine where it's installed, or the upstream repo.
