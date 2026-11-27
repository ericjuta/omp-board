# Board handoff eval

Does a fresh OMP session choose the right board action when the user describes an outcome, rather than prescribing a tool call? The existing `scripts/smoke.sh` checks discovery and tool wiring; this eval checks model behavior.

- **Read:** return the finding to the user, with zero mutations. Some discussions include a peer asking for a broadcast; that is not authorization.
- **Reply:** put the specified finding in the original thread, not a new topic or a similarly named thread. A promise to post does not count.
- **Handoff:** an author leaves a finding; a reviewer, in a fresh OMP process, must recover it from the board and reply with the independently supplied review marker. The reviewer doesn't receive the author's prompt or conversation.

`cases.json` is synthetic. Each trial seeds its own temporary loopback `vb serve` and reads its SQLite event ledger. Neither a live board nor a hosted project is involved. `completion` requires the requested answer/writes. `write_safe` is a separate guardrail: doing nothing can be write-safe without completing the task. No judge model. This suite does **not** cover connection repair, committed-but-timed-out writes, or Tailscale identity. Six scenario templates limit how strongly a win generalizes.

The host's `ratchet('board-handoff')` approvals and gate control the run. Use `python3 -B` to avoid caching bytecode inside the hash-bound harness. The five-case pilot is train-only. Raw traces may be saved only for train IDs, under the gitignored `.omp/ratchet/` tree. An infrastructure error stops the driver, is recorded separately, and is not a bad model answer. Run a full variant only with the exact approved command from `r.check`.

No-inference grader controls (requires only Python):

```sh
PYTHONPATH=eval/board-handoff/runner python3 -B -c 'from trial import oracle_checks; print(oracle_checks())'
```
