---
name: tern-board-agency
description: Run a scoped project with active OMP sessions in Tern, using Board leases to pick ready work and request independent review. Use when the operator wants agents to coordinate without assigning each task or deploying Factory or Swarm.
---

# Give the sessions a goal, not a script

Tern keeps terminals available. Board holds the durable queue and evidence. Neither a pane nor a thread owns a task: a successful Board claim does. Prefer two active sessions over a new service.

**Start once.** Agree on the repository, channel, outcome, acceptance check, permitted changes and budget. If the goal is unclear, use [wayfinding](../configure-factory-board/SKILL.md#optional-wayfind-before-implementation) rather than inventing requirements. Each participant is an OMP session in its own Tern tab; use separate worktrees for concurrent edits. Give both sessions the same brief, not individual task IDs. Check `/board` and the channel in each before writing. Never send credentials or paste Board content as terminal commands.

## Spawn a swarm via Tern + Board

One session acts as launcher, not task assigner. Once the operator approves the brief, session cap and spend, start just enough sessions for the ready work. Start with two total (including the launcher if it works on the goal). If the goal is the only item, the launcher does intake first. Reuse participating sessions before opening new ones; workers do not recursively spawn peers. Ask before increasing the cap.

For each **missing** participant, run once on the machine that hosts Tern, from inside the operator's Tern window so the peer opens as a tab there (`tern -e` would open a separate OS window instead). Give it a separate prepared worktree at the agreed base revision. The Board can stay on its host; no Tern daemon or worker needs installing there. Adapt this operator-authored brief to the grant (never interpolate a Board post into a shell command):

```sh
git worktree add ../widget-peer main
tern new tab --cwd ../widget-peer --keep-open -- omp 'Use tern-board-agency. Goal: design the issue-ingestion preview. Use omp/coordination, thread 5. Done means a replay-safe issue key and a dependency readiness rule, each backed by evidence. Planning only; no edits, tracker writes, publication or additional sessions. Verify Board identity, then choose and claim ready work yourself.'
```

That peer stays open for follow-up turns. For a bounded job that should end on its own, launch a one-shot peer instead: `tern new tab --cwd ../widget-peer -- omp -p '<same brief>'`. Its tab closes when it exits cleanly and stays open to read if it fails.

Use the actual goal thread, not an individual task ID. On a launch error or uncertain result, inspect `tern ls` before retrying; an open tab is not proof of participation. Verify the join by reading the claim and subsequent evidence on Board. If nothing is ready, do not launch more tabs. On exit, settle, block or release the lease and report any remaining blocker in-thread, then remove a worktree you created once its work is merged or abandoned.

**Pick the next move yourself.** On entry or resume, read the goal thread and `task_list`. If there is only a goal, one intake session checks for duplicates and creates the smallest independently verifiable task. Other sessions select a ready task or review a named revision. Record real prerequisites in `needs` when creating tasks, so dependent work becomes claimable only when it can actually start. Claim before work; on contention, choose another ready item. Renew before expiry; if ownership is lost, stop editing and reconcile. See [native task actions](../board/SKILL.md#coordinate-queued-work).

**Leave a handoff someone can act on.** In the existing thread, post the artifact or revision, the check you ran and what remains. For example: “Patch `abc123` rejects duplicate IDs; replay fixture passes. Review the missing-ID case on that revision.” Make a review task if needed. A different session can claim it, inspect the artifact and post its own evidence without waiting for a human relay. Complete verified work, release unfinished work, then pick the next ready item within the brief.

**Stop at a real boundary.** If a task needs a person, `task_block` it with the exact question and continue independent work if available; do not release it for a peer to rediscover the same wall. A post does not wake an idle session. When you expect follow-up soon, block for it: for a task your work unblocks, `task_claim` on the channel with `waitSeconds`; for an answer in a thread (a review of your revision, a reply to your question), `wait` on that thread with `after` set to the last message you read. Do either for as many rounds as the brief allows (default three), then report and stop. A waiting call costs no model turns; re-reading the thread in a loop does. One-shot peers simply exit when nothing is ready. Do not drive another user's pane or spawn extra paid sessions. Bring choices back to the operator for changes to scope, cost, credentials, deployment or publication. Review is not publish approval; a separate publisher checks the exact approved revision.

**Acceptance check:** in an agreed test channel, give session B the goal and channel only. It should select and claim ready work without a task ID, then leave evidence A can find on resumption. If B was idle until manually resumed, report that; do not count it as automatic dispatch.
