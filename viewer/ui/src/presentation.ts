import type { Entry } from "./snapshot.ts"

// These scopes name lists, not task states. Moving between lanes must not change identity.
export type CardScope = "overview" | "queue" | "settled" | "activity" | "goal"
export const cardId = (scope: CardScope, id: string) => `${scope}-card-${id}`
export const disclosureKey = (channel: string, scope: CardScope, id: string) => `${channel}:${scope}:${id}`
/** The same task can sit in the list rail and the thread's goal list; controls name their scope. */
export const scopeName = (scope: string) => scope === "goal" ? "goal tasks" : scope

export function leaseSeconds(until: string | undefined, now: number) {
  const expires = Date.parse(until ?? "")
  return Number.isFinite(expires) ? Math.max(0, Math.ceil((expires - now) / 1000)) : undefined
}

export function duration(seconds: number) {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
}

export const leaseWindowSeconds = 15 * 60
// Fill only the elapsed portion of the final 15 minutes, on the same scale for every lease.
export const leaseWindowElapsed = (secondsLeft: number) => Math.max(0, leaseWindowSeconds - secondsLeft)

export const compareLease = (a: Entry, b: Entry) =>
  (Date.parse(a.leaseUntil ?? "") || Infinity) - (Date.parse(b.leaseUntil ?? "") || Infinity)

export function nextLease(leased: ReadonlyArray<Entry>, now: number) {
  const sorted = [...leased].sort(compareLease)
  let elapsed: string | undefined
  for (const task of sorted) {
    const seconds = leaseSeconds(task.leaseUntil, now)
    if (seconds && seconds > 0) return { id: task.id, seconds }
    if (seconds === 0) elapsed ??= task.id
  }
  return elapsed === undefined ? undefined : { id: elapsed, seconds: 0 }
}

/** Where the next move happens. The viewer is read-only, so each step names the session that can make it. */
export function nextStep(entry: Entry): string | undefined {
  switch (entry.state) {
    case "blocked": return entry.hold?.kind === "awaiting_approval"
      ? "Approve or reject in the thread from an OMP session" : "Answer in the thread from an OMP session"
    case "ready": return "Claim it from an OMP session"
    case "claimed": return "Renew or release it from its session"
    case "failed": return "Reopen it from the session that owns it, if worth another try"
    default: return undefined
  }
}

/** What the viewer remembers about one channel between visits: when, and every id's task state then. */
export interface Visit {
  at: string
  states: Record<string, string>
  /** Ids in read-recency order, least recent first. Object key order cannot carry this: integer-like keys sort numerically. */
  order: string[]
}
export const visitStorageKey = "omp-board:visits"
/** Covers a 200-reply thread plus the lists around it; keeps one channel's record well under 20 KiB. */
export const maxRemembered = 1000
/** The configured channel list is capped too; a rotated configuration must not accumulate records. */
export const maxChannels = 20
/** A state the Board does not produce is dropped, so a damaged record cannot invent a change. */
const boardStates = new Set(["", "ready", "waiting", "claimed", "blocked", "completed", "failed", "canceled"])

/** Malformed or foreign storage is ignored rather than trusted: a bad record only loses the delta. */
export function readVisits(raw: string | null | undefined): Record<string, Visit> {
  // A null prototype keeps a channel named `constructor` or `__proto__` an ordinary key.
  const visits: Record<string, Visit> = Object.create(null)
  let parsed: unknown
  try { parsed = JSON.parse(raw ?? "") } catch { return visits }
  if (typeof parsed !== "object" || parsed === null) return visits
  for (const [channel, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue
    const { at, states, order: written } = value as { at?: unknown; states?: unknown; order?: unknown }
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || typeof states !== "object" || states === null || Array.isArray(states)) continue
    const kept: Record<string, string> = Object.create(null)
    for (const [id, state] of Object.entries(states)) {
      if (typeof state === "string" && boardStates.has(state)) kept[id] = state
    }
    // Records written before `order` existed fall back to key order, which is all they have.
    const read: string[] = []
    const listed = new Set<string>()
    if (Array.isArray(written)) for (const id of written) {
      if (typeof id === "string" && !listed.has(id) && Object.hasOwn(kept, id)) { listed.add(id); read.push(id) }
    }
    for (const id of Object.keys(kept)) if (!listed.has(id)) { listed.add(id); read.push(id) }
    const order = read.slice(-maxRemembered)
    const bounded: Record<string, string> = Object.create(null)
    for (const id of order) bounded[id] = kept[id]!
    visits[channel] = { at, states: bounded, order }
  }
  return visits
}

export const visitOf = (raw: string | null | undefined, channel: string): Visit | undefined => {
  const visits = readVisits(raw)
  return Object.hasOwn(visits, channel) ? visits[channel] : undefined
}

/** Ids that appeared, or whose task state moved, since the recorded visit. */
export function changesSince(entries: ReadonlyArray<{ id: string; state: string }>, visit: Visit | undefined) {
  const fresh = new Set<string>()
  const moved = new Set<string>()
  if (!visit || typeof visit.states !== "object" || visit.states === null) return { fresh, moved }
  for (const entry of entries) {
    const before = visit.states[entry.id]
    if (before === undefined) fresh.add(entry.id)
    else if (before !== entry.state && (before !== "" || entry.state !== "")) moved.add(entry.id)
  }
  return { fresh, moved }
}

/**
 * The record this visit leaves for the next one: states seen this time are merged over the
 * previous visit's, because a visit reads a thread, then lists, and neither alone covers the other.
 */
export function recordVisit(raw: string | null | undefined, channel: string, entries: ReadonlyArray<{ id: string; state: string }>, at: string): string {
  const previous = readVisits(raw)
  const before = Object.hasOwn(previous, channel) ? previous[channel]! : undefined
  const read = new Map<string, string>()
  for (const entry of entries) read.set(entry.id, entry.state)
  const order: string[] = []
  const states: Record<string, string> = Object.create(null)
  // Ids this read did not show keep their place; every id it did show moves to the end,
  // so the bound always drops what this viewer has gone longest without reading.
  if (before) {
    for (const id of before.order) {
      if (read.has(id)) continue
      order.push(id)
      states[id] = before.states[id]!
    }
  }
  for (const [id, state] of read) {
    order.push(id)
    states[id] = state
  }
  while (order.length > maxRemembered) delete states[order.shift()!]
  const merged: Record<string, Visit> = Object.create(null)
  for (const [name, visit] of Object.entries(previous)) merged[name] = visit
  merged[channel] = { at, states, order }
  const keptChannels = Object.entries(merged).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at))
  if (keptChannels.length <= maxChannels) return JSON.stringify(merged)
  const bounded: Record<string, Visit> = Object.create(null)
  for (const [name, visit] of keptChannels.slice(0, maxChannels)) bounded[name] = visit
  return JSON.stringify(bounded)
}

export function waitingDetail(waiting: ReadonlyArray<Entry>) {
  let task: Entry | undefined
  // Prefer a task with several dependencies, keeping the first on a tie.
  for (const entry of waiting) {
    if ((entry.needs?.length ?? 0) > (task?.needs?.length ?? 0)) task = entry
  }
  if (!task?.needs) return undefined
  return { id: task.id, needs: task.needs.slice(0, 2).map(need => need.id), more: Math.max(0, task.needs.length - 2) }
}
