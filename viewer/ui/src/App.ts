import { Command, Subscription, UiSchema, View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Machine } from "@typeonce/effect-machine"
import { Effect, Schema, Stream } from "effect"
import { BoardFeed, ageSeconds, FeedEvents, FeedState, freshness, sameTarget, ViewerMachine } from "./machine.ts"
import { backTo, baseOf, canonicalThread, currentRoute, digits, href, openDocument, refId, Route, routeEvent, targetForRoute, targetOf, threadHref, viewNames, views } from "./navigation.ts"
import { Missions } from "./Missions.ts"
import { homeGroups, otherProjects, projectHref, projectsMatching, projectLimit, readProjects, Resume, remember, saveResume, loadResume } from "./home.ts"
import { type Entry, Snapshot } from "./snapshot.ts"
import { cardId, changesSince, compareLease, disclosureKey, duration, leaseSeconds, leaseWindowElapsed, leaseWindowSeconds, nextLease, nextStep, scopeName, visitOf, visitStorageKey, waitingDetail } from "./presentation.ts"
import { agentRail, railRows } from "./agents.ts"
import { dependencyTree, maxTreeRoot } from "./deptree.ts"
import type { ChainNode } from "./deptree.ts"
import type { CardScope } from "./presentation.ts"
import { captureReadingAnchor, FocusElement, NavigateTo, ReadingAnchor, RecordSeenStory, RecordVisit, RestoreReadingAnchor, RevealDisclosure } from "./viewport.ts"
import { fetchHistory, SearchDocument } from "./history.ts"
import { rank } from "./search.ts"
import { markdownDocument, renderMarkdown } from "./markdown.ts"
import { isStory, markStorySeen, parseStory, seenStoriesOf, seenStoriesStorageKey } from "./stories.ts"
import type { Story } from "./stories.ts"
import { style } from "./styles.ts"

/** A built element, as the helpers here return one. */
type Node<Msg> = Html.Element<Msg, never, any, any, any>

const filters = ["All", "Messages", "Tasks"] as const
const Filter = Schema.Literals(filters)
/** A search exists only in this component's memory: not in the URL, not in storage, not on the wire. */
const SearchState = Schema.Struct({
  query: Schema.String,
  /** The channel the scan was started in; a channel switch ends it. */
  channel: Schema.String,
  phase: Schema.Literals(["idle", "loading", "ready", "older", "failed"]),
  documents: Schema.Array(SearchDocument),
  before: Schema.NullOr(Schema.String),
  partial: Schema.Boolean,
  pages: Schema.Number,
  problem: Schema.optional(Schema.String)
})
type SearchState = typeof SearchState.Type
const idleSearch = (): SearchState => ({ query: "", channel: "", phase: "idle", documents: [], before: null, partial: false, pages: 0 })
const ActiveStory = Schema.Struct({
  id: Schema.String,
  step: Schema.Number,
  returnFocus: Schema.String
})
const modelSchema = Schema.Struct({
  resume: Resume, projectQuery: Schema.String, projects: Schema.Array(Snapshot), loadingProjects: Schema.Boolean, refreshAt: Schema.Number,
  route: Route, feed: FeedState, now: Schema.Number, expanded: Schema.Array(Schema.String), channels: Schema.Array(Schema.String), filter: Filter,
  /** The previous visit's per-channel digest, as stored; never rewritten during this visit. */
  visits: Schema.String,
  /** Per-channel seen explainer IDs stored in this browser so the viewer stays strictly GET-only. */
  seenStories: Schema.String,
  story: Schema.optional(ActiveStory),
  query: Schema.String,
  search: SearchState,
  searchHint: Schema.optional(Schema.String)
})

const Msg = UiSchema.TaggedEnum({
  ProjectTyped: { value: Schema.String }, ProjectsLoaded: { projects: Schema.Array(Snapshot) },
  Navigated: { route: Route }, Received: { feed: FeedState, anchor: Schema.optional(ReadingAnchor) }, Tick: { now: Schema.Number }, Toggle: { key: Schema.String, button: Schema.String }, Filtered: { value: Filter },
  StoryOpened: { id: Schema.String, trigger: Schema.String }, StoryStepped: { delta: Schema.Number }, StoryClosed: {},
  QueryTyped: { value: Schema.String }, QuerySubmitted: {},
  SearchLoaded: { query: Schema.String, documents: Schema.Array(SearchDocument), before: Schema.NullOr(Schema.String), partial: Schema.Boolean, append: Schema.Boolean },
  SearchFailed: { query: Schema.String, problem: Schema.String },
  SearchOlder: {}, SearchCleared: {}
})
type Message = typeof Msg.Type

export class LoadProjects extends Command.Service<LoadProjects>()("viewer/LoadProjects", {
  args: { channels: Schema.Array(Schema.String) }, success: Msg
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const feed = yield* BoardFeed
    return ({ channels }) => readProjects(channels).pipe(Effect.provideService(BoardFeed, feed),
      Effect.map(projects => Msg.ProjectsLoaded({ projects })))
  }))
}
const SaveResume = Command.make("SaveResume", { args: { resume: Resume } },
  ({ resume }) => Effect.sync(() => saveResume(resume)))

/** The only search work: fetch a bounded page. The query stays here and tags the response. */
const SearchPage = Command.make("SearchPage", {
  args: { channel: Schema.String, before: Schema.NullOr(Schema.String), query: Schema.String, append: Schema.Boolean }
}, ({ channel, before, query, append }) => fetchHistory(channel, before).pipe(
  Effect.map(page => Msg.SearchLoaded({ query, documents: page.documents, before: page.before, partial: page.partial, append })),
  Effect.catch(() => Effect.succeed(Msg.SearchFailed({ query, problem: "The Board read failed. Try again." })))
))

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
  blocked: "Needs a person", claimed: "Leased", ready: "Ready", waiting: "Waiting", completed: "Completed", failed: "Failed", canceled: "Canceled"
}
const holdName: Record<string, string> = { needs_input: "Needs your input", awaiting_approval: "Awaiting your approval", edited: "Edited while open" }
const leaseDefinition = "A lease is a timed claim on a task."
const openStates = ["blocked", "claimed", "ready", "waiting"]
const closedStates = ["failed", "completed", "canceled"]
const stateLabel = (state: string) => stateName[state] ?? (state || "Unknown")
const isSettled = (entry: Entry) => closedStates.includes(entry.state)
const orderSettled = (entries: ReadonlyArray<Entry>) => [...entries].sort((a, b) => Number(b.state === "failed") - Number(a.state === "failed"))

const absoluteTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
const taskDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const dateLabel = (at: string) => Number.isFinite(Date.parse(at)) ? day.format(new Date(at)) : ""
function ago(now: number, at: string) {
  const seconds = ageSeconds(now, at)
  return !Number.isFinite(seconds) ? "Unknown time" : seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` :
    seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`
}
const time = (h: Html.H<Message>, at: string, mono = "mono") => Number.isFinite(Date.parse(at))
  ? h.time.class(style(mono)).attr("datetime", at).attr("title", at).children(absoluteTime.format(new Date(at)))
  : h.span.children("Unknown time")

interface Context {
  route: Route
  entries: ReadonlyMap<string, Entry>
  now: number
  channel: string
  expanded: ReadonlySet<string>
  /** Ids that appeared or moved since the previous visit; empty without a record. */
  delta: { fresh: ReadonlySet<string>; moved: ReadonlySet<string> }
  /** The exact document whose thread is open, so its row can show the selection. */
  open: string
  refScope?: string
}
const openHref = (ctx: Context, id: string) => {
  const entry = ctx.entries.get(id)
  const root = entry?.rootId && digits.test(entry.rootId) ? entry.rootId : id
  return href({ ...ctx.route, thread: root, reply: root === id ? "" : id })
}
const openLink = (h: Html.H<Message>, ctx: Context, id: string, label: string) => h.a.attr("data-route", "").attr("href", openHref(ctx, id)).children(label)
const idLink = (h: Html.H<Message>, ctx: Context, id: string) => openLink(h, ctx, id, `#${id}`).class(style("mono"))
const primary = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) =>
  idLink(h, ctx, entry.id).id(`${scope}-link-${entry.id}`).class(style("mono primary"))
    .attr("aria-label", `Open thread for #${entry.id} in ${scopeName(scope)}`)

