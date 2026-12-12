import { Schema } from "effect"
import type { FeedState, Target } from "./machine.ts"

export const views = ["overview", "queue", "settled", "activity", "stories"] as const
export const viewNames = { overview: "Overview", queue: "Queue", settled: "Settled", activity: "Activity", stories: "Stories" }
export const Route = Schema.Struct({ home: Schema.optional(Schema.Boolean), channel: Schema.String, view: Schema.Literals(views), thread: Schema.String, reply: Schema.String })
export type Route = typeof Route.Type

export const digits = /^\d{1,128}$/
export const routeFrom = (url: URL): Route => {
  const view = views.find(v => v === url.searchParams.get("view")) ?? "overview"
  const thread = url.searchParams.get("thread") ?? ""
  const reply = thread && /^#reply-(\d{1,128})$/.exec(url.hash)?.[1] || ""
  return { ...(!url.search ? { home: true } : {}), channel: url.searchParams.get("channel") ?? "", view, thread, reply }
}
export const currentRoute = () => routeFrom(new URL(location.href))
export const targetOf = (route: Route): Target => ({ channel: route.channel, thread: route.reply || route.thread })
/** A fragment selects a rendered reply. Only look up its ID if it is not already loaded. */
export function targetForRoute(route: Route, feed: FeedState): Target {
  const thread = feed.snapshot?.thread
  if (feed.target.channel === route.channel && thread?.root.id === route.thread &&
    (!route.reply || thread.replies.some(reply => reply.id === route.reply))) return feed.target
  return targetOf(route)
}

export const baseOf = (route: Route): Route => ({ ...route, thread: "", reply: "" })
/** The exact document a route has open: the selected reply, or the thread root. */
export const openDocument = (route: Route): string => route.reply || route.thread
/** What the Back control returns to: the active search results, or the list it came from. */
export const backTo = (route: Route, results: boolean): string => results ? "Back to results" : `Back to ${viewNames[route.view]}`
export const href = ({ channel, view, thread, reply, home }: Route) => {
  const query = new URLSearchParams()
  if (channel) query.set("channel", channel)
  if (view !== "overview" || (!home && !channel && !thread)) query.set("view", view)
  if (thread) query.set("thread", thread)
  return `/live${query.size ? `?${query}` : ""}${thread && reply ? `#reply-${reply}` : ""}`
}

export const routeEvent = "viewer-route"
const routeChanged = () => window.dispatchEvent(new Event(routeEvent))
interface Place { depth?: number; focus?: string; top?: number; list?: string }
const place = (): Place => history.state?.viewer ?? {}
const store = (viewer: Place, url?: string) => history.replaceState({ viewer }, "", url)

/** A Board ID as people paste it: bare digits, or #-prefixed. Zero is not an ID. */
export function refId(value: string): string | undefined {
  const match = /^\s*#?(\d{1,128})\s*$/.exec(value)
  return match && BigInt(match[1]!) > 0n ? match[1] : undefined
}

/** The current list, opened at one thread, so Back returns to what was on screen. */
export const threadHref = (route: Route, id: string): string => href({ ...baseOf(route), thread: id, reply: "" })

/** Open a route from a control that is not a link; same history and reveal rules as a clicked link. */
export function go(url: string) {
  const next = routeFrom(new URL(url, location.href))
  const current = currentRoute()
  if (href(next) === href(current)) return
  const { focus: _oldFocus, ...previous } = place()
  store({ ...previous, top: scrollY })
  // A jump out of a list is one step, so the thread's Back link returns to that list.
  const depth = next.thread && !current.thread ? 1 : 0
  const list = href(baseOf(next))
  history.pushState({ viewer: depth ? { depth, list } : {} }, "", url)
  routeChanged()
  if (next.thread) reveal({ id: `thread-${next.thread}` })
  else reveal({ id: "main", top: 0 })
}

/** Replace a pasted reply lookup with the root URL, retaining a shareable reply fragment. */
export function canonicalThread(root: string) {
  const route = currentRoute()
  if (!route.thread || route.thread === root) return
  // An inconsistent fragment must not redirect the root named by the query.
  if (route.reply) {
    store(place(), href({ ...route, reply: "" }))
    routeChanged()
    reveal({ id: `thread-${route.thread}` })
  } else {
    const next = { ...route, thread: root, reply: route.thread }
    store(place(), href(next))
    routeChanged()
    revealReply(next)
  }
}

