import { Effect, Schema } from "effect"
import { BoardFeed } from "./machine.ts"
import { digits, href } from "./navigation.ts"
import type { Route } from "./navigation.ts"
import type { Entry, Snapshot } from "./snapshot.ts"

// The configured directory allows 20 projects. Dynamic directories can be larger.
export const projectLimit = 20
export const otherProjects = (first: Snapshot) => [...new Set(first.channels)]
  .filter(name => name && name !== first.channel).slice(0, projectLimit - 1)

export const readProjects = (channels: readonly string[]) => Effect.gen(function*() {
  const feed = yield* BoardFeed
  const results = yield* Effect.forEach(channels, channel => feed.read({ channel, thread: "" }).pipe(
    Effect.map(snapshot => snapshot.channel === channel && snapshot.channels.includes(channel) ? snapshot : undefined),
    Effect.catch(() => Effect.succeed(undefined))
  ), { concurrency: 3 })
  return results.filter((snapshot): snapshot is Snapshot => !!snapshot)
})

export const projectsMatching = (channels: readonly string[], query: string) => {
  const term = query.trim().toLowerCase()
  return channels.filter(name => name.toLowerCase().includes(term))
}
export const projectHref = (channel: string, view: Route["view"] = "overview", thread = "", reply = "") =>
  href({ channel, view, thread, reply })

export function homeGroups(snapshots: readonly Snapshot[]) {
  type Row = { channel: string; entry: Entry }
  const inbox: Row[] = [], running: Row[] = [], ready: Row[] = [], held: Row[] = [], settled: Row[] = []
  for (const { channel, tasks, settled: recent } of snapshots) {
    for (const entry of tasks) {
      if (!digits.test(entry.id)) continue
      const group = entry.state === "blocked" && entry.hold?.kind !== "edited" ? inbox
        : entry.hold ? held : entry.state === "claimed" ? running : entry.state === "ready" ? ready : held
      group.push({ channel, entry })
    }
    for (const entry of recent) if (digits.test(entry.id)) settled.push({ channel, entry })
  }
  // `at` is creation time, not completion time. Keep each server's recent order.
  return { inbox, running, ready, held, settled }
}

export const Resume = Schema.Struct({ project: Schema.String, channel: Schema.String, thread: Schema.String, reply: Schema.String })
export type Resume = typeof Resume.Type
const key = "omp-board:resume:v1"
export function loadResume(): Resume {
  try { return Schema.decodeUnknownSync(Resume)(JSON.parse(localStorage.getItem(key) ?? "null")) }
  catch { return { project: "", channel: "", thread: "", reply: "" } }
}
export function remember(previous: Resume, route: Route, snapshot: Snapshot): Resume {
  const project = snapshot.channel
  if (route.home || !snapshot.channels.includes(project) || (route.channel && route.channel !== project)) return previous
  const thread = snapshot.thread?.root.id
  const reply = route.reply || (route.thread !== thread ? route.thread : "")
  if (!thread || !digits.test(thread) || !route.thread || (reply && !snapshot.thread?.replies.some(item => item.id === reply))) {
    return { ...previous, project }
  }
  return { project, channel: project, thread, reply }
}
export function saveResume(value: Resume) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* Storage is optional. */ }
}
