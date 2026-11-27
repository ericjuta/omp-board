import { Command, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Machine } from "@typeonce/effect-machine"
import { Effect, Schema, Stream } from "effect"
import { ageSeconds, FeedEvents, FeedState, freshness, sameTarget, ViewerMachine } from "./machine.ts"
import { baseOf, canonicalThread, currentRoute, digits, href, Route, routeEvent, targetForRoute, targetOf, viewNames, views } from "./navigation.ts"
import type { Entry, Snapshot } from "./snapshot.ts"
import { cardId, compareLease, disclosureKey, leaseCountdown, leaseSeconds, nextLease, settledDetail, waitingDetail } from "./presentation.ts"
import type { CardScope } from "./presentation.ts"
import { captureReadingAnchor, ReadingAnchor, RestoreReadingAnchor, RevealDisclosure } from "./viewport.ts"

const filters = ["All", "Messages", "Tasks"] as const
const Filter = Schema.Literals(filters)
const modelSchema = Schema.Struct({ route: Route, feed: FeedState, now: Schema.Number, expanded: Schema.Array(Schema.String), channels: Schema.Array(Schema.String), filter: Filter })

const Msg = UiSchema.TaggedEnum({
  Navigated: { route: Route }, Received: { feed: FeedState, anchor: Schema.optional(ReadingAnchor) }, Tick: { now: Schema.Number }, Toggle: { key: Schema.String, button: Schema.String }, Filtered: { value: Filter }
})
type Message = typeof Msg.Type

const Tabs = Html.customElement({
  tag: "ui-tabs", properties: { value: Schema.String },
  events: { valuechange: Schema.Struct({ value: Schema.NullOr(Schema.String) }) }
})
const TabsList = Html.customElement({ tag: "ui-tabs-list" })
const Tab = Html.customElement({ tag: "ui-tabs-tab" })
const TabsPanel = Html.customElement({ tag: "ui-tabs-panel" })

const feed = Subscription.make("feed", Stream.unwrap(Effect.gen(function*() {
  const viewer = yield* Machine.start(ViewerMachine, targetOf(currentRoute()))
  const routes = Stream.merge(Stream.fromEventListener(window, routeEvent), Stream.fromEventListener(window, "popstate")).pipe(
    Stream.map(currentRoute),
    Stream.tap(route => Effect.flatMap(viewer.snapshot, ({ state }) =>
      viewer.send(FeedEvents.Navigate({ target: targetForRoute(route, state.state.value) })))),
    Stream.map(route => Msg.Navigated({ route }))
  )
  const snapshots = viewer.changes.pipe(
    Stream.map(({ state: { state } }) => {
      const feed = state.value
      const current = sameTarget(feed.target, targetForRoute(currentRoute(), feed))
      if (current && feed.snapshot?.thread) canonicalThread(feed.snapshot.thread.root.id)
      // Capture before dispatch; the restore Command runs after the resulting DOM commit.
      const anchor = current && state.path === "Waiting" && feed.snapshot && !feed.problem ? captureReadingAnchor() : undefined
      return Msg.Received({ feed, anchor })
    })
  )
  return Stream.merge(routes, snapshots)
})).pipe(Stream.catchCause(() => Stream.make(Msg.Received({ feed: { target: targetOf(currentRoute()), problem: "unavailable" } })))))
const clock = Subscription.make("clock", Stream.tick("1 second").pipe(Stream.map(() => Msg.Tick({ now: Date.now() }))))

const stateName: Record<string, string> = {
  blocked: "Needs you", claimed: "Leased", ready: "Ready", waiting: "Waiting", completed: "Completed", failed: "Failed", canceled: "Canceled"
}
const holdName: Record<string, string> = { needs_input: "Needs your input", awaiting_approval: "Awaiting your approval" }
const openStates = ["blocked", "claimed", "ready", "waiting"]
const closedStates = ["failed", "completed", "canceled"]
const stateLabel = (state: string) => stateName[state] ?? (state || "Unknown")
const isSettled = (entry: Entry) => closedStates.includes(entry.state)
const orderSettled = (entries: ReadonlyArray<Entry>) => [...entries].sort((a, b) => Number(b.state === "failed") - Number(a.state === "failed"))

const absoluteTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
const dateLabel = (at: string) => Number.isFinite(Date.parse(at)) ? day.format(new Date(at)) : ""
function ago(now: number, at: string) {
  const seconds = ageSeconds(now, at)
  return !Number.isFinite(seconds) ? "Unknown time" : seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` :
    seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`
}
const time = (h: Html.H<Message>, at: string) => h.time.class("mono").attr("datetime", at)
  .children(Number.isFinite(Date.parse(at)) ? absoluteTime.format(new Date(at)) : "—")

interface Context {
  route: Route
  entries: ReadonlyMap<string, Entry>
  now: number
  channel: string
  expanded: ReadonlySet<string>
  refScope?: string
}
const openHref = (ctx: Context, id: string) => {
  const entry = ctx.entries.get(id)
  const root = entry?.rootId && digits.test(entry.rootId) ? entry.rootId : id
  return href({ ...ctx.route, thread: root, reply: root === id ? "" : id })
}
const openLink = (h: Html.H<Message>, ctx: Context, id: string, label: string) => h.a.attr("data-route", "").attr("href", openHref(ctx, id)).children(label)
const primary = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) =>
  openLink(h, ctx, entry.id, `#${entry.id}`).id(`${scope}-link-${entry.id}`).class("mono primary").attr("aria-label", `Open thread for #${entry.id}`)

// Split only known references. Text from Board is always a child string, never markup, a URL, or a style.
function linked(h: Html.H<Message>, ctx: Context, text: string) {
  const parts: Array<string | ReturnType<typeof openLink>> = []
  let from = 0
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_])#(\d{1,128})(?![\p{L}\p{N}_])/gu)) {
    const id = match[1]!
    if (!ctx.entries.has(id)) continue
    parts.push(text.slice(from, match.index), openLink(h, ctx, id, match[0]).class("mono").id(`ref-${ctx.refScope}-${match.index}`))
    from = match.index + match[0].length
  }
  parts.push(text.slice(from))
  return parts
}
const forRefs = (ctx: Context, refScope: string): Context => ({ ...ctx, refScope })

const lease = (h: Html.H<Message>, entry: Entry, now: number) => {
  const left = leaseSeconds(entry.leaseUntil, now)
  if (left === undefined) return null
  return h.div.class("lease").children(
    h.p.class("mono lease-countdown").children(leaseCountdown(left)),
    h.progress.attr("max", "900").attr("value", String(Math.min(900, left))).attr("aria-label", "Lease time left in a 15-minute window"),
    h.span.class("caption").children("15-minute window")
  )
}
const needs = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) => entry.needs?.length
  ? h.ul.class("needs").attr("aria-label", "Dependencies").children(entry.needs.map(need =>
      h.li.key(need.id).children(openLink(h, ctx, need.id, `Needs #${need.id} · ${stateLabel(need.state).toLowerCase()}`)
        .id(`${scope}-need-${entry.id}-${need.id}`).class("chip")))) : null
const question = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) => entry.hold
  ? h.div.children(
      h.p.class("hold-kind").children(holdName[entry.hold.kind] ?? "On hold"),
      h.p.class("board-text question").children(linked(h, forRefs(ctx, `${scope}-hold-${entry.id}`), entry.hold.reason || "No question given."))) : null
const outcome = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) => entry.outcome
  ? h.p.class("board-text outcome").children(linked(h, forRefs(ctx, `${scope}-outcome-${entry.id}`), entry.outcome)) : null
const creator = (h: Html.H<Message>, entry: Entry) => h.p.class("caption").children(`Created by ${entry.author || "Unknown profile"}`)
const labels = (h: Html.H<Message>, entry: Entry) => entry.labels?.length
  ? h.ul.class("labels").attr("aria-label", "Labels").children(entry.labels.map(label => h.li.key(label).class("label mono").children(label))) : null