// Effects occur only on navigation, never on a poll. Rendering may be asynchronous;
// wait for the destination link/header to appear, not for an arbitrary timer.
interface Reveal { id?: string; top?: number; list?: Route["view"]; threadRoute?: string; animate?: boolean }
const revealReply = (route: Route, animate = false) => reveal({
  id: `reply-${route.reply}`, threadRoute: href(route), ...(animate ? { animate: true } : {})
})
let pending: Reveal | undefined
let observer: MutationObserver | undefined
let frame = 0
/** The split pane that owns an element, else the nearest ancestor that scrolls on its own. */
export function scrollContainer(element: Element): HTMLElement | undefined {
  const pane = element.closest<HTMLElement>("[data-pane]")
  // Below the split breakpoint the pane is static, so the page itself scrolls.
  if (pane && /(auto|scroll)/.test(getComputedStyle(pane).overflowY)) return pane
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node
  }
  return undefined
}
/** A short compositor-only entry for a thread opened by a pointer; never on a poll or a keyboard open. */
function enter(el: HTMLElement) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return
  // The pane exists while the thread loads, so the entry does not depend on read timing.
  const target = el.closest<HTMLElement>("[data-pane]") ?? el.closest<HTMLElement>("[data-thread-route]")
  target?.animate(
    [{ opacity: .55, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
    { duration: 160, easing: "cubic-bezier(0.23, 1, 0.32, 1)" }
  )
}
function reveal(request: Reveal) {
  pending = request
  const apply = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      if (!pending) return
      // Back to a list or search results must wait until the thread workspace has unmounted;
      // the split rail reuses card/result IDs while the thread view is still on screen.
      if (pending.list && document.querySelector("[data-rail]")) return
      let el = pending.id ? document.getElementById(pending.id) : document.getElementById("main")
      if (pending.id && !el?.getClientRects().length) {
        if (!pending.list || !document.querySelector(`[data-list-view="${pending.list}"], .search-results`)) return
        el = document.getElementById("main")
      }
      // A same-thread reply might already be mounted. Wait until the DOM
      // represents this history entry, not just until the ID can be found.
      if (pending.threadRoute && el?.closest("[data-thread-route]")?.getAttribute("data-thread-route") !== pending.threadRoute) return
      // A history move with no focus target (back to a list) returns focus to the main
      // region rather than dropping it on the body; a control the user already moved to wins.
      const active = document.activeElement
      if (pending.id || active === document.body || active === null) el?.focus({ preventScroll: true })
      if (pending.top !== undefined) window.scrollTo(0, pending.top)
      if (el) {
        // Opening a thread keeps its Back control in view; a reply still lands at the top.
        const anchor = pending.id?.startsWith("thread-") ? el.closest<HTMLElement>("[data-thread-route]") ?? el : el
        // A split view scrolls its own pane; only the page itself uses the stored scrollY.
        const container = scrollContainer(anchor)
        if (container) container.scrollTop += anchor.getBoundingClientRect().top - container.getBoundingClientRect().top
        else if (pending.top === undefined) anchor.scrollIntoView({ block: "start" })
        if (pending.animate) enter(el)
        // A thread narrows the list into a rail. Keep the row it opened in view.
        const row = pending.id?.startsWith("thread-") ? document.querySelector<HTMLElement>('[data-rail] [aria-current="true"]') : null
        if (row?.getClientRects().length) {
          const rect = row.getBoundingClientRect()
          if (rect.top < 0 || rect.bottom > window.innerHeight) row.scrollIntoView({ block: "center" })
        }
      }
      pending = undefined
      observer?.disconnect()
    })
  }
  observer?.disconnect()
  observer = new MutationObserver(apply)
  observer.observe(document.getElementById("app")!, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "data-thread-route", "data-list-view"] })
  apply()
}

export function installNavigation() {
  history.scrollRestoration = "manual"
  const initial = currentRoute()
  if (initial.reply) revealReply(initial)
  addEventListener("popstate", () => {
    routeChanged()
    const route = currentRoute()
    const { focus, top } = place()
    if (focus) reveal({ id: focus, top: top ?? 0, ...(route.thread ? { threadRoute: href(route) } : { list: route.view }) })
    else if (route.reply) revealReply(route)
    else reveal({ ...(route.thread ? { id: `thread-${route.thread}` } : { list: route.view }), top: top ?? 0 })
  })
  document.addEventListener("click", event => {
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-route], a[data-jump]") : null
    if (!link || event.defaultPrevented || event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const url = new URL(link.href)
    if (url.origin !== location.origin || url.pathname !== "/live") return
    if (link.hasAttribute("data-jump")) {
      event.preventDefault()
      reveal({ id: url.hash.slice(1) })
      return
    }
    event.preventDefault()
    const current = currentRoute()
    const next = routeFrom(url)
    const previous = place()
    if (link.hasAttribute("data-back") && previous.depth && previous.list === href(next)) {
      history.go(-previous.depth)
      return
    }
    if (href(next) === href(current)) {
      if (next.reply) revealReply(next)
      else if (next.thread) reveal({ id: `thread-${next.thread}` })
      return
    }
    const { focus: _oldFocus, ...previousPlace } = previous
    const focus = link.id || undefined
    store({ ...previousPlace, ...(focus ? { focus } : {}), top: scrollY })
    const list = href(baseOf(next))
    const depth = !current.thread && href(current) === list ? 1 : previous.list === list && previous.depth ? previous.depth + 1 : 0
    history.pushState({ viewer: next.thread && depth ? { depth, list } : {} }, "", url)
    routeChanged()
    // Keyboard activation reports detail 0, so it stays still; a pointer open may enter.
    const pointer = event.detail > 0
    if (next.reply) revealReply(next, pointer && !document.querySelector("[data-thread-route]"))
    else if (next.thread) reveal({ id: `thread-${next.thread}`, ...(pointer ? { animate: true } : {}) })
    else if (link.getAttribute("role") !== "tab") reveal({ id: "main", top: 0 })
    else reveal({ top: 0 })
  })
}
