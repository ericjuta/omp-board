import assert from "node:assert/strict"
import { test } from "node:test"
import { Machine } from "@typeonce/effect-machine"
import { Clock, Deferred, Effect, Layer, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BoardFeed, FeedEvents, freshness, ViewerMachine } from "./machine.ts"
import type { FeedState, Problem } from "./machine.ts"
import type { Snapshot } from "./snapshot.ts"

const target = (thread = "") => ({ channel: "acme/widget", thread })
const snapshot = (id = "") => Clock.currentTimeMillis.pipe(Effect.map(now => ({
  channel: target().channel, channels: [target().channel], checkedAt: new Date(now).toISOString(),
  parents: [], messages: [], tasks: [], settled: [], ...(id ? { thread: {
    root: { id, rootId: id, replyTo: "", author: "Reader", at: new Date(now).toISOString(), text: `Thread ${id}`, state: "" },
    replies: [], goalTasks: []
  } } : {})
} satisfies Snapshot)))

function run<A, E>(read: typeof BoardFeed.Service.read, check: (initial: string) => Effect.Effect<A, E, BoardFeed | TestClock.TestClock | Scope.Scope>, initial = "") {
  return check(initial).pipe(Effect.scoped, Effect.provide(Layer.merge(Layer.succeed(BoardFeed, { read }), TestClock.layer())), Effect.runPromise)
}
const start = (initial: string) => Effect.gen(function*() {
  const viewer = yield* Machine.start(ViewerMachine, target(initial))
  const current = Effect.map(viewer.snapshot, data => data.state.state.value as FeedState)
  const when = (predicate: (feed: FeedState) => unknown) => viewer.changes.pipe(
    Stream.map(data => data.state.state.value), Stream.filter(feed => Boolean(predicate(feed))), Stream.runHead
  )
  return { viewer, current, when }
})
const status = (current: Effect.Effect<FeedState>) => Effect.gen(function*() {
  return freshness(yield* current, yield* Clock.currentTimeMillis)
})

test("switching threads while a read is pending cancels or ignores the obsolete read", () => {
  return Effect.gen(function*() {
    const began = yield* Deferred.make<void>()
    const old = yield* Deferred.make<void>()
    yield* Effect.promise(() => run(({ thread }) => thread === "4"
      ? Effect.andThen(Deferred.succeed(began, undefined), Deferred.await(old)).pipe(Effect.andThen(snapshot(thread)))
      : snapshot(thread), initial => Effect.gen(function*() {
          const { viewer, current, when } = yield* start(initial)
          yield* Deferred.await(began)
          yield* viewer.send(FeedEvents.Navigate({ target: target("35") }))
          yield* when(feed => feed.snapshot?.thread?.root.id === "35")
          yield* Deferred.succeed(old, undefined)
          yield* Effect.yieldNow
          assert.equal((yield* current).snapshot?.thread?.root.id, "35")
        }), "4"))
  }).pipe(Effect.runPromise)
})

test("freshness ticks past 15 seconds during a hung refresh without starting another read", () => {
  let reads = 0
  return run(() => ++reads === 1 ? snapshot() : Effect.never, initial => Effect.gen(function*() {
    const { current, when } = yield* start(initial)
    yield* when(feed => feed.snapshot)
    yield* TestClock.adjust("4 seconds")
    assert.equal(reads, 1)
    yield* TestClock.adjust("11 seconds")
    assert.equal(yield* status(current), "Live")
    yield* TestClock.adjust("1 second")
    assert.equal(yield* status(current), "Stale")
    assert.equal(reads, 2)
  }))
})

test("a failed thread refresh keeps the last good discussion stale and recovers on a fresh read", () => {
  let reads = 0
  return run(({ thread }) => ++reads === 2 ? Effect.fail<Problem>("unavailable") : snapshot(thread), initial => Effect.gen(function*() {
    const { current, when } = yield* start(initial)
    yield* when(feed => feed.snapshot)
    const previous = (yield* current).snapshot
    yield* TestClock.adjust("5 seconds")
    yield* when(feed => feed.problem)
    const failed = yield* current
    assert.deepEqual(failed.snapshot, previous)
    assert.equal(yield* status(current), "Stale")
    yield* TestClock.adjust("5 seconds")
    yield* when(feed => !feed.problem)
    assert.equal(yield* status(current), "Live")
    assert.notEqual((yield* current).snapshot?.checkedAt, previous?.checkedAt)
  }), "4")
})

test("first failure stays No data yet through retries, distinguishes 404, and then recovers", () => {
  let reads = 0
  return Effect.gen(function*() {
    const recover = yield* Deferred.make<void>()
    yield* Effect.promise(() => run(({ thread }) => ++reads === 1 ? Effect.fail<Problem>("not-found") :
      Deferred.await(recover).pipe(Effect.andThen(snapshot(thread))), initial => Effect.gen(function*() {
        const { current, when } = yield* start(initial)
        yield* when(feed => feed.problem)
        assert.equal((yield* current).problem, "not-found")
        assert.equal(yield* status(current), "No data yet")
        yield* TestClock.adjust("5 seconds")
        assert.equal(reads, 2)
        assert.equal(yield* status(current), "No data yet")
        yield* Deferred.succeed(recover, undefined)
        yield* when(feed => feed.snapshot)
        assert.equal(yield* status(current), "Live")
      }), "9"))
  }).pipe(Effect.runPromise)
})
