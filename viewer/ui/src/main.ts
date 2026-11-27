import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import "@ui-sdk/web/tabs"
import { App } from "./App.ts"
import { BoardFeed, decodeSnapshot } from "./machine.ts"

// A hidden tab reads nothing: the read waits until the page is visible again.
const visible = Effect.callback<void>((resume) => {
  if (!document.hidden) return resume(Effect.void)
  const shown = () => { if (!document.hidden) resume(Effect.void) }
  document.addEventListener("visibilitychange", shown)
  return Effect.sync(() => document.removeEventListener("visibilitychange", shown))
})

const read = Effect.tryPromise(async (signal) => {
  // The page URL names the channel (`/live?channel=…`); the server refuses any it was not configured with.
  const response = await fetch(`/api/live${location.search}`, { cache: "no-store", signal })
  if (!response.ok) throw new Error("Board unavailable")
  return response.json() as Promise<unknown>
}).pipe(Effect.flatMap(decodeSnapshot), Effect.timeout("5 seconds"))

const Main = BrowserHost.mount(App, {}, document.getElementById("app")!).pipe(
  Layer.provide(Layer.succeed(BoardFeed, { read: Effect.andThen(visible, read) }))
)

Layer.launch(Main).pipe(Effect.runFork)
