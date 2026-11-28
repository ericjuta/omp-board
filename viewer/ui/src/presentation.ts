import type { Entry } from "./snapshot.ts"

// These scopes name lists, not task states. Moving between lanes must not change identity.
export type CardScope = "overview" | "queue" | "settled" | "activity" | "goal"
export const cardId = (scope: CardScope, id: string) => `${scope}-card-${id}`
export const disclosureKey = (channel: string, scope: CardScope, id: string) => `${channel}:${scope}:${id}`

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

/** Where the next move happens. The viewer is read-only, so each step names its session. */
export function nextStep(entry: Entry): string | undefined {
  switch (entry.state) {
    case "blocked": return entry.hold?.kind === "awaiting_approval" ? "Approve or reject in the thread" : "Answer in the thread"
    case "ready": return "Claim it from an OMP session"
    case "claimed": return "Renew or release it from its session"
    case "failed": return "Reopen it from an OMP session if worth another try"
    default: return undefined
  }
}

/** What the viewer remembers about one channel between visits: when, and every id's task state then. */
export interface Visit { at: string; states: Record<string, string> }
export const visitStorageKey = "omp-board:visits"
/** Enough ids to cover the lists the viewer renders; keeps one channel's record well under a few KiB. */
export const maxRemembered = 300

/** Malformed or foreign storage is ignored rather than trusted: a bad record only loses the delta. */
export function readVisits(raw: string | null | undefined): Record<string, Visit> {
  let parsed: unknown
  try { parsed = JSON.parse(raw ?? "") } catch { return {} }
  if (typeof parsed !== "object" || parsed === null) return {}
  const visits: Record<string, Visit> = {}
  for (const [channel, value] of Object.entries(parsed)) {
    if (typeof value !== "object" || value === null) continue
    const { at, states } = value as { at?: unknown; states?: unknown }
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || typeof states !== "object" || states === null || Array.isArray(states)) continue
    const kept: Record<string, string> = {}
    for (const [id, state] of Object.entries(states)) if (typeof state === "string") kept[id] = state
    visits[channel] = { at, states: kept }
  }
  return visits
}

export const visitOf = (raw: string | null | undefined, channel: string) => readVisits(raw)[channel]

/** Ids that appeared, or whose task state moved, since the recorded visit. */
export function changesSince(entries: ReadonlyArray<{ id: string; state: string }>, visit: Visit | undefined) {
  const fresh = new Set<string>()
  const moved = new Set<string>()
  if (!visit) return { fresh, moved }
  for (const entry of entries) {
    const before = visit.states[entry.id]
    if (before === undefined) fresh.add(entry.id)
    else if (before !== entry.state && (before !== "" || entry.state !== "")) moved.add(entry.id)
  }
  return { fresh, moved }
}

/** The record this visit leaves for the next one. */
export function recordVisit(raw: string | null | undefined, channel: string, entries: ReadonlyArray<{ id: string; state: string }>, at: string): string {
  const states: Record<string, string> = {}
  for (const entry of entries) {
    if (Object.keys(states).length >= maxRemembered) break
    states[entry.id] = entry.state
  }
  return JSON.stringify({ ...readVisits(raw), [channel]: { at, states } })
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