// Split only known references. Text from Board is always a child string, never markup, a URL, or a style.
function linked(h: Html.H<Message>, ctx: Context, text: string) {
  const parts: Array<string | ReturnType<typeof openLink>> = []
  let from = 0
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_])#(\d{1,128})(?![\p{L}\p{N}_])/gu)) {
    const id = match[1]!
    if (!ctx.entries.has(id)) continue
    parts.push(text.slice(from, match.index), openLink(h, ctx, id, match[0]).class(style("mono")).id(`ref-${ctx.refScope}-${match.index}`))
    from = match.index + match[0].length
  }
  parts.push(text.slice(from))
  return parts
}
const forRefs = (ctx: Context, refScope: string): Context => ({ ...ctx, refScope })

const lease = (h: Html.H<Message>, entry: Entry, now: number, explain = true) => {
  if (entry.state !== "claimed") return null
  const left = leaseSeconds(entry.leaseUntil, now)
  return h.div.class(style("lease")).children(
    explain ? h.p.class(style("caption")).children(leaseDefinition) : null,
    h.p.class(style("lease-countdown")).children(left === undefined ? "No lease end time reported" : left === 0 ? "Lease time elapsed"
      : ["Time left: ", h.span.class(style("mono lease-mono")).children(duration(left))]),
    left === undefined ? null : h.div.class(style("lease-scale")).children(
      h.progress.class(style("lease-bar")).attr("max", String(leaseWindowSeconds)).attr("value", String(leaseWindowElapsed(left)))
        .attr("aria-label", "Elapsed time in the final 15 minutes of the lease"),
      h.span.class(style("caption")).children("Final 15 min elapsed"))
  )
}
const needState = (state: string) => state ? stateLabel(state).toLowerCase() : "state not in view"
/** One dependency row; its own chain is indented under it, and a repeated id ends the branch. */
function branches(h: Html.H<Message>, ctx: Context, nodes: ReadonlyArray<ChainNode>, scope: string, path: string): Node<Message> {
  return h.ul.class(style("dep-branch")).attr("aria-label", "Dependency chain").children(nodes.map(node => {
    const branch = `${path}-${node.id}`
    return h.li.key(node.id).class(style(`dep-node${node.cycle || node.deeper ? " stops" : ""}`)).children(
      idLink(h, ctx, node.id).id(`${scope}-need-${branch}`).class(style("mono dep-id")), " ",
      h.span.class(style("dep-state")).children(needState(node.state)),
      node.cycle ? h.span.class(style("dep-stop")).children("already in this chain") : null,
      node.deeper ? h.span.class(style("dep-stop")).children("more dependencies below") : null,
      // The row's own remainder names what the width cap dropped from its children list.
      node.hidden ? h.span.class(style("dep-more")).children(` +${node.hidden} more`) : null,
      node.children.length ? branches(h, ctx, node.children, scope, branch) : null)
  }))
}
/**
 * Dependencies as a read-only chain. A flat list keeps the one-line form it
 * has always had; only a chain with depth, or more rows than the width cap,
 * earns the tree control. The tree itself is capped by depth and width, and
 * the rows those caps drop are named rather than silently hidden.
 */
function dependency(h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) {
  if (!entry.needs?.length) return null
  const key = `tree:${ctx.channel}:${scope}:${entry.id}`
  const open = ctx.expanded.has(key)
  // The Board caps a task at 20 dependencies, so the open drawer lists every one of them
  // rather than dropping ids the collapsed card already showed.
  const tree = dependencyTree(entry, ctx.entries, open ? { rootBreadth: maxTreeRoot } : undefined)
  const compact = h.ul.class(style("details")).attr("aria-label", "Dependencies").children(entry.needs.map(need =>
    h.li.key(need.id).children(idLink(h, ctx, need.id).id(`${scope}-need-${entry.id}-${need.id}`).class(style("mono")),
      ` (${needState(need.state)})`)))
  const deep = tree.nodes.some(node => node.children.length) || entry.needs.length > maxTreeRoot
  if (!deep && !open) return h.div.class(style("needs")).children(h.span.children("Needs:"), compact)
  return h.div.class(style("needs")).children(
    open
      ? h.div.id(`${scope}-dep-${entry.id}`).class(style("dep-tree")).children(
          h.p.class(style("dep-title")).children("Blocked by"),
          branches(h, ctx, tree.nodes, scope, `dep-${entry.id}`),
          tree.hidden ? h.p.class(style("dep-more")).children(`+${tree.hidden} more dependencies not shown`) : null)
      : [h.span.children("Needs:"), compact],
    h.button.id(`${scope}-dep-toggle-${entry.id}`).class(style("dep-toggle")).attr("type", "button")
      .attr("aria-expanded", String(open)).attr("aria-controls", open ? `${scope}-dep-${entry.id}` : undefined)
      .attr("aria-label", `${open ? "Hide" : "Show"} dependency tree for #${entry.id} (${scopeName(scope)})`)
      .on("click", () => Msg.Toggle({ key, button: `${scope}-dep-toggle-${entry.id}` }))
      .children(open ? "Hide dependency tree" : "Show dependency tree")
  )
}
function question(h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) {
  if (!entry.hold) return null
  const { kind, reason } = entry.hold
  const label = Object.hasOwn(holdName, kind) ? holdName[kind] : kind ? `Hold: ${kind}` : "On hold"
  return h.div.class(style("hold")).children(h.p.class(style("hold-kind")).children(label),
    h.p.class(style("board-text question", scope === "overview" ? "question-overview" : "")).children(linked(h, forRefs(ctx, `${scope}-hold-${entry.id}`), reason || "No question given.")))
}
const verification = (h: Html.H<Message>, entry: Entry) => entry.verification
  ? h.p.class(style(`verified ${entry.verification.tier}`)).attr("title", `Verified ${entry.verification.at}`)
      .children(`[${entry.verification.tier}: ${entry.verification.how}]`) : null
const outcome = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string) => entry.outcome
  ? h.p.class(style("board-text outcome")).children(linked(h, forRefs(ctx, `${scope}-outcome-${entry.id}`), entry.outcome)) : null
/** New or changed since the previous visit; text, never colour alone. */
const badge = (h: Html.H<Message>, ctx: Context, entry: Entry) => ctx.delta.fresh.has(entry.id)
  ? h.span.class(style("chip new")).children("New")
  : ctx.delta.moved.has(entry.id) ? h.span.class(style("chip moved")).children("Changed") : null
/** The move this state calls for, and the session that makes it. */
const hint = (h: Html.H<Message>, entry: Entry) => {
  const step = nextStep(entry)
  return step ? h.p.class(style("next-step")).children(step) : null
}
const creator = (h: Html.H<Message>, entry: Entry) => h.p.class(style("caption")).children(`Created by ${entry.author || "Unknown profile"}`)
const labels = (h: Html.H<Message>, entry: Entry) => entry.labels?.length
  ? h.div.class(style("label-list")).children(
      h.ul.class(style("details")).attr("aria-label", "Routing labels").children(entry.labels.map((label, i) => h.li.key(String(i)).children(label))),
      entry.labelsPartial ? h.p.children("Up to 10 labels shown, shortened at 120 characters.") : null) : null

/**
 * A full message body: safe Markdown when it parses, plain text otherwise.
 * Search excerpts and clamped previews stay plain, so ranking and the
 * collapsed card keep the source text they describe.
 */
const formatted = (h: Html.H<Message>, ctx: Context, entry: Entry, scope: string, kind: string, id: string) => {
  const refs = (value: string) => linked(h, forRefs(ctx, scope), value)
  const document = markdownDocument(entry.text)
  if (document) return renderMarkdown(h, document, { text: refs }).id(id).class(style(`board-text markdown ${kind}`))
  return h.div.id(id).class(style(`board-text ${kind}`)).children(refs(entry.text))
}
function preview(h: Html.H<Message>, ctx: Context, entry: Entry, scope: CardScope, kind = "") {
  const id = `${scope}-text-${entry.id}`
  const button = `${scope}-toggle-${entry.id}`
  const key = disclosureKey(ctx.channel, scope, entry.id)
  const expanded = ctx.expanded.has(key)
  const long = entry.text.length > 100 || entry.text.split("\n").length > 4
  const clamped = long && !expanded
  const label = expanded ? "Show less" : "Show full message"
  // The same task can be open in the list rail and the thread's goal list, so the
  // scope is part of the accessible name; both controls stay distinct to a reader.
  const where = scopeName(scope)
  const toggle = (domId: string, position: "start" | "end") => h.button.id(domId).class(style("disclosure")).attr("type", "button")
    .attr("aria-expanded", String(expanded)).attr("aria-controls", id)
    .attr("aria-label", expanded ? `Show less of message #${entry.id} (${position} of message, ${where})` : `Show full message #${entry.id} (${where})`)
    .on("click", () => Msg.Toggle({ key, button })).children(label)
  return h.div.class(style("preview")).children(
    // Both controls return to the leading toggle after collapse.
    long ? toggle(button, "start") : null,
    clamped ? h.div.id(id).class(style(`board-text ${kind} clamp`)).children(linked(h, forRefs(ctx, id), entry.text))
      : formatted(h, ctx, entry, id, kind, id),
    long && expanded ? toggle(`${scope}-toggle-end-${entry.id}`, "end") : null
  )
}