function preview(h: Html.H<Message>, ctx: Context, entry: Entry, scope: CardScope, kind = "") {
  const id = `${scope}-text-${entry.id}`
  const button = `${scope}-toggle-${entry.id}`
  const key = disclosureKey(ctx.channel, scope, entry.id)
  const expanded = ctx.expanded.has(key)
  const long = entry.text.length > 100 || entry.text.split("\n").length > 4
  const label = expanded ? "Show less" : "Show full message"
  const toggle = (domId: string, position: "start" | "end") => h.button.id(domId).class("disclosure").attr("type", "button")
    .attr("aria-expanded", String(expanded)).attr("aria-controls", id)
    .attr("aria-label", expanded ? `Show less of message #${entry.id} (${position} of message)` : `Show full message #${entry.id}`)
    .on("click", () => Msg.Toggle({ key, button })).children(label)
  return h.div.class("preview").children(
    // Both controls return to the leading toggle after collapse.
    long ? toggle(button, "start") : null,
    h.p.id(id).class(`board-text ${kind}${long && !expanded ? " clamp" : ""}`).children(linked(h, forRefs(ctx, id), entry.text)),
    long && expanded ? toggle(`${scope}-toggle-end-${entry.id}`, "end") : null
  )
}

function cards(h: Html.H<Message>, ctx: Context, entries: ReadonlyArray<Entry>, scope: CardScope, empty: string, compact = false) {
  return entries.length ? h.ul.class("cards").children(entries.map(entry =>
    h.li.key(entry.id).id(cardId(scope, entry.id)).attr("data-reading-card", "").class(`card${entry.hold ? " gate" : ""}`).children(
      question(h, ctx, entry, scope),
      preview(h, ctx, entry, scope, "task-title"),
      outcome(h, ctx, entry, scope),
      h.div.class("meta").children(primary(h, ctx, entry, scope), isSettled(entry) ? h.span.children(stateLabel(entry.state)) : null,
        !compact && entry.replies ? h.span.children(`${entry.replies} ${entry.replies === 1 ? "reply" : "replies"}`) : null),
      needs(h, ctx, entry, scope), lease(h, entry, ctx.now), creator(h, entry), compact ? null : labels(h, entry)
    ))) : h.p.class("empty").children(empty)
}
const cappedOpen = (h: Html.H<Message>, snapshot: Snapshot) => snapshot.openCapped
  ? h.p.class("caption").children("50+ open tasks. Counts by state cover the first 50 only.") : null
const cappedScan = (h: Html.H<Message>, snapshot: Snapshot) => snapshot.settledPartial
  ? h.p.class("caption").children("Task scan incomplete: only the first 200 tasks were scanned for outcomes.") : null

function overview(h: Html.H<Message>, ctx: Context, snapshot: Snapshot) {
  const groups = Object.fromEntries(openStates.map(state => [state, snapshot.tasks.filter(task => task.state === state)]))
  const settled = orderSettled(snapshot.settled)
  const failed = settled.filter(task => task.state === "failed").length
  const sample = settledDetail(snapshot.settledCapped)
  const next = nextLease(groups.claimed!, ctx.now)
  const waiting = waitingDetail(groups.waiting!)
  const cell = (name: string, area: string, count: number) => h.div.class(`count count-${area}`).children(
    h.dt.children(name), h.dd.class("count-number mono").children(String(count)))
  const lane = (title: string, entries: ReadonlyArray<Entry>, area: string, empty: string) => h.section.class(area).children(
    h.h3.children(title), area === "recent" ? cappedScan(h, snapshot) : null, cards(h, ctx, entries, "overview", empty, true))
  return h.section.class("overview").children(
    h.h2.children("Overview"),
    h.dl.class("counts").children(
      cell("Needs you", "holds", groups.blocked!.length),
      cell("Leased", "leased", groups.claimed!.length).children(next ? h.dd.class("count-detail").children(
        openLink(h, ctx, next.id, `${next.text} · #${next.id}`).id(`overview-strip-lease-${next.id}`).class("numeric")) : null),
      cell("Ready", "ready", groups.ready!.length),
      cell("Waiting", "waiting", groups.waiting!.length).children(waiting ? h.dd.class("count-detail").children(
        openLink(h, ctx, waiting.id, `#${waiting.id}`).id(`overview-strip-waiting-${waiting.id}`).class("mono"), " needs ",
        waiting.needs.map(id => h.span.key(id).children(openLink(h, ctx, id, `#${id}`).id(`overview-strip-need-${id}`).class("mono"), " ")),
        waiting.more ? `+${waiting.more} more` : null) : null),
      h.div.class("count count-settled").children(h.dt.children("Settled (recent)"),
        h.dd.children(h.span.class("count-number mono").children(String(settled.length)),
          sample ? h.span.class("count-detail").children(sample) : null,
          failed ? h.span.class("count-detail").children(` · ${failed} failed`) : null))
    ),
    cappedOpen(h, snapshot),
    !snapshot.tasks.length && !settled.length && !snapshot.messages.length && !snapshot.settledPartial
      ? h.p.class("empty").children("No tasks or activity in this channel yet.")
      : h.div.class("lanes").children(
        lane("Needs you", groups.blocked!, "holds", "Nothing is waiting on you."),
        lane("Leased", groups.claimed!.sort(compareLease), "leased", "No leased tasks."),
        lane("Waiting", groups.waiting!, "waiting", "No tasks waiting on dependencies."),
        lane("Ready", groups.ready!, "ready", "Nothing ready."),
        lane("Recent outcomes", settled, "recent", "No recent outcomes.")
      )
  )
}

