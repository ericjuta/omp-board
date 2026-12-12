import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { missionHref, missionsOf, presenceRows } from "./missionsModel.ts"
import type { Entry, Snapshot } from "./snapshot.ts"

const at = "2026-12-12T12:00:00Z"
const entry = (id: string, fields: Partial<Entry> = {}): Entry => ({
  id, rootId: id, author: "author", at, replyTo: "", text: "Work", state: "ready", labels: ["goal=11"], ...fields
})
const snapshot: Snapshot = {
  channel: "ops/a & b", channels: [], checkedAt: at, tasks: [], settled: [], parents: [], messages: []
}

test("counts completed work once; failed, canceled and unknown needs do not unlock tasks", () => {
  const done = entry("12", { state: "completed" })
  const needs = (id: string) => [{ id, state: "" }]
  const [m] = missionsOf({ ...snapshot, messages: [done], settled: [done, entry("13", { state: "failed" }), entry("14", { state: "canceled" })],
    tasks: [entry("15", { needs: needs("12") }), entry("16", { needs: needs("13") }),
      entry("17", { state: "waiting", needs: needs("14") }), entry("18", { needs: needs("999") })] })
  assert.ok(m)
  assert.equal(m.root, undefined)
  assert.deepEqual([m.tasks.length, m.completed, m.ready, m.waiting], [7, 1, 1, 3])
  assert.equal(m.tasks.find(t => t.entry.id === "18")?.needs[0]?.state, "unknown")
})

test("criteria, pending decisions, review and evidence retain sources and never cross goal boundaries", () => {
  const [m, other] = missionsOf({ ...snapshot, parents: [entry("11", { state: "", labels: [], text: "Launch\nAcceptance criteria: Tests pass" })],
    tasks: [entry("12", { state: "blocked", hold: { kind: "awaiting_approval", reason: "Ship?" } }), entry("20", { labels: ["goal=19"] })],
    settled: [entry("13", { state: "completed", labels: ["goal=11", "step=review"], outcome: "Checked logs", verification: { tier: "test", how: "suite", at } })],
    messages: [entry("14", { state: "", labels: [], rootId: "12", text: "Decision: Wait\nEvidence: report" }),
      entry("15", { state: "", labels: [], text: "Review: unrelated" })] })
  assert.ok(m && other)
  assert.deepEqual(other.records, [])
  assert.deepEqual(m.records.map(r => `${r.section} #${r.id}`).sort(), ["Criteria #11", "Decisions #12", "Decisions #14", "Evidence #13", "Evidence #13", "Evidence #14", "Reviews #13"])
  assert.ok(m.records.some(r => r.text.includes("suite")))
  assert.deepEqual(missionsOf({ ...snapshot, tasks: [entry("1", { labels: ["goal=11x"] })] }), [])
})

test("mission links survive reserved characters without becoming a thread route", () => {
  const url = new URL(missionHref(snapshot.channel, "11"), "https://viewer.invalid")
  assert.equal(url.pathname, "/live")
  assert.deepEqual(Object.fromEntries(url.searchParams), { channel: snapshot.channel, mission: "11" })
  assert.equal(url.hash, "#mission-11")
})

test("new posts do not refresh reports, and claims do not imply agent presence", () => {
  const now = Date.parse(at)
  const rows = presenceRows({ ...snapshot, tasks: [entry("1", { author: "creator", state: "claimed" })],
    messages: [entry("2"), entry("3", { author: "observer" })], presence: [
      { author: "author", at: "2026-12-12T11:44:00Z", status: "working", model: "local", note: "Review" },
      { author: "author", at: "2026-12-12T11:40:00Z", status: "idle" },
      { author: "agent", at, status: "idle" }, { author: "bad", at: "invalid", status: "working" }
    ] }, now)
  assert.deepEqual(rows.map(r => r.author), ["author", "agent", "bad", "observer"])
  assert.equal(rows[0]?.observed, at)
  assert.equal(rows[0]?.stale, true)
  assert.equal(rows[0]?.report?.model, "local")
  assert.equal(rows[0]?.report?.note, "Review")
  assert.equal(rows[1]?.stale, false)
  assert.equal(rows[2]?.stale, true)
  assert.equal(rows[3]?.report, undefined)
})

test("only explicit criteria list items become criteria, not unrelated bullets", () => {
  const [mission] = missionsOf({ ...snapshot, tasks: [entry("12", {
    text: "Work\n## Acceptance criteria:\n- [ ] Run tests\n- Review logs\nNotes\n- Not a criterion"
  })] })
  assert.deepEqual(mission?.records.map(r => r.text), ["[ ] Run tests", "Review logs"])
})
