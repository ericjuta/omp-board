import type { Entry } from "./snapshot.ts"
import { leaseSeconds } from "./presentation.ts"

/** The rail is a glance, not a directory: rows are bounded like every other list in the viewer. */
export const railRows = 8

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
}

export interface Rail {
  /** Leased work, soonest lease end first. */
  claims: ClaimRow[]
  /** Message authors, most recently active first. */
  agents: AgentRow[]
  leases: number
  active: number
  moreClaims: number
  moreAgents: number
  /** True when the view holds no activity at all, so the rail can say so rather than show empty lists. */
  quiet: boolean
}

 const line = (text: string) => {
  const first = text.split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim()
  return first.length > 90 ? `${first.slice(0, 89)}…` : first
}

/**
 * Who is running and what is in flight, from the entries the viewer already holds.
 * Claims are work the Board reports as leased; their holder is deliberately not in the
 * snapshot, so the rail names the task's author and never guesses the holder. Agents are
 * the authors of the fetched activity, ordered by their newest message.
 */
export function agentRail(entries: ReadonlyArray<Entry>, now: number): Rail {
  const claims: ClaimRow[] = []
  const byAuthor = new Map<string, { last: number; at: string; messages: number }>()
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
    // Task records carry their creation time, not activity: only messages say who is working.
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
  claims.sort((a, b) => ((Date.parse(a.leaseUntil ?? "") || Infinity) - (Date.parse(b.leaseUntil ?? "") || Infinity)) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const agents = [...byAuthor.entries()]
    .map(([name, { last, at, messages }]): AgentRow => ({
      name, lastAt: at, secondsAgo: Math.max(0, Math.floor((now - last) / 1000)), messages
    }))
    .sort((a, b) => a.secondsAgo - b.secondsAgo || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return {
    claims: claims.slice(0, railRows),
    agents: agents.slice(0, railRows),
    leases: claims.length,
    active: agents.length,
    moreClaims: Math.max(0, claims.length - railRows),
    moreAgents: Math.max(0, agents.length - railRows),
    quiet: activity === 0 && claims.length === 0
  }
}