function grouped(h: Html.H<Message>, ctx: Context, entries: ReadonlyArray<Entry>, scope: CardScope, states: ReadonlyArray<string>) {
  return [...new Set([...states, ...entries.map(entry => entry.state)])].map(state => {
    let group = entries.filter(entry => entry.state === state)
    if (!group.length) return null
    if (state === "claimed") group = group.sort(compareLease)
    return h.section.key(state).class("group").children(h.h3.children(`${stateLabel(state)} (${group.length})`), cards(h, ctx, group, scope, ""))
  })
}
const queue = (h: Html.H<Message>, ctx: Context, snapshot: Snapshot) => h.section.children(
  h.h2.children("Queue"), cappedOpen(h, snapshot),
  snapshot.tasks.length ? grouped(h, ctx, snapshot.tasks, "queue", openStates) : h.p.class("empty").children("No open tasks.")
)
const settledList = (h: Html.H<Message>, ctx: Context, snapshot: Snapshot) => h.section.children(
  h.h2.children("Settled"), h.p.class("caption").children(snapshot.settledCapped ? "Showing 10 recent outcomes · more tasks settled" : "Recent outcomes · at most 10 tasks"), cappedScan(h, snapshot),
  cards(h, ctx, orderSettled(snapshot.settled), "settled", "No recent outcomes.")
)

function activity(h: Html.H<Message>, ctx: Context, snapshot: Snapshot, filter: typeof Filter.Type) {
  const messages = snapshot.messages.filter(entry => filter === "All" || (filter === "Messages" ? !entry.state : Boolean(entry.state)))
  return h.section.children(
    h.h2.children("Activity"), h.p.class("caption").children("Latest 50 Board messages and task records · newest first"),
    h.fieldset.class("filter").children(h.legend.children("Filter activity"), filters.map(value =>
      h.label.key(value).children(h.input.attr("type", "radio").attr("name", "activity-filter").prop("checked", filter === value)
        .on("change", () => Msg.Filtered({ value })), value))),
    filter === "Tasks" ? h.p.class("caption").children("Task records show their current state. Board activity does not include lease or settlement events.") : null,
    messages.length ? h.ul.class("activity").children(messages.map(entry => {
      const parent = entry.replyTo && ctx.entries.get(entry.replyTo) || ctx.entries.get(entry.rootId)
      const parentId = entry.replyTo && (!parent || parent.id === entry.replyTo) ? entry.replyTo : entry.rootId
      const text = parent?.text.trim().replace(/\s+/g, " ") || "Preview unavailable"
      const summary = text.length > 160 ? `${text.slice(0, 159)}…` : text
      return h.li.key(entry.id).id(cardId("activity", entry.id)).attr("data-reading-card", "").class("activity-row").children(
        h.div.class("activity-time").children(time(h, entry.at), h.span.class("caption").children(dateLabel(entry.at))),
        h.div.class("activity-body").children(
          h.div.class("meta").children(primary(h, ctx, entry, "activity"),
            h.span.children(entry.state ? `Created by ${entry.author || "Unknown profile"}` : entry.author || "Unknown profile"),
            entry.state ? h.span.children(stateLabel(entry.state)) : null),
          entry.replyTo ? openLink(h, ctx, parentId, `in #${parentId}: ${summary}`).id(`activity-parent-${entry.id}`).class("parent-preview") : null,
          question(h, ctx, entry, "activity"), preview(h, ctx, entry, "activity"), outcome(h, ctx, entry, "activity"),
          needs(h, ctx, entry, "activity"), lease(h, entry, ctx.now)
        ))
    })) : h.p.class("empty").children("No matching activity.")
  )
}