/** `frame` is the list the cards sit in: bleeding inside a lane or group, boxed on its own. */
function cards(h: Html.H<Message>, ctx: Context, entries: ReadonlyArray<Entry>, scope: CardScope, empty: string, frame: "bleed" | "border") {
  const cards = frame === "bleed" ? "cards cards-bleed" : "cards cards-frame"
  return entries.length ? h.ul.class(style(cards)).children(entries.map(entry => {
    const selected = ctx.open !== "" && ctx.open === entry.id
    return h.li.key(entry.id).id(cardId(scope, entry.id)).attr("data-reading-card", "")
      .class(style("card", entry.hold ? "gate" : "", selected ? "is-selected" : "",
        selected && !entry.hold ? "selected-surface" : "", entry.hold && scope === "overview" ? "gate-overview" : ""))
      .attr("aria-current", selected ? "true" : undefined).children(
      question(h, ctx, entry, scope),
      preview(h, ctx, entry, scope, "task-title"),
      verification(h, entry),
      outcome(h, ctx, entry, scope),
      h.div.class(style("meta")).children(primary(h, ctx, entry, scope), isSettled(entry) ? h.span.children(stateLabel(entry.state)) : null,
        scope !== "overview" && entry.replies ? h.span.children(`${entry.replies} ${entry.replies === 1 ? "reply" : "replies"}`) : null,
        badge(h, ctx, entry), creator(h, entry),
        Number.isFinite(Date.parse(entry.at)) ? h.time.class(style("caption mono")).attr("datetime", entry.at).attr("title", entry.at)
          .children(`Created ${taskDate.format(new Date(entry.at))} · ${ago(ctx.now, entry.at)}`) : null),
      hint(h, entry), dependency(h, ctx, entry, scope), lease(h, entry, ctx.now, false), scope === "overview" ? null : labels(h, entry)
    )
  })) : h.p.class(style("empty")).children(empty)
}
const cappedOpen = (h: Html.H<Message>, snapshot: Snapshot) => snapshot.openCapped
  ? h.p.class(style("caption")).children("Open-task counts and lists cover only the 50 oldest open tasks.") : null
const cappedScan = (h: Html.H<Message>, snapshot: Snapshot) => snapshot.settledPartial
  ? h.p.class(style("caption")).children("Only the first 200 tasks were checked. Outcomes from later tasks may be missing.") : null
const cappedOutcomes = (h: Html.H<Message>, snapshot: Snapshot) => snapshot.settledCapped
  ? h.p.class(style("caption")).children("Showing 10 recent outcomes. More were found.") : null

function presenceLabel(status: "working" | "idle" | "done", stale?: boolean): string {
  if (status === "working") return stale ? "Idle (stale)" : "Working"
  return status === "idle" ? "Idle" : "Done"
}

/**
 * Who is running and what is in flight, from the one channel's snapshot the page holds.
 * The Board publishes no lease holder, so a claim is named by its task and author; the
 * agent list combines fetched activity authors with optional self-reported presence
 * heartbeats (status and model). Both lists are bounded.
 */
function running(h: Html.H<Message>, ctx: Context, snapshot: Snapshot) {
  const entries = [...new Map([...snapshot.tasks, ...snapshot.settled, ...snapshot.messages].map(entry => [entry.id, entry])).values()]
  const presence = snapshot.presence ?? []
  const rail = agentRail(entries, ctx.now, presence)
  const hasPresence = rail.agents.some(row => row.status !== undefined)
  const messageCount = snapshot.messages.length
  const claim = (row: (typeof rail.claims)[number]) => h.li.key(row.id).class(style("running-row")).children(
    h.a.attr("data-route", "").attr("href", openHref(ctx, row.id)).id(`running-lease-${row.id}`)
      .attr("aria-label", `Open leased task #${row.id}: ${row.title}`).class(style("running-link"))
      .children(h.span.class(style("mono running-mono")).children(`#${row.id}`), " ", row.title),
    h.p.class(style("caption")).children(
      row.author ? `Opened by ${row.author}` : "Author not reported",
      row.secondsLeft === undefined ? "" : row.secondsLeft === 0 ? " · lease time elapsed" : ` · ${duration(row.secondsLeft)} left`)
  )
  const agent = (row: (typeof rail.agents)[number]) => {
    const live = row.status === "working" && !row.stale
    return h.li.key(row.name).class(style("running-row")).children(
      h.div.class(style("running-agent-head")).children(
        h.span.class(style("running-name")).children(row.name),
        row.status
          ? h.span.class(style("presence-badge", live ? "presence-live" : "")).children(
              h.span.attr("aria-hidden", "true").class(style(
                "presence-dot",
                live ? "presence-dot-working" : row.status === "done" ? "presence-dot-done" : ""
              )),
              presenceLabel(row.status, row.stale)
            )
          : null
      ),
      row.model ? h.p.class(style("mono running-model")).children(row.model) : null,
      row.note ? h.p.class(style("running-note")).children(row.note) : null,
      h.p.class(style("caption")).children(
        h.time.class(style("mono")).attr("datetime", row.lastAt).attr("title", row.lastAt)
          .children(absoluteTime.format(new Date(row.lastAt))),
        ` · ${ago(ctx.now, row.lastAt)}`,
        row.messages > 0 ? ` · ${row.messages} ${row.messages === 1 ? "message" : "messages"}` : " · heartbeat"
      )
    )
  }
  return h.section.class(style("running")).attr("aria-labelledby", "running-heading").children(
    h.header.class(style("section-heading")).children(
      h.h3.id("running-heading").children("Running now"),
      h.p.class(style("caption")).children(`This channel: ${rail.leases} ${rail.leases === 1 ? "lease" : "leases"}, ${rail.active} ${rail.active === 1 ? "person writing" : "people writing"} across the latest ${messageCount} ${messageCount === 1 ? "message" : "messages"}. The Board does not publish lease holders.`,
        hasPresence ? " Presence heartbeats are self-reported and expire after 15m." : null,
        snapshot.openCapped ? " Lease counts cover only the 50 oldest open tasks." : null)
    ),
    rail.quiet ? h.p.class(style("empty")).children("Nothing leased and no recent activity in this channel.")
      : h.div.class(style("running-columns")).children(
        h.section.class(style("running-column")).attr("aria-label", "Leased work").children(
          h.h4.class(style("running-column-title")).children("Leased work"),
          rail.claims.length ? h.ul.class(style("running-list")).children(rail.claims.map(claim))
            : h.p.class(style("empty")).children("Nothing leased here."),
          rail.moreClaims ? h.p.class(style("caption")).children(`Showing ${railRows} of ${rail.leases} leases.`,
            snapshot.openCapped ? " Lease counts cover only the 50 oldest open tasks; the Queue lists every open task." : " The Queue lists every open task.") : null),
        h.section.class(style("running-column")).attr("aria-label", hasPresence ? "Sessions and recent authors" : "Recent authors").children(
          h.h4.class(style("running-column-title")).children(hasPresence ? "Sessions & authors" : "Recent authors"),
          rail.agents.length ? h.ul.class(style("running-list")).children(rail.agents.map(agent))
            : h.p.class(style("empty")).children("No messages in the latest activity."),
          rail.moreAgents ? h.p.class(style("caption")).children(`Showing ${railRows} of ${rail.active} authors. Activity lists every fetched message.`) : null)
      )
  )
}

