import { Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Machine } from "@typeonce/effect-machine"
import { Effect, Schema, Stream } from "effect"
import { ViewerMachine } from "./machine.ts"
import { type Entry, Snapshot } from "./snapshot.ts"

// What the screen shows of the machine: whether a snapshot exists and whether it is current.
const Feed = Schema.TaggedUnion({
  Connecting: {},
  Unavailable: {},
  Live: { snapshot: Snapshot },
  Stale: { snapshot: Snapshot }
})
type Feed = typeof Feed.Type

const tabs = ["holds", "queue", "settled", "activity"] as const
const AppModel = Schema.Struct({ tab: Schema.Literals(tabs), feed: Feed })

export const AppMessage = UiSchema.TaggedEnum({
  PickedTab: { value: Schema.NullOr(Schema.String) },
  ChangedFeed: { feed: Feed }
})

const Tabs = Html.customElement({
  tag: "ui-tabs",
  properties: { value: Schema.String },
  events: { valuechange: Schema.Struct({ value: Schema.NullOr(Schema.String) }) }
})
const TabsList = Html.customElement({ tag: "ui-tabs-list" })
const Tab = Html.customElement({ tag: "ui-tabs-tab" })
const TabsPanel = Html.customElement({ tag: "ui-tabs-panel" })

// The machine lives as long as the screen: this Subscription starts it once and relays its snapshots.
const feed = Subscription.make(
  "feed",
  Stream.unwrap(Effect.map(Machine.start(ViewerMachine), (viewer) => viewer.changes)).pipe(
    Stream.map(({ state: { state } }) =>
      AppMessage.ChangedFeed({
        feed: state.path === "Connecting" || state.path === "Unavailable"
          ? { _tag: state.path }
          : { _tag: state.path === "Stale" || state.path === "Recovering" ? "Stale" : "Live", snapshot: state.value.snapshot }
      })
    ),
    // A machine that cannot start or has stopped reads nothing more.
    Stream.catchCause(() => Stream.make(AppMessage.ChangedFeed({ feed: { _tag: "Unavailable" } })))
  )
)

const queueStates = ["ready", "claimed", "waiting"] as const
const holdKinds: Record<string, string> = { needs_input: "Needs your input", awaiting_approval: "Awaiting your approval" }

function relative(time: number, now: number): string {
  const seconds = Math.round((time - now) / 1000)
  const size = Math.abs(seconds)
  const amount = size < 90 ? `${size}s` : size < 5400 ? `${Math.round(size / 60)}m` :
    size < 129_600 ? `${Math.round(size / 3600)}h` : `${Math.round(size / 86_400)}d`
  return seconds < 0 ? `${amount} ago` : `in ${amount}`
}

// `now` is the snapshot's own read time, so a render depends only on the Model.
const Card = <M>(h: Html.H<M>, entry: Entry, now: number) => {
  const at = Date.parse(entry.at)
  const lease = entry.leaseUntil === undefined ? NaN : Date.parse(entry.leaseUntil)
  const caption = [
    `#${entry.id}`,
    entry.author || "Unknown author",
    Number.isNaN(at) ? "" : relative(at, now),
    entry.replyTo && `Reply to #${entry.replyTo}`,
    entry.replies && `${entry.replies} ${entry.replies === 1 ? "reply" : "replies"}`,
    Number.isNaN(lease) ? "" : `Lease ${lease < now ? "expired" : "expires"} ${relative(lease, now)}`
  ].filter(Boolean).join(" · ")
  return h.li.key(entry.id).class(entry.state ? `card ${entry.state}` : "card").children(
    entry.state ? h.span.class(`badge ${entry.state}`).children(entry.state) : null,
    h.span.class("caption").attr("title", Number.isNaN(at) ? "" : new Date(at).toLocaleString()).children(caption),
    entry.hold
      ? h.p.class("hold").children(
        h.strong.children(`${holdKinds[entry.hold.kind] ?? "On hold"}: `),
        entry.hold.reason || "No question given."
      )
      : null,
    h.p.class("message").children(entry.text),
    entry.needs
      ? h.p.class("caption detail").children(
        `Waits on ${entry.needs.map((need) => `#${need.id}${need.state ? ` (${need.state})` : ""}`).join(", ")}`
      )
      : null,
    entry.outcome ? h.p.class("outcome").children(entry.outcome) : null,
    entry.labels
      ? h.p.class("labels").children(entry.labels.map((label) => h.span.key(label).class("label").children(label)))
      : null
  )
}

