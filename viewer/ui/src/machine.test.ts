import { Machine } from "@typeonce/effect-machine"
import { Effect, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import assert from "node:assert/strict"
import { test } from "node:test"
import { BoardFeed, ViewerMachine } from "./machine.ts"
import type { Snapshot } from "./snapshot.ts"

const snapshot = (channel: string): Snapshot => ({ channel, channels: [channel], checkedAt: "2030-01-01T00:00:00.000Z", messages: [], tasks: [], settled: [] })

// Each read takes the next scripted outcome; the visited states and the channel each one holds are recorded.
function visit(script: ReadonlyArray<Snapshot | "fail">, polls: number) {
  let reads = 0
  const feed = Layer.succeed(BoardFeed, {
    read: Effect.suspend(() => {
      const next = script[reads++]
      return next === undefined || next === "fail" ? Effect.fail("offline") : Effect.succeed(next)
    })
  })
  const visited: Array<string> = []
  return Effect.gen(function*() {
    const viewer = yield* Machine.start(ViewerMachine)
    yield* Effect.forkScoped(Stream.runForEach(viewer.changes, ({ state: { state } }) =>
      Effect.sync(() => {
        const entry = state.value && "snapshot" in state.value ? `${state.path}:${state.value.snapshot.channel}` : state.path
        if (visited.at(-1) !== entry) visited.push(entry)
      })))
    for (let poll = 0; poll < polls; poll++) {
      yield* Effect.yieldNow
      yield* TestClock.adjust("5 seconds")
    }
    yield* Effect.yieldNow
    return { visited, reads }
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(feed, TestClock.layer())), Effect.runPromise)
}

test("a failed refresh keeps the last successful snapshot, marks it stale, and recovers on a later poll", async () => {
  const { visited } = await visit([snapshot("first"), "fail", "fail", snapshot("second")], 3)
  assert.deepEqual(visited.slice(visited.indexOf("Live:first")), [
    "Live:first", "Refreshing:first", "Stale:first", "Recovering:first", "Stale:first", "Recovering:first", "Live:second"
  ])
})

test("with nothing read yet a failure shows unavailable, never an empty board, and retries", async () => {
  const { visited } = await visit(["fail", snapshot("first")], 1)
  assert.deepEqual(visited.slice(visited.indexOf("Unavailable")), ["Unavailable", "Connecting", "Live:first"])
})

test("one read per poll: a state never reads twice and nothing is read between polls", async () => {
  const { reads } = await visit([snapshot("a"), snapshot("b"), snapshot("c"), snapshot("d")], 2)
  assert.equal(reads, 3)
})