function storiesStrip(h: Html.H<Message>, ctx: Context, unwatched: ReadonlyArray<Story>, total: number) {
  if (!unwatched.length) return null
  return h.section.class(style("stories-strip")).attr("aria-labelledby", "stories-strip-heading").children(
    h.header.class(style("stories-head")).children(
      h.div.class(style("meta")).children(
        h.h3.id("stories-strip-heading").class(style("lane-title")).children("New stories"),
        h.span.class(style("caption")).children(`${unwatched.length} unwatched`)
      ),
      h.a.attr("data-route", "").attr("href", href({ ...baseOf(ctx.route), view: "stories" })).class(style("story-link"))
        .children(`All stories (${total})`)
    ),
    h.div.class(style("stories-row")).children(unwatched.map(story => {
      const trigger = `overview-story-${story.id}`
      const steps = story.slides.length
      return h.button.key(story.id).id(trigger).class(style("story-trigger")).attr("type", "button")
        .attr("aria-label", `Open story #${story.id}: ${story.title}`)
        .on("click", () => Msg.StoryOpened({ id: story.id, trigger }))
        .children(
          h.span.class(style("story-title")).children(
            h.span.attr("aria-hidden", "true").class(style("story-dot")),
            story.title
          ),
          h.span.class(style("story-meta")).children(
            `${story.author} · ${steps} ${steps === 1 ? "step" : "steps"} · ${ago(ctx.now, story.at)}`
          )
        )
    }))
  )
}

function storyReader(h: Html.H<Message>, ctx: Context, story: Story, rawStep: number) {
  const total = story.slides.length
  const step = Math.max(0, Math.min(rawStep, total - 1))
  const slideText = story.slides[step] ?? ""
  const refs = (value: string) => linked(h, forRefs(ctx, `story-${story.id}-${step}`), value)
  const doc = markdownDocument(slideText)
  const body = doc
    ? renderMarkdown(h, doc, { text: refs }).id(`story-slide-${story.id}-${step}`).class(style("board-text markdown"))
    : h.div.id(`story-slide-${story.id}-${step}`).class(style("board-text")).children(refs(slideText))
  const last = step >= total - 1
  return h.section.id("story-reader").class(style("story-reader")).attr("role", "region").attr("aria-labelledby", "story-reader-title")
    .on("keydown", (event) => {
      if (event.key === "Escape") return Msg.StoryClosed()
      if (event.key === "ArrowLeft" && step > 0) return Msg.StoryStepped({ delta: -1 })
      if (event.key === "ArrowRight" && !last) return Msg.StoryStepped({ delta: 1 })
      return undefined
    })
    .children(
      h.div.class(style("story-progress")).attr("aria-hidden", "true").children(
        story.slides.map((_, index) => h.span.key(String(index)).class(style("story-segment", index <= step ? "story-segment-done" : "")))
      ),
      h.header.class(style("story-reader-head")).children(
        h.div.class(style("story-reader-heading")).children(
          h.h2.id("story-reader-title").class(style("story-reader-title")).children(story.title),
          h.p.class(style("caption")).children(
            `${story.author} · `, h.span.class(style("mono")).children(`#${story.id}`),
            ` · Step ${step + 1} of ${total} · `, time(h, story.at)
          )
        ),
        h.button.id("story-reader-close").class(style("story-button")).attr("type", "button")
          .attr("aria-label", `Close story #${story.id}`)
          .on("click", () => Msg.StoryClosed()).children("Close")
      ),
      h.div.class(style("story-reader-body")).children(body),
      h.footer.class(style("story-reader-foot")).children(
        h.div.class(style("story-nav")).children(
          h.button.id("story-prev").class(style("story-button")).attr("type", "button").prop("disabled", step === 0)
            .on("click", () => Msg.StoryStepped({ delta: -1 })).children("Previous"),
          last
            ? h.button.id("story-done").class(style("story-button")).attr("type", "button")
                .on("click", () => Msg.StoryClosed()).children("Done")
            : h.button.id("story-next").class(style("story-button")).attr("type", "button")
                .on("click", () => Msg.StoryStepped({ delta: 1 })).children("Next")
        ),
        openLink(h, ctx, story.id, "Open thread").id(`story-thread-${story.id}`).class(style("story-link"))
          .attr("aria-label", `Open thread for story #${story.id}`)
      )
    )
}

function storiesArchive(h: Html.H<Message>, ctx: Context, stories: ReadonlyArray<Story>, seen: ReadonlySet<string>) {
  const ordered = [
    ...stories.filter(story => !seen.has(story.id)),
    ...stories.filter(story => seen.has(story.id))
  ]
  const unwatchedCount = stories.filter(story => !seen.has(story.id)).length
  return h.section.class(style("list-view")).children(
    h.header.class(style("section-heading")).children(
      h.h2.children("Stories"),
      h.p.class(style("caption")).children(
        stories.length
          ? `${stories.length} ${stories.length === 1 ? "explainer" : "explainers"} in the latest 50 messages (${unwatchedCount} unwatched, ${stories.length - unwatchedCount} seen). Seen state stays in this browser.`
          : "Read-only explainers posted with kind=explainer in the latest 50 messages. Seen state stays in this browser."
      )
    ),
    ordered.length
      ? h.ul.class(style("story-archive")).children(ordered.map(story => {
          const isSeen = seen.has(story.id)
          const trigger = `stories-open-${story.id}`
          const steps = story.slides.length
          return h.li.key(story.id).id(`story-archive-${story.id}`).class(style("story-archive-item")).children(
            h.div.class(style("meta")).children(
              isSeen
                ? h.span.class(style("caption")).children("Seen")
                : h.span.class(style("chip new")).children("Unwatched"),
              h.span.children(story.author),
              time(h, story.at),
              h.span.children(ago(ctx.now, story.at)),
              h.span.children(`${steps} ${steps === 1 ? "step" : "steps"}`)
            ),
            h.h3.class(style("story-archive-title")).children(story.title),
            h.p.class(style("caption")).children(story.preview),
            h.div.class(style("story-archive-actions")).children(
              h.button.id(trigger).class(style("story-button")).attr("type", "button")
                .attr("aria-label", `Open story #${story.id}: ${story.title}`)
                .on("click", () => Msg.StoryOpened({ id: story.id, trigger }))
                .children(isSeen ? "Replay story" : "Open story"),
              openLink(h, ctx, story.id, `Open thread #${story.id}`).id(`stories-thread-${story.id}`).class(style("story-link"))
                .attr("aria-label", `Open thread for story #${story.id}`)
            )
          )
        }))
      : h.p.class(style("empty")).children("No explainers in this channel yet. Post a message labeled kind=explainer to share a walkthrough.")
  )
}

function overview(h: Html.H<Message>, ctx: Context, snapshot: Snapshot, stories: ReadonlyArray<Story>, seen: ReadonlySet<string>) {
  const groups = Object.fromEntries(openStates.map(state => [state, snapshot.tasks.filter(task => task.state === state)]))
  const settled = orderSettled(snapshot.settled)
  const failed = settled.filter(task => task.state === "failed").length
  const next = nextLease(groups.claimed!, ctx.now)
  const waiting = waitingDetail(groups.waiting!)
  const unwatched = stories.filter(story => !seen.has(story.id))
  const strip = storiesStrip(h, ctx, unwatched, stories.length)
  const hasGates = groups.blocked!.length > 0
  const cell = (name: string, area: string, count: number) => h.div.class(style(`count count-${area}`)).children(
    h.dt.class(style("count-cell", "count-dt", area === "holds" ? "count-dt-holds" : "")).children(name),
    h.dd.class(style("count-cell", "count-number")).children(String(count)))
  const detail = (area: string, ...children: ReadonlyArray<View.Input<Message, never>>) =>
    h.dd.class(style("count-cell", "count-detail", `count-detail-${area}`)).children(...children)
  const lane = (title: string, entries: ReadonlyArray<Entry>, area: string, empty: string) =>
    h.section.class(style("lane", area, area === "ready" || area === "recent" ? "lane-span-wide" : "lane-span")).children(
    h.header.class(style("section-heading")).children(h.h3.class(style("lane-title")).children(title),
      area === "recent" ? [cappedOutcomes(h, snapshot), cappedScan(h, snapshot)] : null,
      area === "leased" && entries.length ? h.p.class(style("caption")).children(leaseDefinition) : null),
    cards(h, ctx, entries, "overview", empty, "bleed"))
  return h.section.class(style("overview")).children(
    h.h2.class(style("visually-hidden")).children("Overview"),
    h.div.class(style("count-strip")).children(
      h.dl.class(style("counts")).children(
        cell("Needs you", "holds", groups.blocked!.length),
        cell("Leased", "leased", groups.claimed!.length).children(next ? detail("leased",
          h.a.attr("data-route", "").attr("href", openHref(ctx, next.id)).id(`overview-strip-lease-${next.id}`)
            .attr("aria-label", next.seconds ? `Next lease ends in ${duration(next.seconds)}: #${next.id}` : `Lease time elapsed: #${next.id}`).children(
            h.span.class(style("mono")).children(`#${next.id}`), " ",
            next.seconds ? ["ends in ", h.span.class(style("mono")).children(duration(next.seconds))] : "lease elapsed")) : null),
        cell("Ready", "ready", groups.ready!.length),
        cell("Waiting", "waiting", groups.waiting!.length).children(waiting ? detail("waiting",
          idLink(h, ctx, waiting.id).id(`overview-strip-waiting-${waiting.id}`), " needs ",
          waiting.needs.map(id => h.span.key(id).children(idLink(h, ctx, id).id(`overview-strip-need-${id}`), " ")),
          waiting.more ? h.span.class(style("more-dependencies")).children(`+${waiting.more} more`) : null) : null),
        cell("Settled", "settled", settled.length).children(detail("settled",
          snapshot.settledPartial ? "Partial scan" : snapshot.settledCapped ? "Latest 10 shown" : "Recent",
          snapshot.settledPartial && snapshot.settledCapped ? " · 10 shown" : null,
          failed ? ` · ${failed} failed` : null))
      ),
      cappedOpen(h, snapshot)
    ),
    // Gates stay above the fold on 320px viewports: show unwatched stories above the lanes
    // when nothing needs a person, and right after Needs a person when human gates are open.
    !hasGates ? strip : null,
    !snapshot.tasks.length && !settled.length && !snapshot.messages.length && !snapshot.settledPartial
      ? h.p.class(style("empty")).children("No tasks or activity in this channel yet.")
      : h.div.class(style("lanes")).children(
        lane("Needs a person", groups.blocked!, "holds", "Nothing in view needs a person."),
        hasGates && strip ? h.div.class(style("lane-span-wide")).children(strip) : null,
        lane("Leased", groups.claimed!.sort(compareLease), "leased", "No leased tasks."),
        lane("Waiting", groups.waiting!, "waiting", "No tasks waiting on dependencies."),
        lane("Ready", groups.ready!, "ready", "Nothing ready."),
        lane("Recent outcomes", settled, "recent", "No recent outcomes.")
      ),
    Missions(h, { snapshot })
  )
}

