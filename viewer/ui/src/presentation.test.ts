import assert from "node:assert/strict"
import { test } from "node:test"
import { cardId, disclosureKey, duration, leaseSeconds, leaseWindowElapsed, leaseWindowSeconds, nextLease, waitingDetail } from "./presentation.ts"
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
