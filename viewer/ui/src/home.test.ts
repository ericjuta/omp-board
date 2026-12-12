import assert from "node:assert/strict"
import { test } from "@effect/vitest"
import { Effect } from "effect"
import { homeGroups, loadResume, otherProjects, projectHref, projectsMatching, readProjects, remember, saveResume } from "./home.ts"
import { BoardFeed } from "./machine.ts"
import { routeFrom } from "./navigation.ts"
import type { Entry, Snapshot } from "./snapshot.ts"

const entry = (id: string, state: string): Entry => ({ id, state, rootId: id, replyTo: "", author: "", at: "", text: "" })
const snapshot = (channel: string): Snapshot => ({ channel, channels: ["a", "b"], tasks: [], settled: [], parents: [], messages: [], checkedAt: "" })
const parse = (path: string) => routeFrom(new URL(path, "http://viewer.invalid"))

test("Home reuses the default read, caps fan-out, and isolates failed or mismatched responses", async () => {
  const names = otherProjects({ ...snapshot("a"), channels: ["a", "b", "b", ...Array.from({ length: 30 }, (_, i) => `p/${i}`)] })
  assert.equal(names.length, 19)
  assert.equal(new Set(names).size, 19)
  assert.ok(!names.includes("a"))
  let active = 0, peak = 0
  const reads: string[] = []
  const projects = await Effect.runPromise(readProjects(names).pipe(Effect.provideService(BoardFeed, {
    read: ({ channel, thread }) => Effect.gen(function*() {
      assert.equal(thread, "")
      reads.push(channel)
      peak = Math.max(peak, ++active)
      yield* Effect.sleep("1 millis")
      active--
      if (channel === "p/0") return yield* Effect.fail("unavailable" as const)
      if (channel === "p/1") return snapshot("b")
      return { ...snapshot(channel), channels: names }
    })
  })))
  assert.equal(peak, 3)
  assert.deepEqual(reads.sort(), [...names].sort())
  assert.deepEqual(projects.map(s => s.channel), names.filter(name => !["p/0", "p/1"].includes(name)))
})

test("Inbox leads and keeps human questions separate from dependency and edit holds", () => {
  const groups = homeGroups([{ ...snapshot("a"), tasks: [entry("1", "blocked"), entry("2", "ready"), entry("3", "claimed"),
    entry("4", "waiting"), { ...entry("5", "blocked"), hold: { kind: "edited", reason: "changed" } }], settled: [entry("6", "completed")] },
    { ...snapshot("b"), tasks: [{ ...entry("1", "blocked"), hold: { kind: "awaiting_approval", reason: "Approve?" } }] }])
  assert.deepEqual(Object.keys(groups), ["inbox", "running", "ready", "held", "settled"])
  assert.deepEqual(groups.inbox.map(row => row.channel), ["a", "b"])
  assert.deepEqual(Object.values(groups).map(rows => rows.map(row => row.entry.id)), [["1", "1"], ["3"], ["2"], ["4", "5"], ["6"]])
})

test("Project matching is local and preserves explicit project and view links", () => {
  assert.deepEqual(projectsMatching(["a/tool", "b/app"], " ToOl "), ["a/tool"])
  assert.equal(projectHref("a/tool", "queue"), "/live?channel=a%2Ftool&view=queue")
  assert.equal(projectHref("a/tool", "overview", "12", "15"), "/live?channel=a%2Ftool&thread=12#reply-15")
})

test("Resume stores only confirmed IDs; Home and unconfirmed projects cannot overwrite it", () => {
  const empty = loadResume()
  assert.equal(empty.thread, "")
  assert.doesNotThrow(() => saveResume(empty))
  const first = remember(empty, parse("/live?channel=a&thread=2#reply-4"), {
    ...snapshot("a"), thread: { root: entry("2", ""), replies: [entry("4", "")], goalTasks: [] }
  })
  const next = remember(first, parse("/live?channel=b"), snapshot("b"))
  assert.deepEqual(next, { project: "b", channel: "a", thread: "2", reply: "4" })
  assert.equal(remember(next, parse("/live"), snapshot("a")), next)
  assert.equal(remember(next, parse("/live?channel=c"), snapshot("c")), next)
})