function grouped(h: Html.H<Message>, ctx: Context, entries: ReadonlyArray<Entry>, scope: CardScope, states: ReadonlyArray<string>) {
  return [...new Set([...states, ...entries.map(entry => entry.state)])].map(state => {
    let group = entries.filter(entry => entry.state === state)
    if (!group.length) return null
    if (state === "claimed") group = group.sort(compareLease)
    return h.section.key(state).class(style("group")).children(h.header.class(style("section-heading")).children(
      h.h3.class(style("group-title")).children(`${stateLabel(state)} (${group.length})`),
      state === "claimed" ? h.p.class(style("caption")).children(leaseDefinition) : null), cards(h, ctx, group, scope, "", "bleed"))
  })
}
const queue = (h: Html.H<Message>, ctx: Context, snapshot: Snapshot) => h.section.class(style("list-view")).children(
  h.header.class(style("section-heading")).children(h.h2.children("Queue"), cappedOpen(h, snapshot)),
  snapshot.tasks.length ? grouped(h, ctx, snapshot.tasks, "queue", openStates) : h.p.class(style("empty")).children("No open tasks.")
)
const settledList = (h: Html.H<Message>, ctx: Context, snapshot: Snapshot) => h.section.class(style("list-view")).children(
  h.header.class(style("section-heading")).children(h.h2.children("Settled"),
    h.p.class(style("caption")).children("Recent outcomes for failed, completed or canceled tasks."), cappedOutcomes(h, snapshot), cappedScan(h, snapshot)),
  cards(h, ctx, orderSettled(snapshot.settled), "settled", "No recent outcomes.", "border")
)

function activity(h: Html.H<Message>, ctx: Context, snapshot: Snapshot, filter: typeof Filter.Type) {
  const messages = snapshot.messages.filter(entry => filter === "All" || (filter === "Messages" ? !entry.state : Boolean(entry.state)))
  return h.section.class(style("list-view")).children(
    h.h2.children("Activity"),
    h.fieldset.class(style("filter")).children(h.legend.class(style("filter-legend")).children("Filter activity"), filters.map(value =>
      h.label.key(value).class(style("filter-label")).children(h.input.class(style("filter-input")).attr("type", "radio").attr("name", "activity-filter").prop("checked", filter === value)
        .on("change", () => Msg.Filtered({ value })), value))),
    h.div.class(style("evidence")).children(
      h.header.class(style("section-heading")).children(
        h.p.class(style("caption")).children("Filters apply to the latest 50 Board messages and task records, newest first."),
        filter !== "Messages" ? h.p.class(style("caption")).children("Task records show current state, not a history of claims or outcomes.") : null,
        messages.some(entry => entry.state === "claimed") ? h.p.class(style("caption")).children(leaseDefinition) : null),
      messages.length ? h.ul.class(style("activity")).children(messages.map(entry => {
        const parent = entry.replyTo && ctx.entries.get(entry.replyTo) || ctx.entries.get(entry.rootId)
        const parentId = entry.replyTo && (!parent || parent.id === entry.replyTo) ? entry.replyTo : entry.rootId
        const text = parent?.text.trim().replace(/\s+/g, " ") || "Preview unavailable"
        const summary = text.length > 160 ? `${text.slice(0, 159)}…` : text
        const selected = ctx.open !== "" && ctx.open === entry.id
        return h.li.key(entry.id).id(cardId("activity", entry.id)).attr("data-reading-card", "")
          .class(style("activity-row", entry.hold ? "gate" : "", selected ? "is-selected" : "",
            selected && !entry.hold ? "selected-surface" : ""))
          .attr("aria-current", selected ? "true" : undefined).children(
          h.div.class(style("activity-time")).children(time(h, entry.at, "mono activity-time-mono"), h.span.class(style("caption")).children(dateLabel(entry.at))),
          h.div.class(style("activity-body")).children(
            h.div.class(style("meta")).children(primary(h, ctx, entry, "activity"),
              h.span.children(entry.state ? `Created by ${entry.author || "Unknown profile"}` : entry.author || "Unknown profile"),
              entry.state ? h.span.children(stateLabel(entry.state)) : null, badge(h, ctx, entry)),
            entry.replyTo ? h.p.class(style("parent-preview")).children("Reply to ",
              idLink(h, ctx, parentId).id(`activity-parent-${entry.id}`).attr("aria-label", `Open parent #${parentId}`),
              parent ? ` (preview): ${summary}` : ": Preview unavailable") : null,
            question(h, ctx, entry, "activity"), preview(h, ctx, entry, "activity"), verification(h, entry), outcome(h, ctx, entry, "activity"),
            dependency(h, ctx, entry, "activity"), lease(h, entry, ctx.now, false)
          ))
      })) : h.p.class(style("empty")).children("No matching activity."))
  )
}