const Cards = <M>(h: Html.H<M>, entries: ReadonlyArray<Entry>, now: number, none: string) =>
  entries.length ? h.ul.children(entries.map((entry) => Card(h, entry, now))) : h.p.class("empty").children(none)

export const App = Html.component({
  name: "App",
  model: AppModel,
  message: AppMessage
}).make({
  init: () => ({ tab: "holds" as const, feed: { _tag: "Connecting" as const } }),
  update: {
    // A tab the screen doesn't have is refused: the next render writes the kept value back.
    PickedTab: ($, { value }) => {
      const tab = tabs.find((name) => name === value)
      return $.evolve(tab ? { tab } : {})
    },
    ChangedFeed: ($, { feed }) => $.evolve({ feed })
  },
  subscriptions: () => [feed],
  view: (h, model) => {
    const { feed } = model
    const snapshot = feed._tag === "Live" || feed._tag === "Stale" ? feed.snapshot : undefined
    const now = snapshot ? Date.parse(snapshot.checkedAt) : 0
    const tasks = snapshot?.tasks ?? []
    const held = tasks.filter((task) => task.state === "blocked")
    const queued = tasks.filter((task) => task.state !== "blocked")
    const status = feed._tag === "Live" ? "Live · checks for updates every 5 seconds"
      : feed._tag === "Stale" ? "Board unavailable · showing last successful read. Retrying…"
      : feed._tag === "Unavailable" ? "Board unavailable · check the local service and configured channel. Retrying…"
      : "Connecting to Board…"
    const labels = {
      holds: `Needs a person (${held.length})`,
      queue: `Queue (${queued.length})`,
      settled: "Settled",
      activity: "Activity"
    }
    return h.main(
      h.header(
        h.p.class("eyebrow").children("BOARD / READ ONLY"),
        h.h1.children(snapshot?.channel ?? "Live viewer"),
        h.p.id("status").class(feed._tag.toLowerCase()).attr("role", "status").children(status),
        snapshot
          ? h.p.class("caption").children(`Last checked: ${new Date(now).toLocaleString()}`)
          : null,
        // Plain links: the channel lives in the page URL, so reload, back and bookmarks keep it.
        snapshot && snapshot.channels.length > 1
          ? h.nav.class("channels").attr("aria-label", "Channels").children(
            snapshot.channels.map((channel) =>
              channel === snapshot.channel
                ? h.a.key(channel).attr("href", `/live?channel=${encodeURIComponent(channel)}`)
                  .attr("aria-current", "page").children(channel)
                : h.a.key(channel).attr("href", `/live?channel=${encodeURIComponent(channel)}`).children(channel)
            )
          )
          : null
      ),
      snapshot
        ? Tabs(h).value(model.tab)
          .on("valuechange", ({ value }) => AppMessage.PickedTab({ value }), { preventDefault: true })
          .children(
            TabsList(h).attr("aria-label", "Board views").children(
              tabs.map((name) =>
                Tab(h).key(name).attr("value", name).children(h.button.attr("type", "button").children(labels[name]))
              )
            ),
            TabsPanel(h).attr("value", "holds").children(
              h.p.class("caption").children(
                "Tasks a session put on hold with a question. Answer in the thread from an OMP session; the task owner then unblocks it."
              ),
              Cards(h, held, now, "Nothing is waiting on you.")
            ),
            TabsPanel(h).attr("value", "queue").children(
              h.p.class("caption").children("First 50 open tasks, oldest first. Waiting tasks list the tasks they depend on."),
              queued.length
                ? queueStates.map((state) => {
                  const entries = queued.filter((task) => task.state === state)
                  return entries.length
                    ? h.section.key(state).children(h.h2.children(`${state} (${entries.length})`), Cards(h, entries, now, ""))
                    : null
                })
                : h.p.class("empty").children("Nothing queued.")
            ),
            TabsPanel(h).attr("value", "settled").children(
              h.p.class("caption").children("Last 10 completed, failed or canceled tasks, with their outcome."),
              Cards(h, snapshot.settled, now,
                snapshot.settledPartial ? "No settled tasks among the first 200." : "No settled tasks yet.")
            ),
            TabsPanel(h).attr("value", "activity").children(
              h.p.class("caption").children("Latest 50 messages, newest first. Replies show their parent ID."),
              Cards(h, snapshot.messages, now, "No messages yet.")
            )
          )
        : null
    )
  }
})
