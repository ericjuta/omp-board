import { BrowserHost } from "@effect/ui/html"
import "./global.css"
import { Effect, Layer } from "effect"
import "@ui-sdk/web/tabs"
import { App, LoadProjects } from "./App.ts"
import { BoardFeed, decodeSnapshot } from "./machine.ts"
import type { Problem, Target } from "./machine.ts"
import { installNavigation } from "./navigation.ts"

// Do not poll hidden tabs. A read waiting for visibility is cancellable, too.
const visible = Effect.callback<void>((resume) => {
  if (!document.hidden) return resume(Effect.void)
  const shown = () => { if (!document.hidden) resume(Effect.void) }
  document.addEventListener("visibilitychange", shown)
  return Effect.sync(() => document.removeEventListener("visibilitychange", shown))
})

const read = ({ channel, thread }: Target) => Effect.gen(function*() {
  const query = new URLSearchParams()
  if (channel) query.set("channel", channel)
  if (thread) query.set("thread", thread)
  const response = yield* Effect.tryPromise({
    try: signal => fetch(`/api/live${query.size ? `?${query}` : ""}`, { cache: "no-store", signal }),
    catch: (): Problem => "unavailable"
  })
  if (!response.ok) return yield* Effect.fail<Problem>(response.status === 404 && thread ? "not-found" : "unavailable")
  const data = yield* Effect.tryPromise({ try: () => response.json() as Promise<unknown>, catch: (): Problem => "unavailable" })
  return yield* decodeSnapshot(data).pipe(Effect.mapError((): Problem => "unavailable"))
}).pipe(Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.fail<Problem>("unavailable") }))

installNavigation()
const Main = BrowserHost.mount(App, {}, document.getElementById("app")!).pipe(
  Layer.provide(LoadProjects.layer),
  Layer.provide(Layer.succeed(BoardFeed, { read: target => Effect.andThen(visible, read(target)) }))
)
Layer.launch(Main).pipe(Effect.runFork)