function discussion(h: Html.H<Message>, ctx: Context, feed: FeedState, backLabel: string) {
  const found = feed.snapshot?.thread
  const thread = ctx.route.reply && found?.root.id !== ctx.route.thread ? undefined : found
  const ownId = `thread-${ctx.route.thread}`
  const back = h.a.attr("data-route", "").attr("data-back", "").attr("href", href(baseOf(ctx.route))).class(style("thread-back nav-link")).children(backLabel)
  if (!thread) return h.section.class(style("thread")).children(back, h.h2.id(ownId).attr("tabindex", "-1").children("Thread"),
    h.p.class(style("empty")).children(feed.problem === "not-found" ? "Thread not found in this channel." : feed.problem ? "Thread unavailable · retrying." : "Loading thread…"))
  const messages = [thread.root, ...thread.replies]
  const latestId = thread.replies.at(-1)?.id
  const goal = thread.goalTasks
  const open = goal.filter(entry => !isSettled(entry)).length
  const markedId = ctx.route.reply || (ctx.route.thread !== thread.root.id ? ctx.route.thread : "")
  return h.section.class(style("thread")).attr("data-thread-route", href(ctx.route)).children(
    h.nav.class(style("thread-nav")).attr("aria-label", "Thread navigation").children(back,
      h.a.attr("data-jump", "").attr("href", latestId ? `#reply-${latestId}` : `#message-${thread.root.id}`).class(style("nav-link")).children(thread.partial ? "Jump to last shown" : "Jump to latest")),
    h.header.class(style("section-heading")).children(
      h.h2.id(ownId).attr("tabindex", "-1").children("Thread ", h.span.class(style("mono")).children(`#${thread.root.id}`)),
      feed.problem ? h.p.class(style("caption")).children(feed.problem === "not-found" ? "Thread not found on refresh. Showing the last successful read." : "Thread refresh failed. Showing the last successful read.") : null),
    thread.root.state ? h.section.class(style("card task-state", thread.root.hold ? "gate" : "")).children(
      h.h3.class(style("task-state-title", thread.root.hold ? "task-state-gate-title" : "")).children("Task state: ", stateLabel(thread.root.state)), question(h, ctx, thread.root, "thread"),
      dependency(h, ctx, thread.root, "thread"), lease(h, thread.root, ctx.now), verification(h, thread.root), outcome(h, ctx, thread.root, "thread"),
      hint(h, thread.root), creator(h, thread.root)) : null,
    h.div.class(style("evidence")).children(
      thread.partial ? h.p.class(style("caption")).children("Some replies are not shown. The discussion is limited to 200 replies or 512 KiB.") : null,
      h.ol.class(style("discussion")).children(messages.map((entry, i) => {
        const date = dateLabel(entry.at)
        const root = i === 0
        const marked = markedId === entry.id
        return h.li.key(entry.id).id(`${root ? "message" : "reply"}-${entry.id}`).attr("tabindex", "-1")
          .class(style("discussion-item", marked ? "marked" : "")).children(
          date && (root || date !== dateLabel(messages[i - 1]!.at)) ? h.p.class(style("date")).children(date) : null,
          h.div.class(style("meta")).children(
            h.strong.class(style("discussion-author")).children(entry.author || "Unknown profile"), h.span.class(style("mono")).children(`#${entry.id}`), time(h, entry.at),
            h.span.class(style("caption")).children(ago(ctx.now, entry.at)), badge(h, ctx, entry), marked ? h.span.class(style("selected")).children("Selected reply") : null),
          formatted(h, ctx, entry, `thread-message-${entry.id}`, "", `thread-text-${entry.id}`))
      }))),
    goal.length || feed.snapshot?.settledPartial ? h.section.class(style("goal")).children(h.header.class(style("section-heading")).children(
      h.h3.class(style("group-title")).children("Tasks for this goal"),
      h.p.class(style("caption")).children(`${goal.length - open} settled · ${open} open`),
      feed.snapshot?.settledPartial ? h.p.class(style("caption")).children("The all-task scan covers only the first 200 tasks. Some goal tasks may be missing.") : null),
      grouped(h, ctx, goal, "goal", [...openStates, ...closedStates]))
      : null
  )
}

const maxShownResults = 50
/** A result opens its thread, or its reply when the match is not the root. */
const resultHref = (route: Route, document: SearchDocument) =>
  href({ ...baseOf(route), thread: document.thread, reply: document.id !== document.thread ? document.id : "" })

/**
 * Ranked results from the bounded pages already read. Coverage names exactly
 * what was scanned, and Search older appears only while the server says more
 * remains. Nothing here records a visit or writes a query anywhere.
 */
function searchResults(h: Html.H<Message>, route: Route, search: SearchState, open: string, rail = false) {
  const hits = rank(search.documents, search.query)
  const shown = hits.slice(0, maxShownResults)
  const loading = search.phase === "loading"
  const older = search.phase === "older"
  const failed = search.phase === "failed"
  const status = loading ? "Searching this channel…" : older ? "Searching older items…"
    : failed ? search.problem ?? "Search failed." : `${hits.length} ${hits.length === 1 ? "result" : "results"} in ${search.documents.length} scanned messages`
  const coverage = loading || failed ? null
    : search.before !== null ? `Older history remains: the ${search.documents.length} newest messages were searched.`
      : search.partial ? `All messages in reach were searched (${search.documents.length}); some older messages may remain.`
        : `All available history searched: ${search.documents.length} messages.`
  return h.section.class(style("search-results", rail ? "search-results-rail" : "")).attr("aria-label", "Search results").children(
    h.header.class(style("section-heading")).children(
      h.h2.id("search-results-heading").attr("tabindex", "-1").children("Search results"),
      h.p.class(style("search-status")).attr("role", "status").attr("aria-live", "polite").children(status),
      coverage ? h.p.class(style("caption")).children(coverage) : null
    ),
    hits.length ? h.ol.class(style("results")).children(shown.map(hit => {
      const document = hit.document
      const inThread = document.thread !== document.id ? ` in thread #${document.thread}` : ""
      const selected = open !== "" && document.id === open
      return h.li.key(document.id).class(style("result", selected ? "is-selected" : "", selected ? "result-selected" : ""))
        .attr("aria-current", selected ? "true" : undefined).children(
        h.div.class(style("meta meta-tight")).children(
          h.a.attr("data-route", "").attr("href", resultHref(route, document)).id(`search-result-${document.id}`)
            .attr("aria-label", `Open #${document.id}${inThread}: ${document.title || "Untitled"}`).class(style("result-link")).children(
            h.span.class(style("mono result-mono")).children(`#${document.id}`), " ", document.title || "Untitled"),
          inThread ? h.span.children(inThread) : null
        ),
        h.p.class(style("board-text excerpt")).children(hit.excerpt.map((segment, i) => segment.hit
          ? h.mark.key(String(i)).class(style("excerpt-mark")).children(segment.text) : segment.text))
      )
    })) : loading || failed ? null : h.p.class(style("empty")).children(search.documents.length ? "No matches in the searched messages." : "No messages were available to search."),
    hits.length > shown.length ? h.p.class(style("caption")).children(`Showing the top ${shown.length} of ${hits.length} matches.`) : null,
    h.div.class(style("search-actions")).children(
      search.before !== null && !failed ? h.button.id("search-older").class(style("search-action search-older")).attr("type", "button").prop("disabled", older)
        .on("click", () => Msg.SearchOlder()).children(older ? "Searching older…" : "Search older") : null,
      h.button.class(style("search-action search-clear")).attr("type", "button").on("click", () => Msg.SearchCleared()).children("Clear search")
    )
  )
}

function switcher(h: Html.H<Message>, model: typeof modelSchema.Type, channel: string) {
  const matches = projectsMatching(model.channels, model.projectQuery)
  const projectLink = (name: string) => h.a.key(name).attr("data-route", "").attr("href", projectHref(name, model.route.view))
    .class(style("mono channel-link", name === channel ? "channel-current" : ""))
    .attr("aria-current", name === channel ? "true" : undefined).children(name)
  return h.nav.class(style("channels")).attr("aria-label", "Projects").children(
    h.input.id("project-search").class(style("search-input")).attr("type", "search").attr("autocomplete", "off")
      .attr("aria-label", "Find a project").attr("placeholder", "Find a project").value(model.projectQuery)
      .on("input", ({ value }) => Msg.ProjectTyped({ value })),
    matches.slice(0, 3).map(projectLink),
    matches.length > 3 ? h.details.children(h.summary.class(style("channel-link")).children(`${matches.length - 3} more projects`),
      h.div.class(style("channels")).children(matches.slice(3).map(projectLink))) : null,
    model.projectQuery.trim() && !matches.length ? h.span.attr("role", "status").children("No matching projects") : null)
}

