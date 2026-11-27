import { Machine } from "@typeonce/effect-machine"
import { Context, Effect, Schema } from "effect"
import { Snapshot } from "./snapshot.ts"

/** The one read the viewer performs. The browser entry point supplies `fetch`; tests supply a script. */
export class BoardFeed extends Context.Service<BoardFeed, {
  readonly read: Effect.Effect<Snapshot, unknown>
}>()("viewer/BoardFeed") {}

const held = { fields: { snapshot: Snapshot } }

export const ViewerStates = Machine.state({
  states: {
    // Nothing has been read yet.
    Connecting: {},
    Unavailable: {},
    // A read succeeded and the next one is due or in flight.
    Live: held,
    Refreshing: held,
    // The last read failed; the snapshot shown is the last successful one.
    Stale: held,
    Recovering: held
  }
})

const read = {
  src: "read",
  onDone: { target: "Live", data: ({ output }: { readonly output: Snapshot }) => ({ snapshot: output }) }
} as const
const keep = ({ state }: { readonly state: { readonly snapshot: Snapshot } }) => ({ snapshot: state.snapshot })

export const ViewerMachine = Machine.make({
  id: "Viewer",
  root: ViewerStates,
  events: Machine.events({}),
  effects: { read: Effect.flatMap(BoardFeed, (feed) => feed.read) },
  timers: { poll: "5 seconds" }
}).handle({
  initial: { target: "Connecting" },
  states: {
    Connecting: { invoke: { ...read, onFailure: { target: "Unavailable" } } },
    Unavailable: { invoke: { src: "poll", onDone: { target: "Connecting" } } },
    Live: { invoke: { src: "poll", onDone: { target: "Refreshing", data: keep } } },
    Refreshing: { invoke: { ...read, onFailure: { target: "Stale", data: keep } } },
    Stale: { invoke: { src: "poll", onDone: { target: "Recovering", data: keep } } },
    Recovering: { invoke: { ...read, onFailure: { target: "Stale", data: keep } } }
  }
})

export const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot)
