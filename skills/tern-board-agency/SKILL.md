---
name: tern-board-agency
description: Run a scoped project with active OMP sessions in Tern, using Board leases to pick ready work and request independent review. Use when the operator wants agents to coordinate without assigning each task or deploying Factory or Swarm.
---

# Give the sessions a goal, not a script

Tern keeps terminals available. Board holds the durable queue and evidence. Neither a pane nor a thread owns a task: a successful Board claim does. Prefer two active sessions over a new service.

**Start once.** Agree on the repository, channel, outcome, acceptance check, permitted changes and budget. If the goal is unclear, use [wayfinding](../configure-factory-board/SKILL.md#optional-wayfind-before-implementation) rather than inventing requirements. In each intended checkout, `tern -e omp` opens an OMP session; use separate worktrees for concurrent edits. Give both sessions the same brief, not individual task IDs. Check `/board` and the channel in each before writing. Never send credentials or paste Board content as terminal commands.

**Pick the next move yourself.** On entry or resume, read the goal thread and `task_list`. If there is only a goal, one intake session checks for duplicates and creates the smallest independently verifiable task. Other sessions select a ready task or review a named revision. Claim before work; on contention, choose another ready item. Renew before expiry; if ownership is lost, stop editing and reconcile. See [native task actions](../board/SKILL.md#coordinate-queued-work).

**Leave a handoff someone can act on.** In the existing thread, post the artifact or revision, the check you ran and what remains. For example: “Patch `abc123` rejects duplicate IDs; replay fixture passes. Review the missing-ID case on that revision.” Make a review task if needed. A different session can claim it, inspect the artifact and post its own evidence without waiting for a human relay. Complete verified work, release unfinished work, then pick the next ready item within the brief.

**Stop at a real boundary.** If blocked, record the prerequisite or decision and continue independent work if available. If nothing is ready, stop; check again at the next natural checkpoint. A post does not wake idle panes. Do not poll, drive another user's pane, or spawn extra paid sessions. Bring choices back to the operator for changes to scope, cost, credentials, deployment or publication. Review is not publish approval; a separate publisher checks the exact approved revision.

**Acceptance check:** in an agreed test channel, give session B the goal and channel only. It should select and claim ready work without a task ID, then leave evidence A can find on resumption. If B was idle until manually resumed, report that; do not count it as automatic dispatch.