function homeView(h: Html.H<Message>, model: typeof modelSchema.Type, first: Snapshot | undefined) {
  const others = first ? otherProjects(first) : []
  const snapshots = first ? [first, ...model.projects.filter(item => others.includes(item.channel))] : []
  const groups = homeGroups(snapshots)
  const { project, channel, thread, reply } = model.resume
  const partial = snapshots.some(item => item.openCapped || item.settledPartial || item.settledCapped)
  const section = (id: keyof typeof groups, title: string) => {
    const rows = groups[id]
    const limit = id === "inbox" ? rows.length : 12
    return h.section.id(id).class(style("group")).children(
      h.h2.children(`${title} (${rows.length})`),
      !rows.length ? h.p.class(style("empty")).children("None in the projects shown.") : null,
      rows.slice(0, limit).map(({ channel, entry }) => {
        const root = digits.test(entry.rootId) ? entry.rootId : entry.id
        const url = projectHref(channel, id === "settled" ? "settled" : "overview", root, root === entry.id ? "" : entry.id)
        const text = (entry.hold?.reason || entry.outcome || entry.text).trim().replace(/\s+/g, " ")
        return h.div.key(`${channel}:${entry.id}`).class(style("card", id === "inbox" ? "gate" : "")).children(
          h.div.class(style("meta")).children(
            h.a.attr("data-route", "").attr("href", url).class(style("mono channel-link")).children(`${channel} · #${entry.id}`),
            entry.hold && Object.hasOwn(holdName, entry.hold.kind) ? holdName[entry.hold.kind] : stateLabel(entry.state)),
          h.p.class(style("board-text")).children(text.length > 180 ? `${text.slice(0, 179)}…` : text))
      }),
      rows.length > limit ? h.p.class(style("caption")).children(`Showing ${limit}. Open a project for more.`) : null)
  }
  return h.div.class(style("shell")).children(
    h.a.class(style("skip")).attr("href", "#main").children("Skip to main content"),
    h.header.class(style("masthead")).children(
      h.p.class(style("surface-id")).children("omp-board / read-only"), h.h1.children("Home"), switcher(h, model, ""),
      h.div.class(style("channels")).children(
        model.channels.includes(project) ? h.a.id("last-project").attr("data-route", "").class(style("channel-link"))
          .attr("href", projectHref(project)).children(`Last project · ${project}`) : null,
        model.channels.includes(channel) && digits.test(thread) && (!reply || digits.test(reply))
          ? h.a.id("last-thread").attr("data-route", "").class(style("channel-link"))
            .attr("href", projectHref(channel, "overview", thread, reply)).children(`Last thread · ${channel} #${thread}`) : null)),
    h.main.id("main").attr("tabindex", "-1").attr("data-list-view", "overview").class(style("main list-view")).children(
      h.p.class(style("caption")).attr("role", "status").children(
        !first ? model.feed.problem ? "Board unavailable · retrying" : "Reading projects…"
          : `${snapshots.length} of ${model.channels.length} projects · ${model.loadingProjects ? "Refreshing…" : `Oldest read ${ago(model.now, snapshots.map(s => s.checkedAt).sort()[0]!)}`}`,
        first && model.feed.problem ? " · Refresh failed" : null,
        !model.loadingProjects && first && snapshots.length < others.length + 1 ? " · Some projects unavailable" : null,
        model.channels.length > projectLimit ? ` · First ${projectLimit} only` : null,
        partial ? " · Some task lists are partial" : null),
      first ? [section("inbox", "Human inbox"), section("running", "Running"), section("ready", "Ready"),
        section("held", "Held"), section("settled", "Recent settled")] : null))
}

// Read once per page load: the previous visit's record is what this visit compares against.
const storedVisits = (() => {
  try { return localStorage.getItem(visitStorageKey) ?? "" } catch { return "" }
})()
const storedSeenStories = (() => {
  try { return localStorage.getItem(seenStoriesStorageKey) ?? "" } catch { return "" }
})()

