import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import {
  cardId, changesSince, disclosureKey, duration, leaseSeconds, leaseWindowElapsed, leaseWindowSeconds, maxChannels, maxRemembered,
  nextLease, nextStep, readVisits, recordVisit, scopeName, visitOf, waitingDetail
} from "./presentation.ts"
import type { Entry } from "./snapshot.ts"

const now = Date.parse("2026-11-27T19:00:00Z")
const at = (ms: number) => new Date(now + ms).toISOString()
const entry = (id: string, rest: Partial<Entry> = {}): Entry => ({ id, rootId: id, replyTo: "", author: "ops", at: at(0), text: "Task", state: "ready", ...rest })

test("lease countdown rounds up, uses seconds alone under a minute, and leaves elapsed state to Board", () => {
  assert.equal(leaseSeconds(at(32_001), now), 33)
  assert.equal(leaseSeconds(undefined, now), undefined)
  assert.equal(leaseSeconds("invalid", now), undefined)
  assert.equal(leaseSeconds(at(-1), now), 0)
  assert.equal(duration(33), "33s")
  assert.equal(duration(60), "1m 00s")
  assert.equal(duration(128), "2m 08s")
})

test("lease progress fills only the elapsed portion of the final 15 minutes", () => {
  assert.equal(leaseWindowSeconds, 900)
  assert.equal(leaseWindowElapsed(1800), 0)
  assert.equal(leaseWindowElapsed(900), 0)
  assert.equal(leaseWindowElapsed(450), 450)
  assert.equal(leaseWindowElapsed(0), 900)
})

test("the strip picks the next unelapsed lease and ticks without changing its target", () => {
  const leased = [entry("11", { leaseUntil: at(600_000) }), entry("19", { leaseUntil: at(0) }), entry("21", { leaseUntil: at(308_000) })]
  assert.deepEqual(nextLease(leased, now), { id: "21", seconds: 308 })
  assert.deepEqual(nextLease(leased, now + 1000), { id: "21", seconds: 307 })
  assert.deepEqual(nextLease(leased, now + 601_000), { id: "19", seconds: 0 })
  assert.equal(nextLease([], now), undefined)
})

test("the strip names one waiting task and at most two of its dependencies", () => {
  const needs = ["13", "15", "11"].map(id => ({ id, state: "" }))
  const waiting = [entry("13", { needs: needs.slice(2) }), entry("17", { needs })]
  assert.deepEqual(waitingDetail(waiting), { id: "17", needs: ["13", "15"], more: 1 })
  assert.equal(waitingDetail([entry("17")]), undefined)
})

test("every open task names the move and the session that makes it, and settled work names none", () => {
  assert.equal(nextStep(entry("11", { state: "blocked", hold: { kind: "needs_input", reason: "Which region?" } })), "Answer in the thread from an OMP session")
  assert.equal(nextStep(entry("11", { state: "blocked", hold: { kind: "awaiting_approval", reason: "Ship it?" } })), "Approve or reject in the thread from an OMP session")
  assert.equal(nextStep(entry("11", { state: "blocked" })), "Answer in the thread from an OMP session")
  assert.equal(nextStep(entry("11", { state: "ready" })), "Claim it from an OMP session")
  assert.equal(nextStep(entry("11", { state: "claimed", leaseUntil: at(60_000) })), "Renew or release it from its session")
  assert.equal(nextStep(entry("11", { state: "failed" })), "Reopen it from the session that owns it, if worth another try")
  for (const state of ["completed", "canceled", "waiting", ""]) assert.equal(nextStep(entry("11", { state })), undefined)
})

test("a stored visit is read only when it has the shape the viewer wrote", () => {
  const rejected = [undefined, "", "not json", "[]", "null",
    JSON.stringify({ "acme/widget": { at: "yesterday", states: {} } }),
    JSON.stringify({ "acme/widget": { at: at(0), states: [] } })]
  for (const raw of rejected) assert.deepEqual(Object.keys(readVisits(raw)), [], `accepted ${String(raw)}`)
  // A state the Board never produces is dropped rather than turned into a change.
  const stored = JSON.stringify({ "acme/widget": { at: at(0), states: { "11": "ready", "12": 5, "13": "not-a-board-state" } } })
  assert.equal(visitOf(stored, "acme/widget")?.at, at(0))
  assert.deepEqual(Object.entries(visitOf(stored, "acme/widget")?.states ?? {}), [["11", "ready"]])
  assert.equal(visitOf(stored, "acme/quiet"), undefined)
})

