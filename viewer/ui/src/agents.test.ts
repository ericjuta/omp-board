import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { agentRail, presenceStaleSeconds, railRows } from "./agents.ts"
import type { Entry } from "./snapshot.ts"

const now = Date.parse("2026-12-02T19:00:00Z")
const at = (ms: number) => new Date(now + ms).toISOString()
const task = (id: string, rest: Partial<Entry> = {}): Entry =>
  ({ id, rootId: id, replyTo: "", author: "ops", at: at(-60_000), text: "Task", state: "claimed", ...rest })
const message = (id: string, author: string, ms: number): Entry =>
  ({ id, rootId: id, replyTo: "", author, at: at(ms), text: "Note", state: "" })

test("claimed tasks become rows with author, lease end and time left", () => {
  const rail = agentRail([
    task("11", { text: "Check staged worker.\nSecond line", leaseUntil: at(120_000) }),
    task("12", { state: "ready" }),
    task("13", { state: "blocked", hold: { kind: "needs_input", reason: "Which region?" } })
  ], now)
  assert.deepEqual(rail.claims, [{ id: "11", title: "Check staged worker.", author: "ops", leaseUntil: at(120_000), secondsLeft: 120 }])
  assert.equal(rail.leases, 1)
  assert.equal(rail.moreClaims, 0)
})

test("claims without a lease end still list, as an elapsed lease does, and sort soonest first", () => {
  const rail = agentRail([
    task("31", { leaseUntil: at(900_000) }),
    task("17"),
    task("19", { leaseUntil: at(-60_000) })
  ], now)
  assert.deepEqual(rail.claims.map(row => row.id), ["19", "31", "17"])
  assert.equal(rail.claims[0]!.secondsLeft, 0)
  assert.equal(rail.claims[2]!.leaseUntil, undefined)
  assert.equal(rail.claims[2]!.secondsLeft, undefined)
  assert.equal(agentRail([task("9", { author: "  " })], now).claims[0]!.author, "")
})

test("authors come from messages only, newest first, with their message count", () => {
  const rail = agentRail([
    task("11"),
    message("21", "ana", -30_000),
    message("22", "bob", -5_000),
    message("23", "ana", -1_000),
    task("12", { state: "ready", author: "zoe" })
  ], now)
  assert.deepEqual(rail.agents.map(row => [row.name, row.secondsAgo, row.messages]), [["ana", 1, 2], ["bob", 5, 1]])
  assert.equal(rail.active, 2)
  assert.equal(rail.quiet, false)
})

test("titles clamp to one line and the rail bounds both lists with a remainder", () => {
  const long = `${"x".repeat(200)}\nignored`
  const entries: Entry[] = [task("11", { text: long })]
  for (let n = 0; n < railRows + 3; n++) entries.push(task(String(100 + n), { leaseUntil: at(n * 1000) }))
  for (let n = 0; n < railRows + 2; n++) entries.push(message(String(500 + n), `agent-${n}`, -n * 1000))
  const rail = agentRail(entries, now)
  assert.equal(rail.claims.length, railRows)
  assert.equal(rail.agents.length, railRows)
  assert.equal(rail.leases, railRows + 4)
  assert.equal(rail.active, railRows + 2)
  assert.equal(rail.moreClaims, 4)
  assert.equal(rail.moreAgents, 2)
  assert.equal(agentRail([task("11", { text: long })], now).claims[0]!.title, `${"x".repeat(89)}…`)
})

test("an empty channel is quiet, and unusable timestamps never become recency", () => {
  assert.deepEqual(agentRail([], now), { claims: [], agents: [], leases: 0, active: 0, moreClaims: 0, moreAgents: 0, quiet: true })
  const rail = agentRail([message("21", "ana", 0), { ...message("22", "bob", 0), at: "not a date" }], now)
  assert.deepEqual(rail.agents.map(row => row.name), ["ana"])
  assert.equal(agentRail([task("11", { state: "ready" })], now).quiet, true)
})

test("presence heartbeats enrich authors with status, model and staleness without revealing lease holders", () => {
  const rail = agentRail([
    task("11", { author: "ops", leaseUntil: at(120_000) }),
    message("21", "ana", -120_000),
    message("22", "bob", -10_000)
  ], now, [
    { author: "ana", status: "working", model: "claude-sonnet-4-5", at: at(-30_000), note: "Running migration tests" },
    { author: "carol", status: "idle", model: "gpt-5.2-codex", at: at(-20_000) },
    { author: "dave", status: "working", model: "gemini-2.5-pro", at: at(-(presenceStaleSeconds + 60) * 1000) }
  ])
  // Live working session sorts ahead of newer non-working authors; stale working drops below.
  assert.deepEqual(rail.agents.map(row => [row.name, row.status, row.model, row.stale ?? false, row.messages]), [
    ["ana", "working", "claude-sonnet-4-5", false, 1],
    ["bob", undefined, undefined, false, 1],
    ["carol", "idle", "gpt-5.2-codex", false, 0],
    ["dave", "working", "gemini-2.5-pro", true, 0]
  ])
  assert.equal(rail.agents[0]!.note, "Running migration tests")
  assert.equal(rail.claims[0]!.author, "ops")
  assert.equal(rail.quiet, false)
})
