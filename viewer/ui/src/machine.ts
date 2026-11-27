import { Machine } from "@typeonce/effect-machine"
import { Context, Effect, Schema } from "effect"
import { Snapshot } from "./snapshot.ts"

export const Target = Schema.Struct({ channel: Schema.String, thread: Schema.String })
export type Target = typeof Target.Type
export type Problem = "not-found" | "unavailable"

/** `thread` is the lookup ID: Board accepts either a root or a selected reply. */
export class BoardFeed extends Context.Service<BoardFeed, {
  readonly read: (target: Target) => Effect.Effect<Snapshot, Problem>
}>()("viewer/BoardFeed") {}

const fields = {
  target: Target,
  snapshot: Schema.optional(Snapshot),
  failed: Schema.optional(Schema.Boolean),
  problem: Schema.optional(Schema.Literals(["not-found", "unavailable"]))
}
export const FeedState = Schema.Struct(fields)
export type FeedState = typeof FeedState.Type
export const FeedEvents = Machine.events({ Navigate: { target: Target } })

export function sameTarget(a: Target, b: Target): boolean {
  return a.channel === b.channel && a.thread === b.thread
}

const different = ({ state, event }: { state: FeedState; event: { target: Target } }) => !sameTarget(state.target, event.target)
const moved = ({ state, event: { target } }: { state: FeedState; event: { target: Target } }): FeedState => {
  if (!state.snapshot || state.target.channel !== target.channel) return { target }
  const { thread: _oldThread, ...snapshot } = state.snapshot
  return { target, snapshot, failed: state.failed }
}

export const ViewerMachine = Machine.make({
  id: "Viewer",
  root: Machine.state({ fields: { initial: Target }, states: { Reading: { fields }, Waiting: { fields } } }),
  input: Target,
  events: FeedEvents,
  effects: { read: (target: Target) => Effect.flatMap(BoardFeed, (feed) => feed.read(target)) },
  timers: { poll: "5 seconds" }
}).handle({
  root: ({ input }) => ({ initial: input }),
  initial: { target: "Reading", data: ({ root }) => ({ target: root.initial }) },
  states: {
    Reading: {
      on: { Navigate: { target: "Reading", reenter: true, guard: different, data: moved } },
      invoke: {
        src: "read",
        input: ({ state }) => state.target,
        onDone: { target: "Waiting", data: ({ state, output }: { state: FeedState; output: typeof Snapshot.Type }): FeedState => ({ target: state.target, snapshot: output }) },
        onFailure: { target: "Waiting", data: ({ state: { target, snapshot }, error }: { state: FeedState; error: unknown }): FeedState => ({ target, snapshot, failed: true, problem: error === "not-found" ? "not-found" : "unavailable" }) }
      }
    },
    Waiting: {
      on: { Navigate: { target: "Reading", guard: different, data: moved } },
      invoke: { src: "poll", onDone: { target: "Reading", data: ({ state: { target, snapshot, failed, problem } }: { state: FeedState }) => ({ target, snapshot, failed, problem }) } }
    }
  }
})

export const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot)

export const ageSeconds = (now: number, at: string) => Math.max(0, Math.floor((now - Date.parse(at)) / 1000))
export function freshness(feed: FeedState, now: number): "Connecting…" | "No data yet" | "Stale" | "Live" {
  if (!feed.snapshot) return feed.problem ? "No data yet" : "Connecting…"
  return feed.failed || feed.problem || now - Date.parse(feed.snapshot.checkedAt) > 15_000 ? "Stale" : "Live"
}