function discussion(h: Html.H<Message>, ctx: Context, feed: FeedState) {
  const found = feed.snapshot?.thread
  const thread = ctx.route.reply && found?.root.id !== ctx.route.thread ? undefined : found
  const ownId = `thread-${ctx.route.thread}`
  const back = h.a.attr("data-route", "").attr("data-back", "").attr("href", href(baseOf(ctx.route))).children(`Back to ${viewNames[ctx.route.view]}`)
  if (!thread) return h.section.children(back, h.h2.id(ownId).attr("tabindex", "-1").children("Thread"),
    h.p.class("empty").children(feed.problem === "not-found" ? "Thread not found in this channel." : feed.problem ? "Thread unavailable · retrying." : "Loading thread…"))
  const messages = [thread.root, ...thread.replies]
  const latestId = thread.replies.at(-1)?.id
  const goal = thread.goalTasks
  const open = goal.filter(entry => !isSettled(entry)).length
  const markedId = ctx.route.reply || (ctx.route.thread !== thread.root.id ? ctx.route.thread : "")
  return h.section.class("thread").attr("data-thread-route", href(ctx.route)).children(
    h.nav.class("thread-nav").attr("aria-label", "Thread navigation").children(back,
      h.a.attr("data-jump", "").attr("href", latestId ? `#reply-${latestId}` : `#message-${thread.root.id}`).children("Jump to latest")),
    h.h2.id(ownId).attr("tabindex", "-1").children("Thread ", h.span.class("mono").children(`#${thread.root.id}`)),
    feed.problem ? h.p.class("caption").children(feed.problem === "not-found" ? "Thread not found on refresh · showing the last good read." : "Thread refresh unavailable · showing the last good read.") : null,
    thread.partial ? h.p.class("caption").children("Partial discussion · the reply count or size limit was reached.") : null,
    thread.root.state ? h.section.class(`card task-state${thread.root.hold ? " gate" : ""}`).children(
      h.h3.children("Task state: ", stateLabel(thread.root.state)), question(h, ctx, thread.root, "thread"),
      needs(h, ctx, thread.root, "thread"), lease(h, thread.root, ctx.now), outcome(h, ctx, thread.root, "thread"), creator(h, thread.root)) : null,
    h.ol.class("discussion").children(messages.map((entry, i) => {
      const date = dateLabel(entry.at)
      const root = i === 0
      const marked = markedId === entry.id
      return h.li.key(entry.id).id(`${root ? "message" : "reply"}-${entry.id}`).attr("tabindex", "-1").class(marked ? "marked" : "").children(
        date && (root || date !== dateLabel(messages[i - 1]!.at)) ? h.p.class("date").children(date) : null,
        h.div.class("meta").children(
          h.strong.children(entry.author || "Unknown profile"), h.span.class("mono").children(`#${entry.id}`), time(h, entry.at),
          h.span.class("caption").children(ago(ctx.now, entry.at)), marked ? h.span.class("selected").children("Selected reply") : null),
        h.p.class("board-text").children(linked(h, forRefs(ctx, `thread-message-${entry.id}`), entry.text)))
    })),
    goal.length ? h.section.class("goal").children(h.h3.children("Tasks for this goal"),
      h.p.class("caption").children(`${goal.length - open} settled · ${open} open`),
      feed.snapshot?.settledPartial ? h.p.class("caption").children("Task scan capped at 200; some goal tasks may be missing.") : null,
      grouped(h, ctx, goal, "goal", [...openStates, ...closedStates]))
      : feed.snapshot?.settledPartial ? h.p.class("caption").children("Task scan capped at 200; goal tasks may be missing.") : null
  )
}