test("the bound evicts the least recently read id, not the lowest id", () => {
  const newer = Array.from({ length: maxRemembered }, (_, n) => ({ id: String(5_000 + n), state: "ready" }))
  const filled = recordVisit("", "acme/widget", newer, at(0))
  const older = Array.from({ length: 201 }, (_, n) => ({ id: String(1_101 + n), state: "" }))
  const visit = visitOf(recordVisit(filled, "acme/widget", older, at(1_000)), "acme/widget")!
  // Reading an older thread now makes its ids the most recent: they survive, the stale ones go.
  assert.equal(Object.hasOwn(visit.states, "1301"), true)
  assert.equal(visit.order.at(-1), "1301")
  assert.equal(Object.keys(visit.states).length, maxRemembered)
  assert.deepEqual([...changesSince(older, visit).fresh], [])
  assert.equal(Object.hasOwn(visit.states, "5000"), false)
})

test("rereading ids refreshes their recency, so an unchanged reload stays quiet", () => {
  const all = Array.from({ length: maxRemembered }, (_, n) => ({ id: String(n + 1), state: "ready" }))
  const filled = recordVisit("", "acme/widget", all, at(0))
  // A reread of the oldest ids plus the 100 messages the record had forgotten, as a real view would.
  const reread = [
    ...Array.from({ length: 200 }, (_, n) => ({ id: String(n + 1), state: "ready" })),
    ...Array.from({ length: 100 }, (_, n) => ({ id: String(2_000 + n), state: "" }))
  ]
  const visit = visitOf(recordVisit(filled, "acme/widget", reread, at(1_000)), "acme/widget")!
  assert.equal(Object.keys(visit.states).length, maxRemembered)
  assert.deepEqual([...changesSince(reread, visit).fresh], [])
  assert.equal(visit.order.at(-1), "2099")
  // The evicted ids are the ones this read did not show, not the ones it just rendered.
  assert.equal(Object.hasOwn(visit.states, "201"), false)
  assert.equal(Object.hasOwn(visit.states, "301"), true)
})

test("a record written before order existed still reads, with key order as the best available recency", () => {
  const legacy = JSON.stringify({ "acme/widget": { at: at(0), states: { "11": "ready", "12": "claimed" } } })
  assert.deepEqual(visitOf(legacy, "acme/widget")?.order, ["11", "12"])
  assert.deepEqual(Object.entries(visitOf(legacy, "acme/widget")?.states ?? {}), [["11", "ready"], ["12", "claimed"]])
})

test("a channel named constructor or __proto__ is an ordinary key and never a prototype", () => {
  const stored = JSON.stringify({ constructor: { at: at(0), states: { "11": "ready" } }, ["__proto__"]: { at: at(0), states: { "12": "claimed" } } })
  assert.equal(visitOf(stored, "constructor")?.at, at(0))
  assert.equal(visitOf(stored, "__proto__")?.at, at(0))
  // Without a record for the channel, a hostile name resolves to nothing instead of Object.prototype.
  assert.equal(visitOf("", "constructor"), undefined)
  assert.equal(visitOf(JSON.stringify({ other: { at: at(0), states: {} } }), "__proto__"), undefined)
  const empty = changesSince([{ id: "11", state: "ready" }], visitOf("", "constructor"))
  assert.equal(empty.fresh.size, 0)
  const written = recordVisit("", "constructor", [{ id: "11", state: "claimed" }], at(5_000))
  assert.equal(visitOf(written, "constructor")?.at, at(5_000))
})

test("the delta marks what appeared and what moved, and never invents a baseline", () => {
  const visit = { at: at(0), states: { "11": "ready", "12": "", "13": "claimed" }, order: ["11", "12", "13"] }
  const entries = [
    { id: "11", state: "claimed" }, // moved
    { id: "12", state: "" }, // a message that is still a message
    { id: "13", state: "claimed" }, // unchanged
    { id: "14", state: "ready" }, // fresh
    { id: "15", state: "" } // fresh message
  ]
  const delta = changesSince(entries, visit)
  assert.deepEqual([...delta.fresh], ["14", "15"])
  assert.deepEqual([...delta.moved], ["11"])
  const first = changesSince(entries, undefined)
  assert.equal(first.fresh.size, 0)
  assert.equal(first.moved.size, 0)
})

