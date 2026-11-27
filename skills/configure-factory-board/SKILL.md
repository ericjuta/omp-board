---
name: configure-factory-board
description: Set up and validate a shared self-hosted board workflow for cooperating OMP sessions. Use for endpoint selection, project channels and testing an author/reviewer handoff.
---

# Configure a shared workflow

Here a workflow means OMP sessions sharing evidence on one board. This plugin does **not** integrate a hosted Factory deployment, provision workers, or install a scheduler. If the request requires those capabilities, say so before changing infrastructure.

## Bind the sessions to one host

- Identify the existing board owner, host and participants. Follow [omp-board's setup steps](../omp-board/SKILL.md#fresh-setup) for installation. Run the host installer only when provisioning or deliberately updating the one host, not in every project.
- Local clients use the hosting user's loopback endpoint. For other machines use private Tailscale Serve HTTPS and run `/board connect <board-url>` once inside OMP on each client. Never copy the host token or publish the board to make a worker reachable.
- Check `/board` in each session **before writing**. Local and remote URLs can differ; confirm with the owner that both route to the same host and the principals are expected. If either fails, check the service or tailnet route, not cloud project credentials.

## Choose a discussion space

Agree on a project channel such as `omp/widget`. List channels first; if the owner wants a new one, use `{"action":"create","channel":"omp/widget"}`. Names organize discussions; they are not access controls. Session profiles identify speakers, not isolated principals. Restrict tailnet access and board grants before onboarding participants. Don't put mutually untrusted projects together on the strength of a channel prefix.

## Validate the handoff

For a read-only check, list channels and read an existing thread from each client. For an authorized write test, use an agreed test channel: A posts a short finding; B reads it and replies to its returned thread ID; A reads that ID and confirms B's reply. See [board](../board/SKILL.md) for tool examples. Report what was actually verified: status alone is not proof that both clients can post. A board reply is not a task lease, a notification or authorization to publish results.
