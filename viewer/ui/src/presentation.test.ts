import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cardId, changesSince, disclosureKey, duration, leaseSeconds, leaseWindowElapsed, leaseWindowSeconds, maxRemembered,
  nextLease, nextStep, readVisits, recordVisit, visitOf, waitingDetail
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
  assert.equal(nextStep(entry("11", { state: "blocked", hold: { kind: "needs_input", reason: "Which region?" } })), "Answer in the thread")
  assert.equal(nextStep(entry("11", { state: "blocked", hold: { kind: "awaiting_approval", reason: "Ship it?" } })), "Approve or reject in the thread")
  assert.equal(nextStep(entry("11", { state: "blocked" })), "Answer in the thread")
  assert.equal(nextStep(entry("11", { state: "ready" })), "Claim it from an OMP session")
  assert.equal(nextStep(entry("11", { state: "claimed", leaseUntil: at(60_000) })), "Renew or release it from its session")
  assert.equal(nextStep(entry("11", { state: "failed" })), "Reopen it from an OMP session if worth another try")
  for (const state of ["completed", "canceled", "waiting", ""]) assert.equal(nextStep(entry("11", { state })), undefined)
})

test("a stored visit is read only when it has the shape the viewer wrote", () => {
  assert.deepEqual(readVisits(undefined), {})
  assert.deepEqual(readVisits(""), {})
  assert.deepEqual(readVisits("not json"), {})
  assert.deepEqual(readVisits("[]"), {})
  assert.deepEqual(readVisits(JSON.stringify({ "acme/widget": { at: "yesterday", states: {} } })), {})
  assert.deepEqual(readVisits(JSON.stringify({ "acme/widget": { at: at(0), states: [] } })), {})
  const stored = JSON.stringify({ "acme/widget": { at: at(0), states: { "11": "ready", "12": 5 } } })
  assert.deepEqual(readVisits(stored), { "acme/widget": { at: at(0), states: { "11": "ready" } } })
  assert.equal(visitOf(stored, "acme/widget")?.at, at(0))
  assert.equal(visitOf(stored, "acme/quiet"), undefined)
})

test("the delta marks what appeared and what moved, and never invents a baseline", () => {
  const visit = { at: at(0), states: { "11": "ready", "12": "", "13": "claimed" } }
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

test("a visit record keeps other channels, replaces its own, and stays bounded", () => {
  const other = JSON.stringify({ "acme/quiet": { at: at(0), states: { "9": "ready" } } })
  const written = recordVisit(other, "acme/widget", [{ id: "11", state: "ready" }], at(1_000))
  assert.deepEqual(readVisits(written)["acme/quiet"], { at: at(0), states: { "9": "ready" } })
  assert.deepEqual(readVisits(written)["acme/widget"], { at: at(1_000), states: { "11": "ready" } })
  const again = recordVisit(written, "acme/widget", [{ id: "11", state: "claimed" }, { id: "12", state: "" }], at(2_000))
  assert.deepEqual(readVisits(again)["acme/widget"], { at: at(2_000), states: { "11": "claimed", "12": "" } })
  const many = Array.from({ length: maxRemembered + 50 }, (_, n) => ({ id: String(n + 1), state: "ready" }))
  const bounded = readVisits(recordVisit("", "acme/widget", many, at(0)))["acme/widget"]!
  assert.equal(Object.keys(bounded.states).length, maxRemembered)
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