test("a visit record merges its channel, keeps other channels, and stays bounded", () => {
  const other = JSON.stringify({ "acme/quiet": { at: at(0), states: { "9": "ready" } } })
  const written = recordVisit(other, "acme/widget", [{ id: "11", state: "ready" }], at(1_000))
  assert.equal(visitOf(written, "acme/quiet")?.at, at(0))
  assert.deepEqual(Object.entries(visitOf(written, "acme/quiet")?.states ?? {}), [["9", "ready"]])
  assert.deepEqual(Object.entries(visitOf(written, "acme/widget")?.states ?? {}), [["11", "ready"]])
  const again = recordVisit(written, "acme/widget", [{ id: "11", state: "claimed" }, { id: "12", state: "" }], at(2_000))
  assert.equal(visitOf(again, "acme/widget")?.at, at(2_000))
  assert.deepEqual(Object.entries(visitOf(again, "acme/widget")?.states ?? {}), [["11", "claimed"], ["12", ""]])
  // A later read merges over the earlier one instead of replacing it: a thread, then the lists.
  const merged = recordVisit(JSON.stringify({ "acme/widget": { at: at(0), states: { "9": "ready" } } }), "acme/widget", [{ id: "11", state: "claimed" }], at(1_000))
  assert.deepEqual(Object.entries(visitOf(merged, "acme/widget")?.states ?? {}), [["9", "ready"], ["11", "claimed"]])
  const many = Array.from({ length: maxRemembered + 50 }, (_, n) => ({ id: String(n + 1), state: "ready" }))
  const bounded = visitOf(recordVisit("", "acme/widget", many, at(0)), "acme/widget")?.states ?? {}
  assert.equal(Object.keys(bounded).length, maxRemembered)
  // The bound drops the oldest ids, not the newest: a long thread's last reply stays remembered.
  assert.equal(Object.hasOwn(bounded, "1"), false)
  assert.equal(bounded[String(maxRemembered + 50)], "ready")
  // An imported record is trimmed on the next write too, not preserved forever.
  const imported = JSON.stringify({ "acme/quiet": { at: at(0), states: Object.fromEntries(Array.from({ length: maxRemembered + 100 }, (_, n) => [String(n + 1), "ready"])) } })
  const trimmed = recordVisit(imported, "acme/widget", [{ id: "11", state: "ready" }], at(3_000))
  assert.equal(Object.keys(visitOf(trimmed, "acme/quiet")?.states ?? {}).length, maxRemembered)
  // Rotating the configured channels cannot grow the single stored record without limit.
  let rotated = ""
  for (let n = 0; n <= maxChannels + 4; n++) rotated = recordVisit(rotated, `acme/c${n}`, [{ id: "1", state: "ready" }], at(n * 1_000))
  assert.equal(Object.keys(readVisits(rotated)).length, maxChannels)
  assert.equal(visitOf(rotated, `acme/c${maxChannels + 4}`)?.at, at((maxChannels + 4) * 1_000))
  assert.equal(visitOf(rotated, "acme/c0"), undefined)
})

test("a control names its list, so the same task in the rail and the goal list stays distinct", () => {
  assert.equal(scopeName("goal"), "goal tasks")
  assert.equal(scopeName("overview"), "overview")
  assert.notEqual(scopeName("goal"), scopeName("overview"))
})

test("card and disclosure keys survive a state change but are scoped to their list (and channel for disclosure state)", () => {
  const ready = entry("19")
  const leased = { ...ready, state: "claimed", leaseUntil: at(33_000) }
  for (const scope of ["overview", "queue"] as const) {
    const key = (task: Entry) => disclosureKey("acme/widget", scope, task.id)
    assert.equal(key(ready), key(leased))
    assert.equal(cardId(scope, ready.id), cardId(scope, leased.id))
    assert.notEqual(key(ready), disclosureKey("acme/quiet", scope, leased.id))
    assert.notEqual(key(ready), disclosureKey("acme/widget", scope, "21"))
  }
  assert.notEqual(disclosureKey("acme/widget", "overview", "19"), disclosureKey("acme/widget", "queue", "19"))
})
