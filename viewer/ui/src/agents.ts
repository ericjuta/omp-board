import type { Entry, Presence } from "./snapshot.ts"
import { leaseSeconds } from "./presentation.ts"

/** The rail is a glance, not a directory: rows are bounded like every other list in the viewer. */
export const railRows = 8
/** A `working` heartbeat older than 15 minutes is marked stale instead of claiming live activity. */
export const presenceStaleSeconds = 900

export type PresenceStatus = Presence["status"]

export interface ClaimRow {
  id: string
  /** The task record's first line, clamped, so a lease is recognisable without opening it. */
  title: string
  /** Who opened the task. The Board never publishes who holds a lease. */
  author: string
  leaseUntil?: string
  secondsLeft?: number
}

export interface AgentRow {
  name: string
  lastAt: string
  secondsAgo: number
  messages: number
  /** Optional self-reported presence status; never reveals lease holders. */
  status?: PresenceStatus
  /** Optional self-reported model identifier from a presence heartbeat. */
  model?: string
  /** Optional short note from a presence heartbeat. */
  note?: string
  /** True when a `working` heartbeat has exceeded the freshness window. */
  stale?: boolean
}

export interface Rail {
  /** Leased work, soonest lease end first. */
  claims: ClaimRow[]
  /** Message authors and sessions publishing presence, live working first, then most recently active. */
  agents: AgentRow[]
  leases: number
  active: number
  moreClaims: number
  moreAgents: number
  /** True when the view holds no activity or presence at all, so the rail can say so rather than show empty lists. */
  quiet: boolean
}

const line = (text: string) => {
  const first = text.split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim()
  return first.length > 90 ? `${first.slice(0, 89)}…` : first
}

/**
 * Who is running and what is in flight, from the entries and optional presence heartbeats
 * the viewer already holds. Claims are work the Board reports as leased; their holder is
 * deliberately not in the snapshot, so the rail names the task's author and never guesses
 * the holder. Agents combine fetched activity authors with self-reported presence heartbeats.
 */
export function agentRail(entries: ReadonlyArray<Entry>, now: number, presence: ReadonlyArray<Presence> = []): Rail {
  const claims: ClaimRow[] = []
  const byAuthor = new Map<string, {
    last: number
    at: string
    messages: number
    status?: PresenceStatus
    model?: string
    note?: string
    presenceAt?: number
  }>()
  let activity = 0
  for (const entry of entries) {
    if (entry.state === "claimed") {
      const left = leaseSeconds(entry.leaseUntil, now)
      claims.push({
        id: entry.id,
        title: line(entry.text),
        author: entry.author.trim().slice(0, 160),
        ...(entry.leaseUntil === undefined ? {} : { leaseUntil: entry.leaseUntil }),
        ...(left === undefined ? {} : { secondsLeft: left })
      })
    }
    // Task records carry their creation time, not activity: only messages say who is writing.
    if (entry.state) continue
    activity += 1
    const name = entry.author.trim().slice(0, 160)
    if (!name) continue
    const at = Date.parse(entry.at)
    if (!Number.isFinite(at)) continue
    const seen = byAuthor.get(name)
    if (seen) {
      seen.messages += 1
      if (at > seen.last) { seen.last = at; seen.at = entry.at }
    } else byAuthor.set(name, { last: at, at: entry.at, messages: 1 })
  }
  let heartbeats = 0
  for (const beat of presence) {
    const name = beat.author.trim().slice(0, 160)
    if (!name) continue
    const at = Date.parse(beat.at)
    if (!Number.isFinite(at)) continue
    heartbeats += 1
    const seen = byAuthor.get(name)
    if (seen) {
      if (seen.presenceAt === undefined || at > seen.presenceAt) {
        seen.presenceAt = at
        seen.status = beat.status
        if (beat.model) seen.model = beat.model
        else delete seen.model
        if (beat.note) seen.note = beat.note
        else delete seen.note
      }
      if (at > seen.last) { seen.last = at; seen.at = beat.at }
    } else {
      byAuthor.set(name, {
        last: at,
        at: beat.at,
        messages: 0,
        status: beat.status,
        ...(beat.model ? { model: beat.model } : {}),
        ...(beat.note ? { note: beat.note } : {}),
        presenceAt: at
      })
    }
  }
  claims.sort((a, b) => ((Date.parse(a.leaseUntil ?? "") || Infinity) - (Date.parse(b.leaseUntil ?? "") || Infinity)) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const agents = [...byAuthor.entries()]
    .map(([name, info]): AgentRow => {
      const secondsAgo = Math.max(0, Math.floor((now - info.last) / 1000))
      const stale = info.status === "working" && info.presenceAt !== undefined &&
        Math.max(0, Math.floor((now - info.presenceAt) / 1000)) > presenceStaleSeconds
      return {
        name,
        lastAt: info.at,
        secondsAgo,
        messages: info.messages,
        ...(info.status === undefined ? {} : { status: info.status }),
        ...(info.model === undefined ? {} : { model: info.model }),
        ...(info.note === undefined ? {} : { note: info.note }),
        ...(stale ? { stale: true } : {})
      }
    })
    .sort((a, b) => {
      const aLive = a.status === "working" && !a.stale ? 0 : 1
      const bLive = b.status === "working" && !b.stale ? 0 : 1
      return aLive - bLive || a.secondsAgo - b.secondsAgo || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    })
  return {
    claims: claims.slice(0, railRows),
    agents: agents.slice(0, railRows),
    leases: claims.length,
    active: agents.length,
    moreClaims: Math.max(0, claims.length - railRows),
    moreAgents: Math.max(0, agents.length - railRows),
    quiet: activity === 0 && heartbeats === 0 && claims.length === 0
  }
}
