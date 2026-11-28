import { Effect, Schema } from "effect"

/**
 * One bounded page of a channel's searchable text. The query is never sent:
 * only the channel and an opaque older-page cursor travel to the viewer server.
 */
export const SearchDocument = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  title: Schema.String,
  text: Schema.String
})
export type SearchDocument = typeof SearchDocument.Type

export const HistoryPage = Schema.Struct({
  documents: Schema.Array(SearchDocument),
  /** The cursor for the next older page, or null when nothing older remains. */
  before: Schema.NullOr(Schema.String),
  /** Some text in this range was unreadable or shortened; coverage is not complete. */
  partial: Schema.Boolean
})
export type HistoryPage = typeof HistoryPage.Type
export type HistoryProblem = "unavailable"
const decodePage = Schema.decodeUnknownEffect(HistoryPage)

/** The viewer's only search request: channel and cursor, never the query. */
export function historyUrl(channel: string, before: string | null): string {
  const params = new URLSearchParams()
  if (channel) params.set("channel", channel)
  if (before !== null) params.set("before", before)
  return `/api/history${params.size ? `?${params}` : ""}`
}

export const fetchHistory = (channel: string, before: string | null): Effect.Effect<HistoryPage, HistoryProblem> =>
  Effect.gen(function*() {
    const response = yield* Effect.tryPromise({
      try: signal => fetch(historyUrl(channel, before), { cache: "no-store", signal }),
      catch: (): HistoryProblem => "unavailable"
    })
    if (!response.ok) return yield* Effect.fail<HistoryProblem>("unavailable")
    const data = yield* Effect.tryPromise({
      try: () => response.json() as Promise<unknown>,
      catch: (): HistoryProblem => "unavailable"
    })
    return yield* decodePage(data).pipe(Effect.mapError((): HistoryProblem => "unavailable"))
  }).pipe(Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail<HistoryProblem>("unavailable") }))