export const App = Html.component({ name: "BoardViewer", model: modelSchema, message: Msg }).make({
  init: () => {
    const route = currentRoute()
    return { route, feed: { target: targetOf(route) }, now: Date.now(), expanded: [], channels: document.getElementById("app")?.dataset.channels?.split(",").filter(Boolean) ?? [], filter: "All" as const }
  },
  update: {
    Navigated: ($, { route }) => $.evolve({ route }),
    Received: ($, { feed, anchor }) => {
      const step = $.evolve({ feed, now: Date.now(), ...(feed.snapshot ? { channels: feed.snapshot.channels } : {}) })
      return anchor ? step.run(RestoreReadingAnchor.make(anchor).pipe(Command.asNoop)) : step
    },
    Tick: ($, { now }) => $.evolve({ now }),
    Toggle: ($, { key, button }) => $.evolve({ expanded: $.model.expanded.includes(key)
      ? $.model.expanded.filter(id => id !== key) : [...$.model.expanded, key] })
      .run(RevealDisclosure.make({ button }).pipe(Command.asNoop)),
    Filtered: ($, { value }) => $.evolve({ filter: value })
  },
  subscriptions: () => [feed, clock],
  view: (h, model) => {
    const { route, now } = model
    const target = targetForRoute(route, model.feed)
    let shown: FeedState = model.feed
    if (!sameTarget(shown.target, target)) {
      const oldSnapshot = shown.target.channel === target.channel ? shown.snapshot : undefined
      if (oldSnapshot) {
        const { thread: _ignore, ...snapshot } = oldSnapshot
        shown = { target, snapshot, failed: shown.failed }
      } else shown = { target }
    }
    const snapshot = shown.snapshot
    const entries = new Map<string, Entry>()
    for (const entry of [...snapshot?.parents ?? [], ...snapshot?.messages ?? [], ...snapshot?.tasks ?? [], ...snapshot?.settled ?? [],
      ...snapshot?.thread?.goalTasks ?? [], ...snapshot?.thread?.replies ?? [], ...snapshot?.thread ? [snapshot.thread.root] : []]) {
      if (digits.test(entry.id)) entries.set(entry.id, entry)
    }
    const channel = snapshot?.channel || route.channel || model.channels[0] || ""
    const ctx: Context = { route, entries, now, channel, expanded: new Set(model.expanded) }
    const status = freshness(shown, now)
    const detail = snapshot ? status === "Live" ? ` · updated ${ago(now, snapshot.checkedAt)}` : ` · last good read ${ago(now, snapshot.checkedAt)} · retrying`
      : status === "No data yet" ? " · retrying" : ""
    const content = route.thread ? discussion(h, ctx, shown) : snapshot
      ? route.view === "overview" ? overview(h, ctx, snapshot) : route.view === "queue" ? queue(h, ctx, snapshot)
        : route.view === "settled" ? settledList(h, ctx, snapshot) : activity(h, ctx, snapshot, model.filter)
      : h.section.children(h.h2.children(viewNames[route.view]), h.p.class("empty").children(shown.problem ? "Waiting for a successful Board read." : "Reading Board…"))
    return h.div.class("shell").children(
      h.a.class("skip").attr("href", "#main").children("Skip to main content"),
      h.header.class("masthead").children(
        h.p.class("eyebrow mono").children("BOARD / READ ONLY"), h.h1.children(channel || "Board viewer"),
        h.div.class("head-tools").children(
          h.p.class("freshness").children(h.span.id("status").attr("role", "status").attr("aria-live", "polite").children(status), h.span.children(detail)),
          model.channels.length > 1 ? h.nav.class("channels").attr("aria-label", "Channels").children(model.channels.map((name, i) =>
            h.a.key(name).attr("data-route", "").attr("href", href({ ...baseOf(route), channel: i === 0 ? "" : name })).class("chip")
              .attr("aria-current", name === channel ? "true" : "false").children(name))) : null
        )
      ),
      Tabs(h).value(route.view).on("valuechange", () => undefined, { preventDefault: true }).children(
        TabsList(h).attr("aria-label", "Board views").children(views.map(view => Tab(h).key(view).attr("value", view).children(
          h.a.attr("data-route", "").attr("href", href({ ...baseOf(route), view })).children(viewNames[view])))),
        h.main.id("main").attr("tabindex", "-1").children(views.map(view => TabsPanel(h).key(view).attr("value", view).attr("data-list-view", !route.thread && snapshot && view === route.view ? view : "")
          .children(view === route.view ? content : null)))
      )
    )
  }
})