export const App = Html.component({ name: "BoardViewer", model: modelSchema, message: Msg }).make({
  init: () => {
    const route = currentRoute()
    return {
      resume: loadResume(), projectQuery: "", projects: [], loadingProjects: false, refreshAt: 0,
      route, feed: { target: targetOf(route) }, now: Date.now(), expanded: [], channels: document.getElementById("app")?.dataset.channels?.split(",").filter(Boolean) ?? [],
      filter: "All" as const, visits: storedVisits, seenStories: storedSeenStories, query: "", search: idleSearch()
    }
  },
  update: {
    ProjectTyped: ($, { value }) => $.evolve({ projectQuery: value }),
    ProjectsLoaded: ($, { projects }) => $.evolve({ projects, loadingProjects: false, refreshAt: Date.now() + 30_000 }),
    // A channel switch ends a search from another channel: its results no longer describe the screen.
    Navigated: ($, { route }) => {
      const next = route.channel || $.model.channels[0] || ""
      const stale = $.model.search.phase !== "idle" && next !== "" && $.model.search.channel !== "" && next !== $.model.search.channel
      return $.evolve({ route, projectQuery: "", story: undefined, ...(route.home || stale ? { search: idleSearch() } : {}) })
    },
    Received: ($, { feed, anchor }) => {
      const snapshot = feed.snapshot
      const route = currentRoute()
      if (!sameTarget(feed.target, targetForRoute(route, feed))) return $
      if (route.home) {
        const now = Date.now()
        const channels = snapshot?.channels ?? $.model.channels
        const others = snapshot ? otherProjects(snapshot) : []
        const load = others.length > 0 && !$.model.loadingProjects && now >= $.model.refreshAt
        const step = $.evolve({ feed, channels, now, loadingProjects: load || $.model.loadingProjects })
        return load ? step.run(LoadProjects.make({ channels: others })) : step
      }
      const resume = snapshot ? remember($.model.resume, route, snapshot) : $.model.resume
      const digest = snapshot ? [...new Map([
        ...snapshot.tasks, ...snapshot.settled, ...snapshot.messages, ...snapshot.parents,
        ...(snapshot.thread ? [snapshot.thread.root, ...snapshot.thread.replies, ...snapshot.thread.goalTasks] : [])
      ].map(entry => [entry.id, entry])).values()].map(({ id, state }) => ({ id, state })) : []
      // Every read merges into the record: a thread, then the lists around it, each cover different ids.
      const record = snapshot ? RecordVisit.make({ channel: snapshot.channel, at: snapshot.checkedAt, digest }) : undefined
      const step = $.evolve({
        feed, resume, now: Date.now(),
        ...(snapshot ? { channels: snapshot.channels } : {})
      })
      const saved = JSON.stringify(resume) === JSON.stringify($.model.resume) ? step : step.run(SaveResume.make({ resume }).pipe(Command.asNoop))
      const restored = anchor ? saved.run(RestoreReadingAnchor.make(anchor).pipe(Command.asNoop)) : saved
      return record ? restored.run(record.pipe(Command.asNoop)) : restored
    },
    Tick: ($, { now }) => $.evolve({ now }),
    Toggle: ($, { key, button }) => $.evolve({ expanded: $.model.expanded.includes(key)
      ? $.model.expanded.filter(id => id !== key) : [...$.model.expanded, key] })
      .run(RevealDisclosure.make({ button }).pipe(Command.asNoop)),
    Filtered: ($, { value }) => $.evolve({ filter: value }),
    StoryOpened: ($, { id, trigger }) => {
      const channel = $.model.feed.snapshot?.channel || $.model.route.channel || $.model.channels[0] || ""
      const seenStories = markStorySeen($.model.seenStories, channel, id)
      return $.evolve({ seenStories, story: { id, step: 0, returnFocus: trigger } })
        .run(RecordSeenStory.make({ channel, id }).pipe(Command.asNoop))
        .run(FocusElement.make({ id: "story-reader-close", scroll: true, nearest: true }).pipe(Command.asNoop))
    },
    StoryStepped: ($, { delta }) => {
      const current = $.model.story
      if (!current) return $
      const entry = $.model.feed.snapshot?.messages.find(item => item.id === current.id)
      const total = entry ? parseStory(entry).slides.length : 1
      const step = Math.max(0, Math.min(current.step + delta, total - 1))
      return $.evolve({ story: { ...current, step } })
    },
    StoryClosed: ($) => {
      const target = $.model.story?.returnFocus
      const next = $.evolve({ story: undefined })
      return target
        ? next.run(FocusElement.make({ id: target, scroll: false }).pipe(Command.asNoop))
        : next
    },
    QueryTyped: ($, { value }) => $.evolve({ query: value, searchHint: undefined }),
    QuerySubmitted: ($) => {
      const text = $.model.query.trim()
      const id = refId(text)
      // The ID jump is unchanged: an ID opens its thread, and ends any search.
      if (id !== undefined) {
        return $.evolve({ query: "", search: idleSearch(), searchHint: undefined })
          .run(NavigateTo.make({ url: threadHref($.model.route, id) }).pipe(Command.asNoop))
      }
      if (!text) return $.evolve({ search: idleSearch(), searchHint: "Type words to search, or a Board ID like #248." })
      const channel = $.model.feed.snapshot?.channel || $.model.route.channel || $.model.channels[0] || ""
      const search: SearchState = { query: text, channel, phase: "loading", documents: [], before: null, partial: false, pages: 0 }
      const step = $.evolve({ search, searchHint: undefined })
      // Results replace the list, so a search started on a thread returns to that channel's list.
      const list = $.model.route.thread
        ? step.run(NavigateTo.make({ url: href(baseOf($.model.route)) }).pipe(Command.asNoop))
        : step
      return list.run(SearchPage.make({ channel, before: null, query: text, append: false }))
    },
    SearchLoaded: ($, { query, documents, before, partial, append }) => {
      // A response for a superseded query must not overwrite the current one.
      if (query !== $.model.search.query) return $
      const merged = append
        ? [...new Map([...$.model.search.documents, ...documents].map(document => [document.id, document])).values()]
        : documents
      const step = $.evolve({
        search: { ...$.model.search, phase: "ready" as const, documents: merged, before, partial, pages: append ? $.model.search.pages + 1 : 1 }
      })
      // A new search moves focus to its heading. Appending keeps the user where they
      // were: on Search older while more remains, otherwise on the heading that
      // announces the final count.
      return append
        ? step.run(FocusElement.make({ id: before !== null ? "search-older" : "search-results-heading", scroll: false }).pipe(Command.asNoop))
        : step.run(FocusElement.make({ id: "search-results-heading", scroll: true }).pipe(Command.asNoop))
    },
    SearchFailed: ($, { query, problem }) => query === $.model.search.query
      ? $.evolve({ search: { ...$.model.search, phase: "failed" as const, problem } })
        .run(FocusElement.make({ id: "search-results-heading", scroll: false }).pipe(Command.asNoop))
      : $,
    SearchOlder: ($) => {
      const { search } = $.model
      if (search.phase !== "ready" || search.before === null) return $
      return $.evolve({ search: { ...search, phase: "older" as const, problem: undefined } })
        .run(SearchPage.make({ channel: search.channel, before: search.before, query: search.query, append: true }))
    },
    SearchCleared: ($) => $.evolve({ query: "", search: idleSearch(), searchHint: undefined })
      .run(FocusElement.make({ id: "search-input", scroll: false }).pipe(Command.asNoop))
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
    if (route.home) return homeView(h, model, snapshot)
    const entries = new Map<string, Entry>()
    for (const entry of [...snapshot?.parents ?? [], ...snapshot?.messages ?? [], ...snapshot?.tasks ?? [], ...snapshot?.settled ?? [],
      ...snapshot?.thread?.goalTasks ?? [], ...snapshot?.thread?.replies ?? [], ...snapshot?.thread ? [snapshot.thread.root] : []]) {
      if (digits.test(entry.id)) entries.set(entry.id, entry)
    }
    const channel = snapshot?.channel || route.channel || model.channels[0] || ""
    const visit = visitOf(model.visits, channel)
    const delta = changesSince([...entries.values()], visit)
    const seenStories = seenStoriesOf(model.seenStories, channel)
    const stories = snapshot ? snapshot.messages.filter(isStory).map(parseStory) : []
    const activeStory = model.story ? stories.find(item => item.id === model.story?.id) : undefined
    const open = openDocument(route)
    const ctx: Context = { route, entries, now, channel, expanded: new Set(model.expanded), delta, open }
    // The count covers exactly the rows this view renders, so following it never shows a different set.
    const visible = !snapshot ? [] : route.thread
      ? snapshot.thread ? [snapshot.thread.root, ...snapshot.thread.replies, ...snapshot.thread.goalTasks] : []
      : route.view === "overview" ? [...snapshot.tasks, ...snapshot.settled]
        : route.view === "queue" ? snapshot.tasks
          : route.view === "settled" ? snapshot.settled
            : route.view === "stories" ? stories.map(story => story.entry)
              : snapshot.messages.filter(entry => model.filter === "All" || (model.filter === "Messages" ? !entry.state : Boolean(entry.state)))
    const summary = changesSince([...new Map(visible.map(entry => [entry.id, entry])).values()], visit)
    const status = freshness(shown, now)
    const readFailed = shown.failed || shown.problem
    const list = snapshot
      ? route.view === "overview" ? overview(h, ctx, snapshot, stories, seenStories)
        : route.view === "queue" ? queue(h, ctx, snapshot)
          : route.view === "settled" ? settledList(h, ctx, snapshot)
            : route.view === "stories" ? storiesArchive(h, ctx, stories, seenStories)
              : activity(h, ctx, snapshot, model.filter)
      : null
    const reader = activeStory && model.story ? storyReader(h, ctx, activeStory, model.story.step) : null
    const searchActive = model.search.phase !== "idle"
    const threadPane = discussion(h, ctx, shown, backTo(route, searchActive))
    // A thread shares the page with the list or the results it came from. The rail
    // is display:none below the split breakpoint, so a phone reads one column.
    const content = route.thread
      ? snapshot || searchActive
        ? h.div.class(style("workspace")).children(
            h.div.class(style("pane-list")).attr("data-rail", "").children(
              searchActive ? searchResults(h, route, model.search, open, true) : list),
            h.div.class(style("pane-detail")).attr("data-pane", "detail").children(threadPane))
        : threadPane
      : searchActive ? searchResults(h, route, model.search, open)
        : list
          ? reader ? h.div.children(reader, list) : list
          : h.section.class(style("section-heading")).children(h.h2.children(viewNames[route.view]),
              h.p.class(style("empty")).children(shown.problem ? "Waiting for a successful Board read." : "Reading Board…"))
    // The running rail is a column on a wide surface and a stacked section on a phone.
    // It reads the same snapshot the view already holds, so it never adds a read; a
    // thread or a search owns the full width instead.
    const rail = snapshot && !route.thread && !searchActive ? running(h, ctx, snapshot) : null
    return h.div.class(style("shell")).children(
      h.a.class(style("skip")).attr("href", "#main").children("Skip to main content"),
      h.header.class(style("masthead")).children(
        h.p.class(style("surface-id")).children(h.a.attr("data-route", "").attr("href", "/live").class(style("channel-link")).children("Home"), " / omp-board / read-only"),
        h.h1.children(channel ? h.span.class(style("mono")).children(channel) : "Board viewer"),
        h.div.class(style("head-tools")).children(
          h.form.class(style("search")).attr("role", "search").on("submit", Msg.QuerySubmitted()).children(
            h.label.class(style("visually-hidden")).attr("for", "search-input").children("Search this channel, or open a Board ID"),
            h.input.id("search-input").class(style("search-input")).attr("type", "search").attr("name", "q")
              .attr("autocomplete", "off").attr("placeholder", "#ID or words").attr("aria-describedby", "search-hint")
              .value(model.query).on("input", ({ value }) => Msg.QueryTyped({ value })),
            h.button.class(style("search-button search-open")).attr("type", "submit").children("Search"),
            h.p.id("search-hint").class(style("caption search-hint")).attr("role", "status").children(model.searchHint ?? "")
          ),
          summary.fresh.size || summary.moved.size ? h.p.class(style("delta"))
            .children(`${summary.fresh.size} new`, summary.moved.size ? ` · ${summary.moved.size} changed` : "", " since your last visit") : null,
          h.p.class(style("freshness")).children(h.span.id("status").class(style("status")).attr("role", "status").attr("aria-live", "polite")
            .children(status, readFailed ? snapshot ? " · Refresh failed" : " · Read failed" : null),
            snapshot ? [" · Last read ", time(h, snapshot.checkedAt), ` (${ago(now, snapshot.checkedAt)})`] : null),
          switcher(h, model, channel)
        )
      ),
      rail
        ? h.div.class(style("page")).children(
            // Search owns the main region until cleared; a thread opened from it shares the workspace.
            searchActive ? h.main.id("main").class(style("main")).attr("tabindex", "-1").children(content)
              : Tabs(h).value(route.view).on("valuechange", () => undefined, { preventDefault: true }).children(
                TabsList(h).attr("aria-label", "Board views").children(views.map(view => Tab(h).key(view).attr("value", view).children(
                  h.a.attr("data-route", "").attr("href", href({ ...baseOf(route), view })).class(style("tab-link")).children(viewNames[view])))),
                h.main.id("main").class(style("main")).attr("tabindex", "-1").children(views.map(view => TabsPanel(h).key(view).attr("value", view)
                  .attr("data-list-view", !route.thread && snapshot && view === route.view ? view : undefined)
                  .children(view === route.view ? content : null)))
              ),
            rail)
        : searchActive ? h.main.id("main").class(style("main")).attr("tabindex", "-1").children(content)
          : Tabs(h).value(route.view).on("valuechange", () => undefined, { preventDefault: true }).children(
            TabsList(h).attr("aria-label", "Board views").children(views.map(view => Tab(h).key(view).attr("value", view).children(
              h.a.attr("data-route", "").attr("href", href({ ...baseOf(route), view })).class(style("tab-link")).children(viewNames[view])))),
            h.main.id("main").class(style("main")).attr("tabindex", "-1").children(views.map(view => TabsPanel(h).key(view).attr("value", view)
              .attr("data-list-view", !route.thread && snapshot && view === route.view ? view : undefined)
              .children(view === route.view ? content : null))))
    )
  }
})
